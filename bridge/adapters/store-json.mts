import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DeviceRecord } from "../core/devices.mts";

export interface BotTokenRecord {
  botSlug: string;
  tokenHash: string;
  createdAt: number;
}

export interface AuditEntry {
  ts: string;
  event: string;
  botSlug?: string;
  deviceId?: string;
  host?: string;
  tool?: string;
  action?: string;
  outcome: "ok" | "denied" | "error";
  detail?: string;
}

const AUDIT_MAX_BYTES = 10 * 1024 * 1024;
const AUDIT_GENERATIONS = 3;

/** $XDG_STATE_HOME/threebot-browser (fallback ~/.local/state/threebot-browser); test override wins. */
export function resolveStateDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.THREEBOT_BROWSER_DATA_DIR) return path.resolve(env.THREEBOT_BROWSER_DATA_DIR);
  const base = env.XDG_STATE_HOME ? path.resolve(env.XDG_STATE_HOME) : path.join(os.homedir(), ".local", "state");
  return path.join(base, "threebot-browser");
}

/** Admin unix socket: env override, else $XDG_RUNTIME_DIR/threebot-browser/admin.sock.
 *  Without XDG_RUNTIME_DIR the /tmp fallback gets a per-user subdir (created 0700 at listen). */
export function resolveAdminSocketPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.THREEBOT_BROWSER_ADMIN_SOCK) return path.resolve(env.THREEBOT_BROWSER_ADMIN_SOCK);
  if (env.XDG_RUNTIME_DIR) return path.join(path.resolve(env.XDG_RUNTIME_DIR), "threebot-browser", "admin.sock");
  const uid = typeof process.getuid === "function" ? process.getuid() : "anon";
  return path.join(os.tmpdir(), `threebot-browser-${uid}`, "admin.sock");
}

export class JsonFileStore {
  private dir: string;

  constructor(dir: string) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(dir, 0o700); } catch { /* best effort on exotic filesystems */ }
  }

  getDir(): string {
    return this.dir;
  }

  private atomicWriteJson(filePath: string, data: unknown): void {
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, filePath);
  }

  private readJson<T>(fileName: string, empty: T, pick: (parsed: any) => T): T {
    const p = path.join(this.dir, fileName);
    if (!fs.existsSync(p)) return empty;
    try {
      return pick(JSON.parse(fs.readFileSync(p, "utf8")));
    } catch {
      return empty;
    }
  }

  loadDevices(): DeviceRecord[] {
    return this.readJson("devices.json", [] as DeviceRecord[], (parsed) =>
      Array.isArray(parsed?.devices) ? parsed.devices : []);
  }

  saveDevices(devices: DeviceRecord[]): void {
    this.atomicWriteJson(path.join(this.dir, "devices.json"), { version: 2, devices });
  }

  loadBots(): BotTokenRecord[] {
    return this.readJson("bots.json", [] as BotTokenRecord[], (parsed) =>
      Array.isArray(parsed?.bots) ? parsed.bots : []);
  }

  saveBots(bots: BotTokenRecord[]): void {
    this.atomicWriteJson(path.join(this.dir, "bots.json"), { version: 2, bots });
  }

  loadOrCreateMcpMasterSecret(): { secret: string; revokedSlugs: string[] } {
    const existing = this.readJson("mcp-secret.json", null as { secret: string; revokedSlugs: string[] } | null, (parsed) =>
      typeof parsed?.secret === "string" && /^[0-9a-f]{64}$/.test(parsed.secret)
        ? {
            secret: parsed.secret,
            revokedSlugs: Array.isArray(parsed.revokedSlugs)
              ? parsed.revokedSlugs.filter((s: unknown): s is string => typeof s === "string")
              : [],
          }
        : null);
    if (existing) return existing;
    const fresh = randomBytes(32).toString("hex");
    this.saveMcpMasterSecret(fresh, []);
    return { secret: fresh, revokedSlugs: [] };
  }

  saveMcpMasterSecret(secret: string, revokedSlugs: string[] = []): void {
    this.atomicWriteJson(path.join(this.dir, "mcp-secret.json"), { version: 1, secret, revokedSlugs, updatedAt: Date.now() });
  }

  appendAudit(entry: Omit<AuditEntry, "ts">): void {
    const line = JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n";
    const p = path.join(this.dir, "audit.jsonl");
    this.rotateAuditIfNeeded(p, Buffer.byteLength(line));
    fs.appendFileSync(p, line, { mode: 0o600 });
  }

  private rotateAuditIfNeeded(filePath: string, incomingBytes: number): void {
    let size = 0;
    try { size = fs.statSync(filePath).size; } catch { return; }
    if (size + incomingBytes <= AUDIT_MAX_BYTES) return;
    // High to low so each source is intact until its own move: .2 -> .3, .1 -> .2, current -> .1.
    for (let gen = AUDIT_GENERATIONS; gen >= 1; gen--) {
      const from = gen === 1 ? filePath : `${filePath}.${gen - 1}`;
      const to = `${filePath}.${gen}`;
      if (fs.existsSync(from)) fs.renameSync(from, to);
    }
  }
}
