// CDP screencast video recorder (HP bridge side): pipes JPEG frames sent by the
// extension's Page.startScreencast into ffmpeg (VP9/WebM, video-only, audio: false),
// saving under <dataDir>/recordings/<botSlug>/ with strict bounds and retention.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import {
  RECORD_DEFAULT_DURATION_SEC,
  RECORD_DEFAULT_FPS,
  RECORD_MAX_BYTES,
  RECORD_MAX_DURATION_SEC,
  RECORD_MAX_FPS,
  RECORD_MAX_FRAMES,
} from "../../shared/browser-protocol.mts";

const MAX_RETENTION_FILES_PER_BOT = 20;
const MAX_RETENTION_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_SINGLE_FRAME_BYTES = 4 * 1024 * 1024;
const FFMPEG_CLOSE_TIMEOUT_MS = 15_000;

export interface RecordingResult {
  recordingId: string;
  taskId: string;
  tabId: number;
  path: string | null;
  format: "webm";
  audio: false;
  fps: number;
  frames: number;
  bytes: number;
  durationMs: number;
  stoppedBy: string;
  warning?: string;
}

interface ActiveRecording {
  recordingId: string;
  taskId: string;
  deviceId: string;
  botSlug: string;
  tabId: number;
  fps: number;
  maxDurationMs: number;
  startedAt: number;
  outPath: string;
  ffmpeg: ChildProcess;
  frames: number;
  bytesIn: number;
  stopping: boolean;
  stoppedBy: string;
  stderrTail: string;
  timer: NodeJS.Timeout | null;
  donePromise: Promise<RecordingResult>;
  resolveDone: (res: RecordingResult) => void;
}

export function findFfmpegBinary(): string | null {
  const candidates: string[] = [];
  if (process.env.TB_FFMPEG_PATH) candidates.push(process.env.TB_FFMPEG_PATH);
  // Playwright's bundled static ffmpeg (VP9 + image2pipe mjpeg).
  const pwDir = path.join(os.homedir(), ".cache", "ms-playwright");
  try {
    for (const entry of fs.readdirSync(pwDir).sort().reverse()) {
      if (entry.startsWith("ffmpeg-")) {
        candidates.push(path.join(pwDir, entry, "ffmpeg-linux"));
        candidates.push(path.join(pwDir, entry, "ffmpeg"));
      }
    }
  } catch { /* no playwright cache */ }
  const hermesDir = path.join(os.homedir(), ".hermes", "tools");
  try {
    for (const entry of fs.readdirSync(hermesDir).sort().reverse()) {
      if (entry.startsWith("ffmpeg-")) {
        candidates.push(path.join(hermesDir, entry, "bin", "ffmpeg"));
      }
    }
  } catch { /* ignore */ }
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    if (dir) candidates.push(path.join(dir, "ffmpeg"));
  }
  for (const cand of candidates) {
    try {
      fs.accessSync(cand, fs.constants.X_OK);
      return cand;
    } catch { /* try next */ }
  }
  return null;
}

function safeSlug(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 64) || "bot";
}

function clampFps(raw: unknown): number {
  const n = typeof raw === "number" && Number.isFinite(raw) ? Math.round(raw) : RECORD_DEFAULT_FPS;
  return Math.max(1, Math.min(RECORD_MAX_FPS, n));
}

function clampDurationSec(raw: unknown): number {
  const n = typeof raw === "number" && Number.isFinite(raw) ? Math.round(raw) : RECORD_DEFAULT_DURATION_SEC;
  return Math.max(5, Math.min(RECORD_MAX_DURATION_SEC, n));
}

export class ScreenRecorder {
  private dataDir: string;
  private active = new Map<string, ActiveRecording>(); // taskId -> active recording
  private lastFinished = new Map<string, RecordingResult>(); // taskId -> last result
  private seq = 0;

  constructor(opts: { dataDir: string }) {
    this.dataDir = opts.dataDir;
  }

  isRecording(taskId: string): boolean {
    return this.active.has(taskId);
  }

  status(taskId: string): {
    recording: boolean;
    active: { recordingId: string; tabId: number; fps: number; frames: number; elapsedMs: number; maxDurationMs: number; audio: false } | null;
    lastRecording: RecordingResult | null;
  } {
    const rec = this.active.get(taskId);
    return {
      recording: Boolean(rec && !rec.stopping),
      active: rec
        ? {
            recordingId: rec.recordingId,
            tabId: rec.tabId,
            fps: rec.fps,
            frames: rec.frames,
            elapsedMs: Date.now() - rec.startedAt,
            maxDurationMs: rec.maxDurationMs,
            audio: false,
          }
        : null,
      lastRecording: this.lastFinished.get(taskId) ?? null,
    };
  }

  private pruneOldRecordings(botDir: string): void {
    try {
      const now = Date.now();
      const entries = fs.readdirSync(botDir)
        .filter((f) => f.endsWith(".webm"))
        .map((name) => {
          const full = path.join(botDir, name);
          try {
            const st = fs.statSync(full);
            return { full, mtimeMs: st.mtimeMs };
          } catch {
            return null;
          }
        })
        .filter((x): x is { full: string; mtimeMs: number } => Boolean(x))
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (let i = 0; i < entries.length; i++) {
        const item = entries[i]!;
        if (i >= MAX_RETENTION_FILES_PER_BOT || now - item.mtimeMs > MAX_RETENTION_AGE_MS) {
          try { fs.unlinkSync(item.full); } catch { /* ignore */ }
        }
      }
    } catch { /* ignore */ }
  }

  start(opts: {
    taskId: string;
    deviceId: string;
    botSlug: string;
    tabId: number;
    fps?: number;
    maxDurationSec?: number;
    onAutoLimit?: (taskId: string, reason: string) => void;
  }): { recordingId: string; fps: number; maxDurationSec: number; outPath: string } {
    if (this.active.has(opts.taskId)) {
      throw new Error("recording_active");
    }
    const ffmpegBin = findFfmpegBinary();
    if (!ffmpegBin) {
      throw new Error("recording_unavailable");
    }
    const fps = clampFps(opts.fps);
    const maxDurationSec = clampDurationSec(opts.maxDurationSec);
    const maxDurationMs = maxDurationSec * 1000;
    const recordingId = `rec_${Date.now().toString(36)}_${++this.seq}`;
    const botDir = path.join(this.dataDir, "recordings", safeSlug(opts.botSlug));
    fs.mkdirSync(botDir, { recursive: true, mode: 0o700 });
    this.pruneOldRecordings(botDir);

    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    // ARGUS-21/22: strict alphanumeric task fragment + unique recordingId prevents path traversal and same-second overwrites.
    const taskShort = opts.taskId.replace(/^tsk_/, "").replace(/[^a-zA-Z0-9]/g, "").slice(0, 8) || "task";
    const outPath = path.resolve(botDir, `${stamp}-${taskShort}-${recordingId}.webm`);
    const resolvedBotDir = path.resolve(botDir);
    if (!outPath.startsWith(`${resolvedBotDir}${path.sep}`)) {
      throw new Error("invalid_recording_path");
    }

    // VP9 WebM from piped MJPEG frames; scale ensures even dimensions required by yuv420p.
    const args = [
      "-hide_banner",
      "-loglevel", "error",
      "-f", "image2pipe",
      "-vcodec", "mjpeg",
      "-framerate", String(fps),
      "-i", "pipe:0",
      "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2",
      "-c:v", "libvpx-vp9",
      "-crf", "36",
      "-b:v", "0",
      "-deadline", "realtime",
      "-cpu-used", "8",
      "-pix_fmt", "yuv420p",
      "-an",
      "-y",
      outPath,
    ];
    const ffmpeg = spawn(ffmpegBin, args, { stdio: ["pipe", "ignore", "pipe"] });

    let resolveDone!: (res: RecordingResult) => void;
    const donePromise = new Promise<RecordingResult>((resolve) => { resolveDone = resolve; });

    const rec: ActiveRecording = {
      recordingId,
      taskId: opts.taskId,
      deviceId: opts.deviceId,
      botSlug: opts.botSlug,
      tabId: opts.tabId,
      fps,
      maxDurationMs,
      startedAt: Date.now(),
      outPath,
      ffmpeg,
      frames: 0,
      bytesIn: 0,
      stopping: false,
      stoppedBy: "bot_stop",
      stderrTail: "",
      timer: null,
      donePromise,
      resolveDone,
    };

    ffmpeg.stderr?.on("data", (chunk: Buffer) => {
      rec.stderrTail = (rec.stderrTail + chunk.toString("utf8")).slice(-600);
    });
    ffmpeg.stdin?.on("error", () => { /* handled by close */ });
    ffmpeg.on("error", (err) => {
      rec.stderrTail = (rec.stderrTail + String(err)).slice(-600);
      this.finalizeRecord(rec);
    });
    ffmpeg.on("close", () => {
      this.finalizeRecord(rec);
    });

    rec.timer = setTimeout(() => {
      opts.onAutoLimit?.(opts.taskId, "max_duration");
      void this.stop(opts.taskId, "max_duration");
    }, maxDurationMs);
    rec.timer.unref?.();

    this.active.set(opts.taskId, rec);
    return { recordingId, fps, maxDurationSec, outPath };
  }

  pushFrame(deviceId: string, taskId: string, base64Jpeg: string, onAutoLimit?: (taskId: string, reason: string) => void): boolean {
    const rec = this.active.get(taskId);
    if (!rec || rec.stopping || rec.deviceId !== deviceId) return false;
    if (!base64Jpeg || typeof base64Jpeg !== "string") return false;
    const buf = Buffer.from(base64Jpeg, "base64");
    if (buf.length === 0 || buf.length > MAX_SINGLE_FRAME_BYTES) return false;
    // Basic JPEG SOI marker check (0xFF 0xD8) so corrupt/non-JPEG payloads never poison the pipe.
    if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return false;
    if (rec.frames >= RECORD_MAX_FRAMES || rec.bytesIn + buf.length > RECORD_MAX_BYTES * 2) {
      onAutoLimit?.(taskId, "max_frames");
      void this.stop(taskId, "max_frames");
      return false;
    }
    rec.frames += 1;
    rec.bytesIn += buf.length;
    try {
      if (rec.ffmpeg.stdin && !rec.ffmpeg.stdin.destroyed && rec.ffmpeg.stdin.writable) {
        rec.ffmpeg.stdin.write(buf);
      }
    } catch { /* close handles teardown */ }
    return true;
  }

  async stop(taskId: string, stoppedBy = "bot_stop"): Promise<RecordingResult | null> {
    const rec = this.active.get(taskId);
    if (!rec) return this.lastFinished.get(taskId) ?? null;
    if (!rec.stopping) {
      rec.stopping = true;
      rec.stoppedBy = stoppedBy;
      if (rec.timer) { clearTimeout(rec.timer); rec.timer = null; }
      try {
        rec.ffmpeg.stdin?.end();
      } catch { /* ignore */ }
      if (rec.frames === 0) {
        // ffmpeg won't produce a valid video with 0 frames; terminate quickly.
        try { rec.ffmpeg.kill("SIGTERM"); } catch { /* ignore */ }
      }
      const killTimer = setTimeout(() => {
        try { rec.ffmpeg.kill("SIGKILL"); } catch { /* ignore */ }
      }, FFMPEG_CLOSE_TIMEOUT_MS);
      killTimer.unref?.();
      rec.donePromise.finally(() => clearTimeout(killTimer));
    }
    return rec.donePromise;
  }

  async stopAllForDevice(deviceId: string, reason = "device_offline"): Promise<void> {
    const matching = [...this.active.values()].filter((r) => r.deviceId === deviceId);
    await Promise.all(matching.map((r) => this.stop(r.taskId, reason)));
  }

  async dispose(): Promise<void> {
    await Promise.all([...this.active.keys()].map((id) => this.stop(id, "shutdown")));
  }

  private finalizeRecord(rec: ActiveRecording): void {
    if (this.active.get(rec.taskId) === rec) this.active.delete(rec.taskId);
    if (rec.timer) { clearTimeout(rec.timer); rec.timer = null; }
    const durationMs = Math.max(0, Date.now() - rec.startedAt);
    let finalPath: string | null = null;
    let bytes = 0;
    let warning: string | undefined;
    try {
      if (rec.frames > 0 && fs.existsSync(rec.outPath)) {
        const st = fs.statSync(rec.outPath);
        if (st.size > 0 && st.size <= RECORD_MAX_BYTES) {
          fs.chmodSync(rec.outPath, 0o600);
          finalPath = rec.outPath;
          bytes = st.size;
        } else {
          if (st.size > RECORD_MAX_BYTES) warning = `Grabación descartada por superar el tope de ${Math.round(RECORD_MAX_BYTES / (1024 * 1024))} MB.`;
          try { fs.unlinkSync(rec.outPath); } catch { /* ignore */ }
        }
      } else {
        if (fs.existsSync(rec.outPath)) {
          try { fs.unlinkSync(rec.outPath); } catch { /* ignore */ }
        }
        warning = rec.frames === 0 ? "No se recibieron fotogramas antes de detener la grabación." : (rec.stderrTail || "ffmpeg no generó un archivo de vídeo válido.");
      }
    } catch (err) {
      warning = String(err);
    }
    const result: RecordingResult = {
      recordingId: rec.recordingId,
      taskId: rec.taskId,
      tabId: rec.tabId,
      path: finalPath,
      format: "webm",
      audio: false,
      fps: rec.fps,
      frames: rec.frames,
      bytes,
      durationMs,
      stoppedBy: rec.stoppedBy,
      ...(warning ? { warning } : {}),
    };
    this.lastFinished.set(rec.taskId, result);
    rec.resolveDone(result);
  }
}
