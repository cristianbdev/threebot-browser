// playwright-core hands for Option B1. Exposes ONLY structured, ref-based browser
// actions over a task-scoped CDP relay; no MCP tool ever accepts arbitrary JavaScript.
// Playwright's own engine (ariaSnapshot mode:'ai', getByRef, actionability, isolated
// world) runs through the extension's audited chrome.debugger relay.
import { randomUUID } from "node:crypto";
import { chromium } from "playwright-core";
import type { Browser, BrowserContext, Dialog, Locator, Page } from "playwright-core";
import {
  CONFIRM_TIMEOUT_MS,
  MAX_SCREENSHOT_BYTES,
  MAX_SNAPSHOT_BYTES,
  hostOf,
  originOf,
  sanitizeUntrustedTitle,
  stripUrlForSummary,
  type BridgeErrorCode,
} from "../../shared/browser-protocol.mts";
// @ts-ignore - dependency-free plain JS policy helpers shared with the extension SW
import { isSensitiveField } from "../../extension/src/sw/policy.js";
import type { TaskManager, TaskRecord } from "../core/tasks.mts";
import type { ExtensionWsServer } from "./ws-server.mts";
import type { CdpRelay } from "./cdp-relay.mts";
import type { ScreenRecorder } from "./screen-recorder.mts";
import type { BrowserHands, GatedTask, ToolOutcome } from "../core/tools.mts";

const CONNECT_TIMEOUT_MS = 15_000;
const DEFAULT_ACTION_TIMEOUT_MS = 8_000;
const DEFAULT_SNAPSHOT_TIMEOUT_MS = 10_000;
const MAX_ACTION_TIMEOUT_MS = 15_000;
const DIALOG_GRACE_MS = 60;

export class HandsError extends Error {
  code: BridgeErrorCode;
  retryable: boolean;
  constructor(code: BridgeErrorCode, message: string) {
    super(message);
    this.name = "HandsError";
    this.code = code;
    this.retryable = ["stale_ref", "timeout", "rate_limited", "device_offline", "debugger_unavailable"].includes(code);
  }
}

interface SnapshotRefInfo {
  role: string;
  name: string;
}

interface SnapshotRecord {
  snapshotId: string;
  url: string;
  title: string;
  ariaTree: string;
  refs: Map<string, SnapshotRefInfo>;
  sensitiveRefs: Set<string>;
  hasSensitive: boolean;
  at: number;
  truncated: boolean;
}

interface PendingDialogInfo {
  dialog: Dialog;
  type: string;
  message: string;
  defaultValue: string;
  openedAt: number;
}

interface TaskState {
  taskId: string;
  deviceId: string;
  epoch: number;
  browser: Browser;
  context: BrowserContext;
  pageByTabId: Map<number, Page>;
  tabIdByPage: WeakMap<Page, number>;
  snapshots: Map<number, SnapshotRecord>;
  snapshotCounter: number;
  pendingDialogs: Map<Page, PendingDialogInfo>;
  dialogWaiters: Map<Page, Array<(dialog: PendingDialogInfo) => void>>;
  opCache: Map<string, { status: "inflight" } | { status: "done"; outcome: ToolOutcome }>;
  closing: boolean;
}

export interface PwExecutorOptions {
  tasks: TaskManager;
  wsServer: ExtensionWsServer;
  relay: CdpRelay;
  recorder?: ScreenRecorder;
  /** Test seam: override the cmd timeout used for extension confirmations/policy checks. */
  cmdTimeoutMs?: number;
  actionTimeoutMs?: number;
  snapshotTimeoutMs?: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function clampTimeout(raw: unknown, fallback: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return fallback;
  return Math.min(MAX_ACTION_TIMEOUT_MS, Math.max(200, Math.trunc(raw)));
}

function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return { text, truncated: false };
  let buf = Buffer.from(text, "utf8").subarray(0, maxBytes);
  // Do not cut in the middle of a UTF-8 sequence.
  let end = buf.length;
  while (end > 0 && (buf[end - 1]! & 0xc0) === 0x80) end -= 1;
  if (end > 0 && (buf[end - 1]! & 0x80) !== 0) end -= 1;
  buf = buf.subarray(0, end);
  return { text: `${buf.toString("utf8")}\n… [snapshot truncado a ${maxBytes} bytes]`, truncated: true };
}

/** Extract role/name metadata for refs from Playwright's AI aria snapshot YAML-ish text. */
export function parseAriaRefs(ariaTree: string): Map<string, SnapshotRefInfo> {
  const refs = new Map<string, SnapshotRefInfo>();
  for (const line of ariaTree.split("\n")) {
    const refMatch = /\[ref=([a-zA-Z0-9_-]+)\]/.exec(line);
    if (!refMatch) continue;
    const ref = refMatch[1]!;
    const clean = line.replace(/\[ref=[^\]]+\]/g, "").trim();
    const roleMatch = /^-\s+([a-zA-Z]+)(?:\s+"((?:[^"\\]|\\.)*)")?/.exec(clean);
    if (!roleMatch) {
      refs.set(ref, { role: "", name: "" });
      continue;
    }
    const role = roleMatch[1]!;
    const name = (roleMatch[2] ?? "").replace(/\\(.)/g, "$1").replace(/\s+/g, " ").trim().slice(0, 160);
    refs.set(ref, { role, name });
  }
  return refs;
}

const INPUT_ROLES = new Set(["textbox", "combobox", "searchbox", "spinbutton"]);
const MAX_SENSITIVE_CHECK_REFS = 80;
const SENSITIVE_CHECK_BATCH = 12;

/** ARGUS-01: replace values on lines belonging to sensitive refs with "[redactado]" (including indented child lines). */
export function redactAriaTree(ariaTree: string, sensitiveRefs: ReadonlySet<string>): string {
  if (sensitiveRefs.size === 0) return ariaTree;
  const lines = ariaTree.split("\n");
  const out: string[] = [];
  let skipIndent: number | null = null;
  for (const line of lines) {
    const indent = line.length - line.trimStart().length;
    if (skipIndent !== null) {
      if (line.trim() !== "" && indent > skipIndent) continue;
      skipIndent = null;
    }
    const refMatch = /\[ref=([a-zA-Z0-9_-]+)\]/.exec(line);
    if (refMatch && sensitiveRefs.has(refMatch[1]!)) {
      const token = refMatch[0];
      const refEnd = line.indexOf(token) + token.length;
      const colonIdx = line.indexOf(":", refEnd);
      if (colonIdx !== -1) {
        if (line.slice(colonIdx + 1).trim() === "") skipIndent = indent;
        out.push(`${line.slice(0, colonIdx)}: "[redactado]"`);
        continue;
      }
    }
    out.push(line);
  }
  return out.join("\n");
}

const ALLOWED_NAMED_KEYS = new Set([
  "Enter", "Tab", "Escape", "Backspace", "Delete", "Space", " ",
  "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight",
  "Home", "End", "PageUp", "PageDown", "Insert",
  "F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8", "F9", "F10", "F11", "F12",
]);
const ALLOWED_MODIFIERS = new Set(["Control", "Alt", "Shift", "Meta", "ControlOrMeta"]);

/** ARGUS-06: validate press keys/shortcuts and block clipboard-paste chords everywhere. */
export function classifyPressKey(rawKey: string): { valid: boolean; isPaste: boolean; isPrintable: boolean; isEnter: boolean; reason?: string } {
  const key = rawKey.trim();
  if (!key || key.length > 40) return { valid: false, isPaste: false, isPrintable: false, isEnter: false, reason: "Invalid key." };
  const parts = key.split("+");
  const main = parts[parts.length - 1]!;
  const mods = parts.slice(0, -1);
  for (const m of mods) {
    if (!ALLOWED_MODIFIERS.has(m)) {
      return { valid: false, isPaste: false, isPrintable: false, isEnter: false, reason: `Unsupported modifier: ${m}` };
    }
  }
  const singleChar = [...main].length === 1;
  if (!singleChar && !ALLOWED_NAMED_KEYS.has(main)) {
    return { valid: false, isPaste: false, isPrintable: false, isEnter: false, reason: `Unsupported key: ${main}` };
  }
  const lowerMods = new Set(mods.map((m) => m.toLowerCase()));
  const lowerMain = main.toLowerCase();
  const isPaste =
    ((lowerMods.has("control") || lowerMods.has("meta") || lowerMods.has("controlormeta")) && lowerMain === "v")
    || (lowerMods.has("shift") && lowerMain === "insert");
  const isPrintable = (mods.length === 0 || (mods.length === 1 && lowerMods.has("shift"))) && (singleChar || main === "Space");
  const isEnter = mods.length === 0 && main === "Enter";
  return { valid: true, isPaste, isPrintable, isEnter };
}

function mapConfirmErrorCode(code: string): BridgeErrorCode {
  if (code === "shared_tab_origin_locked") return "origin_locked";
  return code as BridgeErrorCode;
}

export class PwExecutor implements BrowserHands {
  private tasks: TaskManager;
  private wsServer: ExtensionWsServer;
  private relay: CdpRelay;
  private recorder: ScreenRecorder | null;
  private opts: PwExecutorOptions;
  private states = new Map<string, TaskState>();

  constructor(opts: PwExecutorOptions) {
    this.opts = opts;
    this.tasks = opts.tasks;
    this.wsServer = opts.wsServer;
    this.relay = opts.relay;
    this.recorder = opts.recorder ?? null;
    // ARGUS-02/03: clear per-page pendingDialog whenever Chrome closes a dialog externally.
    this.relay.setDialogClosedListener((taskId, tabId) => {
      const state = this.states.get(taskId);
      if (!state) return;
      const page = state.pageByTabId.get(tabId);
      if (page) state.pendingDialogs.delete(page);
    });
    if (this.recorder) {
      const rec = this.recorder;
      this.wsServer.setRecordHandlers({
        onFrame: (deviceId, msg) => {
          const taskId = typeof msg.taskId === "string" ? msg.taskId : "";
          const data = typeof msg.data === "string" ? msg.data : "";
          if (!taskId || !data) return;
          rec.pushFrame(deviceId, taskId, data, (tid, reason) => {
            const t = this.tasks.get(tid);
            if (t) {
              void this.wsServer.request(t.deviceId, "cmd", {
                cmd: { taskId: tid, epoch: t.epoch, op: "recordStop", args: { reason } },
              }, 3000).catch(() => {});
            }
          });
        },
        onStopped: (_deviceId, msg) => {
          const taskId = typeof msg.taskId === "string" ? msg.taskId : "";
          const reason = typeof msg.reason === "string" ? msg.reason : "extension_stopped";
          if (taskId) void rec.stop(taskId, reason);
        },
        onTaskState: (_deviceId, taskId, state, reason) => {
          if (state === "human_control" || state === "ended") {
            void rec.stop(taskId, reason ?? state);
          }
        },
        onDeviceOffline: (deviceId) => {
          void rec.stopAllForDevice(deviceId, "device_offline");
        },
      });
    }
  }

  async dispose(): Promise<void> {
    await this.recorder?.dispose().catch(() => {});
    for (const taskId of [...this.states.keys()]) {
      await this.closeTask(taskId, "shutdown");
    }
  }

  // ---------------------------------------------------------------- connection lifecycle

  private async ensureState(gated: GatedTask): Promise<TaskState> {
    const existing = this.states.get(gated.taskId);
    if (existing && !existing.closing && existing.epoch === gated.epoch && existing.browser.isConnected()) {
      return existing;
    }
    if (existing) await this.closeTask(gated.taskId, "reconnect");

    const handle = await this.relay.openSession(gated.taskId, gated.deviceId, gated.epoch);
    let browser: Browser;
    try {
      browser = await chromium.connectOverCDP(handle.wsUrl, {
        timeout: CONNECT_TIMEOUT_MS,
        noDefaults: true,
        isLocal: true,
      });
    } catch (err) {
      this.relay.closeTask(gated.taskId, { notifyExtension: true, reason: "connect_failed" });
      throw new HandsError("cdp_error", `playwright-core no pudo conectar al relay CDP de la tarea: ${errMessage(err)}`);
    }
    const context = browser.contexts()[0];
    if (!context) {
      await browser.close().catch(() => {});
      this.relay.closeTask(gated.taskId, { notifyExtension: true, reason: "no_context" });
      throw new HandsError("cdp_error", "playwright-core no encontró el contexto por defecto del relay.");
    }
    const state: TaskState = {
      taskId: gated.taskId,
      deviceId: gated.deviceId,
      epoch: gated.epoch,
      browser,
      context,
      pageByTabId: new Map(),
      tabIdByPage: new WeakMap(),
      snapshots: new Map(),
      snapshotCounter: 0,
      pendingDialogs: new Map(),
      dialogWaiters: new Map(),
      opCache: new Map(),
      closing: false,
    };
    this.states.set(gated.taskId, state);
    browser.on("disconnected", () => {
      if (this.states.get(gated.taskId) === state) this.states.delete(gated.taskId);
    });
    for (const page of context.pages()) this.wirePage(state, page);
    context.on("page", (page) => this.wirePage(state, page));
    await Promise.all(context.pages().map((page) => this.registerPageIdentity(state, page)));
    return state;
  }

  private wirePage(state: TaskState, page: Page): void {
    page.on("dialog", (dialog) => {
      if (state.closing) return;
      const info: PendingDialogInfo = {
        dialog,
        type: dialog.type(),
        message: dialog.message(),
        defaultValue: dialog.defaultValue(),
        openedAt: Date.now(),
      };
      state.pendingDialogs.set(page, info);
      const waiters = state.dialogWaiters.get(page)?.splice(0) ?? [];
      for (const resolve of waiters) resolve(info);
    });
    // ARGUS-02: main-frame navigation or page close always clears any open JS dialog on that page.
    page.on("framenavigated", (frame) => {
      if (frame === page.mainFrame()) state.pendingDialogs.delete(page);
    });
    page.on("close", () => {
      state.pendingDialogs.delete(page);
      state.dialogWaiters.delete(page);
      const tabId = state.tabIdByPage.get(page);
      if (typeof tabId === "number" && state.pageByTabId.get(tabId) === page) {
        state.pageByTabId.delete(tabId);
      }
    });
    void this.registerPageIdentity(state, page);
  }

  /** ARGUS-08: resolve exact tabId for a Playwright Page via inert nonce correlation on its CDP sessionId (no Target.attachToTarget). */
  private async registerPageIdentity(state: TaskState, page: Page): Promise<number | null> {
    const known = state.tabIdByPage.get(page);
    if (typeof known === "number") return known;
    if (state.closing || page.isClosed()) return null;
    const nonce = `tb_id_${randomUUID()}`;
    const waitTabId = this.relay.waitForPageIdentity(nonce, 2500);
    try {
      const evalPromise = page.evaluate((x) => x, nonce);
      evalPromise.catch(() => {});
      await Promise.race([evalPromise, sleep(2500)]);
      const tabId = await waitTabId;
      if (typeof tabId === "number") {
        state.pageByTabId.set(tabId, page);
        state.tabIdByPage.set(page, tabId);
        return tabId;
      }
    } catch {
      // Best-effort: page may have closed or be blocked by a dialog.
    }
    return null;
  }

  async closeTask(taskId: string, reason = "closed"): Promise<void> {
    const state = this.states.get(taskId);
    if (!state) {
      this.relay.closeTask(taskId, { notifyExtension: true, reason });
      return;
    }
    state.closing = true;
    state.pendingDialogs.clear();
    state.dialogWaiters.clear();
    state.pageByTabId.clear();
    this.states.delete(taskId);
    // Close the relay first so the extension receives the exact reason (e.g. "reconnect" vs "closed")
    // before Playwright's WS close fires a generic "playwright_closed".
    this.relay.closeTask(taskId, { notifyExtension: true, reason });
    await Promise.race([state.browser.close().catch(() => {}), sleep(1000)]);
  }

  closeTab(taskId: string, tabId: number): void {
    const state = this.states.get(taskId);
    if (!state) return;
    state.snapshots.delete(tabId);
    const page = state.pageByTabId.get(tabId);
    if (page) {
      state.pendingDialogs.delete(page);
      state.dialogWaiters.delete(page);
      state.pageByTabId.delete(tabId);
    }
  }

  /** Diagnostics for tests: the pages playwrght-core actually sees in this task's connection. */
  debugTaskPages(taskId: string): Array<{ url: string; closed: boolean }> {
    const state = this.states.get(taskId);
    if (!state) return [];
    return state.context.pages().map((page) => ({ url: page.url(), closed: page.isClosed() }));
  }

  // ---------------------------------------------------------------- helpers

  private currentTask(taskId: string): TaskRecord {
    const task = this.tasks.get(taskId);
    if (!task) throw new HandsError("no_task", "Unknown task.");
    if (task.state === "ended") throw new HandsError("task_ended", "Task has ended.");
    return task;
  }

  private async pageForTab(state: TaskState, task: TaskRecord, tabId?: number): Promise<{ page: Page; tabId: number }> {
    const targetTabId = typeof tabId === "number" ? tabId : task.tabs[0]?.tabId;
    if (typeof targetTabId !== "number") throw new HandsError("tab_not_in_task", "La tarea no tiene pestañas abiertas.");
    if (!task.tabs.some((tb) => tb.tabId === targetTabId)) {
      throw new HandsError("tab_not_in_task", "Esa pestaña no pertenece a esta tarea.");
    }
    // ARGUS-08: resolve strictly by tabId identity (never by positional index in context.pages()).
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      const existing = state.pageByTabId.get(targetTabId);
      if (existing && !existing.isClosed()) return { page: existing, tabId: targetTabId };
      for (const p of state.context.pages()) {
        if (!p.isClosed() && state.tabIdByPage.get(p) === undefined) {
          await this.registerPageIdentity(state, p);
        }
      }
      const mapped = state.pageByTabId.get(targetTabId);
      if (mapped && !mapped.isClosed()) return { page: mapped, tabId: targetTabId };
      await sleep(25);
    }
    throw new HandsError("cdp_error", "playwright-core aún no identifica la pestaña solicitada en el relay.");
  }

  private async confirmViaExtension(gated: GatedTask, tabId: number, args: Record<string, unknown>): Promise<void> {
    const result = await this.wsServer.request(
      gated.deviceId,
      "cmd",
      {
        cmd: {
          taskId: gated.taskId,
          epoch: gated.epoch,
          op: "confirm",
          args: { tabId, ...args },
        },
      },
      this.opts.cmdTimeoutMs ?? (CONFIRM_TIMEOUT_MS + 30_000),
    );
    if (!result.ok) throw new HandsError(mapConfirmErrorCode(result.error.code), result.error.message);
  }

  private async sensitiveCheckViaExtension(gated: GatedTask, tabId: number, url: string): Promise<boolean> {
    const result = await this.wsServer.request(
      gated.deviceId,
      "cmd",
      { cmd: { taskId: gated.taskId, epoch: gated.epoch, op: "sensitiveCheck", args: { tabId, url } } },
      this.opts.cmdTimeoutMs ?? 10_000,
    );
    if (!result.ok) throw new HandsError(mapConfirmErrorCode(result.error.code), result.error.message);
    return result.data?.sensitive === true;
  }

  private async describeElementForPolicy(loc: Locator, timeoutMs: number): Promise<{ type: string | null; autocomplete: string | null; name: string | null; id: string | null }> {
    await loc.waitFor({ state: "attached", timeout: timeoutMs });
    const attrTimeout = Math.min(timeoutMs, 1500);
    const [type, autocomplete, name, id] = await Promise.all([
      loc.getAttribute("type", { timeout: attrTimeout }).catch(() => null),
      loc.getAttribute("autocomplete", { timeout: attrTimeout }).catch(() => null),
      loc.getAttribute("name", { timeout: attrTimeout }).catch(() => null),
      loc.getAttribute("id", { timeout: attrTimeout }).catch(() => null),
    ]);
    return { type, autocomplete, name, id };
  }

  private async accessibleNameFor(state: TaskState, tabId: number, ref: string, loc: Locator): Promise<string> {
    const known = state.snapshots.get(tabId)?.refs.get(ref);
    if (known?.name) return known.name;
    try {
      const snap = await loc.ariaSnapshot({ timeout: 1500 });
      const m = /^-\s+\w+\s+"((?:[^"\\]|\\.)*)"/.exec(snap.trim());
      if (m) return m[1]!.replace(/\\(.)/g, "$1").slice(0, 160);
    } catch { /* best effort */ }
    return "";
  }

  private maybeDialogOpened(state: TaskState, page: Page): { type: string; message: string; defaultValue: string } | null {
    const pending = state.pendingDialogs.get(page);
    if (!pending) return null;
    return { type: pending.type, message: pending.message, defaultValue: pending.defaultValue };
  }

  /**
   * Run a Playwright action while racing against a dialog opening on THIS page. A JS dialog
   * blocks the renderer and would otherwise hang the action until timeout; return dialogOpened
   * instead and let mybrowser_act { action: "dialog" } resolve it.
   */
  private async runWithDialogRace(state: TaskState, page: Page, action: Promise<unknown>): Promise<{ dialog: PendingDialogInfo | null; value: unknown }> {
    if (state.pendingDialogs.has(page)) {
      throw new HandsError("blocked_by_dialog", "Hay un diálogo JS pendiente en esta pestaña; resuélvelo con mybrowser_act { action: \"dialog\", accept, promptText? }.");
    }
    let resolveDialog!: (dialog: PendingDialogInfo) => void;
    const dialogPromise = new Promise<PendingDialogInfo>((resolve) => { resolveDialog = resolve; });
    const waiters = state.dialogWaiters.get(page) ?? [];
    waiters.push(resolveDialog);
    state.dialogWaiters.set(page, waiters);
    // If the dialog wins the race the action promise may still settle later (possibly with
    // an error after the dialog is dismissed); swallow it so it never becomes unhandled.
    action.catch(() => {});
    try {
      const first = await Promise.race([
        action.then((value) => ({ kind: "value" as const, value })),
        dialogPromise.then((dialog) => ({ kind: "dialog" as const, dialog })),
      ]);
      if (first.kind === "dialog") return { dialog: first.dialog, value: undefined };
      const late = await Promise.race([
        dialogPromise.then((dialog) => ({ kind: "dialog" as const, dialog })),
        sleep(DIALOG_GRACE_MS).then(() => ({ kind: "none" as const })),
      ]);
      if (late.kind === "dialog") return { dialog: late.dialog, value: undefined };
      return { dialog: null, value: first.value };
    } catch (err) {
      const pending = state.pendingDialogs.get(page);
      if (pending) return { dialog: pending, value: undefined };
      throw err;
    } finally {
      const list = state.dialogWaiters.get(page);
      if (list) {
        const idx = list.indexOf(resolveDialog);
        if (idx >= 0) list.splice(idx, 1);
      }
    }
  }

  private mapPlaywrightError(err: unknown, taskId: string): HandsError {
    if (err instanceof HandsError) return err;
    const message = errMessage(err);
    const task = this.tasks.get(taskId);
    if (task?.state === "ended") return new HandsError("task_ended", "La tarea terminó mientras se ejecutaba la acción.");
    if (/Target page, context or browser has been closed|Target closed|Browser has been closed|Session closed|CDP relay closed|Connection closed/i.test(message)) {
      return new HandsError("cdp_error", `Conexión con el navegador cerrada: ${message}`);
    }
    if (/Unknown ref|unknown ref|getByRef|ref .*not found|not known/i.test(message)) {
      return new HandsError("stale_ref", `La referencia ya no existe; pide un nuevo snapshot. (${message})`);
    }
    if (/element is not visible|not enabled|not stable|intercepts pointer events|outside of the viewport|not editable|element is not attached|Element is not an <input>|Cannot select option|strict mode violation/i.test(message)) {
      return new HandsError("not_actionable", `El elemento no es accionable: ${message}`);
    }
    if (/Timeout \d+ms exceeded|TimeoutError/i.test(message)) {
      if (/waiting for locator|waiting for getByRef|waiting for element/i.test(message)) {
        return new HandsError("element_not_found", `El elemento no apareció a tiempo: ${message}`);
      }
      return new HandsError("timeout", `Tiempo de espera agotado: ${message}`);
    }
    if (/net::ERR_|NS_ERROR|Navigation failed|Cannot navigate/i.test(message)) {
      return new HandsError("cdp_error", `Fallo de navegación: ${message}`);
    }
    return new HandsError("cdp_error", message);
  }

  private async resolveRef(state: TaskState, page: Page, tabId: number, ref: string, snapshotId: unknown): Promise<{ loc: Locator; latest: SnapshotRecord | null }> {
    const latest = state.snapshots.get(tabId) ?? null;
    if (typeof snapshotId === "string" && snapshotId && latest && snapshotId !== latest.snapshotId) {
      throw new HandsError("stale_ref", "Ese snapshotId ya no es el último de esta pestaña; pide un nuevo snapshot.");
    }
    return { loc: page.getByRef(ref), latest };
  }

  // ---------------------------------------------------------------- snapshot

  /**
   * ARGUS-01: identify sensitive input refs in the snapshot and fail-closed if inspection
   * fails or exceeds the per-snapshot budget so secrets (password, card, OTP) never leak.
   */
  private async findSensitiveRefs(page: Page, refs: Map<string, SnapshotRefInfo>): Promise<Set<string>> {
    const sensitive = new Set<string>();
    const candidates: string[] = [];
    for (const [ref, info] of refs) {
      const role = info.role.toLowerCase();
      if (INPUT_ROLES.has(role) || isSensitiveField({ name: info.name })) {
        candidates.push(ref);
      }
    }
    if (candidates.length === 0) return sensitive;
    const toInspect = candidates.slice(0, MAX_SENSITIVE_CHECK_REFS);
    // Fail-closed: any input ref beyond the budget is treated as sensitive and redacted.
    for (let i = MAX_SENSITIVE_CHECK_REFS; i < candidates.length; i++) {
      sensitive.add(candidates[i]!);
    }
    for (let i = 0; i < toInspect.length; i += SENSITIVE_CHECK_BATCH) {
      const batch = toInspect.slice(i, i + SENSITIVE_CHECK_BATCH);
      await Promise.all(batch.map(async (ref) => {
        try {
          const loc = page.getByRef(ref);
          const attrs = await this.describeElementForPolicy(loc, 1500);
          if (isSensitiveField({
            type: attrs.type,
            autocomplete: attrs.autocomplete,
            name: attrs.name,
            id: attrs.id,
          })) {
            sensitive.add(ref);
          }
        } catch {
          // Fail-closed: if we could not verify whether this input is sensitive, redact it.
          sensitive.add(ref);
        }
      }));
    }
    return sensitive;
  }

  async snapshot(gated: GatedTask, args: Record<string, any>): Promise<ToolOutcome> {
    const state = await this.ensureState(gated);
    const task = this.currentTask(gated.taskId);
    const { page, tabId } = await this.pageForTab(state, task, typeof args.tab === "number" ? args.tab : undefined);
    const url = stripUrlForSummary(page.url());
    const last = state.snapshots.get(tabId);
    const pendingDialog = state.pendingDialogs.get(page) ?? null;

    if (pendingDialog) {
      // Renderer is blocked while a JS dialog is open on THIS page: never call ariaSnapshot,
      // it would hang. Report the pending dialog and reuse the last known redacted tree.
      state.snapshotCounter += 1;
      const snapshotId = `snap_${Date.now().toString(36)}_${state.snapshotCounter}`;
      const payload: Record<string, unknown> = {
        taskId: gated.taskId,
        snapshotId,
        url,
        title: last?.title ?? "",
        untrusted: true,
        ariaTree: last?.ariaTree ?? "",
        pendingDialog: { type: pendingDialog.type, message: pendingDialog.message, defaultValue: pendingDialog.defaultValue },
        ...(last?.truncated ? { truncated: true, truncatedNotice: `ariaTree truncado a ${MAX_SNAPSHOT_BYTES} bytes.` } : {}),
      };
      if (last) {
        state.snapshots.set(tabId, { ...last, snapshotId, url, at: Date.now() });
      }
      return { ok: true, payload };
    }

    let fullTree: string;
    try {
      fullTree = await page.ariaSnapshot({ mode: "ai", timeout: this.opts.snapshotTimeoutMs ?? DEFAULT_SNAPSHOT_TIMEOUT_MS });
    } catch (err) {
      throw this.mapPlaywrightError(err, gated.taskId);
    }
    const { text: boundedText, truncated } = truncateUtf8(fullTree, MAX_SNAPSHOT_BYTES);
    const refs = parseAriaRefs(boundedText);
    const sensitiveRefs = await this.findSensitiveRefs(page, refs);
    const text = redactAriaTree(boundedText, sensitiveRefs);
    state.snapshotCounter += 1;
    const snapshotId = `snap_${Date.now().toString(36)}_${state.snapshotCounter}`;
    let title = last?.title ?? "";
    try { title = sanitizeUntrustedTitle(await page.title()); } catch { /* keep last */ }
    const record: SnapshotRecord = {
      snapshotId, url, title, ariaTree: text, refs, sensitiveRefs, hasSensitive: sensitiveRefs.size > 0, at: Date.now(), truncated,
    };
    state.snapshots.set(tabId, record);
    // Satisfies any post-handback or post-ambiguous-outcome fresh-snapshot requirement.
    this.tasks.clearSnapshotRequired(gated.taskId, gated.epoch);
    const payload: Record<string, unknown> = {
      taskId: gated.taskId,
      snapshotId,
      url,
      title,
      untrusted: true,
      ariaTree: text,
      pendingDialog: null,
      ...(truncated ? { truncated: true, truncatedNotice: `ariaTree truncado a ${MAX_SNAPSHOT_BYTES} bytes; usa refs del árbol visible o acota con mybrowser_act.` } : {}),
    };
    return { ok: true, payload };
  }

  private mapDispatchedError(err: unknown, gated: GatedTask): HandsError {
    if (err instanceof HandsError) return err;
    const message = errMessage(err);
    const task = this.tasks.get(gated.taskId);
    if (task?.state === "ended") return new HandsError("task_ended", "La tarea terminó mientras se ejecutaba la acción.");
    if (task?.state === "human_control") return new HandsError("human_in_control", "El usuario tomó el control mientras se ejecutaba la acción.");
    // If the connection/relay dropped or the command timed out AFTER dispatch to Chrome,
    // we cannot tell whether Chrome already applied the click/input/navigation. Refuse blind
    // retries by returning ambiguous_outcome (retryable=false) and forcing a fresh snapshot.
    const isTransportLoss = /Target page, context or browser has been closed|Target closed|Browser has been closed|Session closed|CDP relay closed|Connection closed|Extension is offline/i.test(message);
    const isPostDispatchTimeout = /Timeout \d+ms exceeded|TimeoutError/i.test(message) && !/waiting for locator|waiting for getByRef|waiting for element/i.test(message);
    if (isTransportLoss || isPostDispatchTimeout) {
      this.tasks.markSnapshotRequired(gated.taskId, gated.epoch);
      return new HandsError(
        "ambiguous_outcome",
        `La conexión se cortó o caducó durante la acción; resultado desconocido (no repitas a ciegas, haz un mybrowser_snapshot fresco para comprobar el estado de la página). (${message})`,
      );
    }
    return this.mapPlaywrightError(err, gated.taskId);
  }

  // ---------------------------------------------------------------- act

  async act(gated: GatedTask, args: Record<string, any>): Promise<ToolOutcome> {
    const action = args.action as string;
    const opId = typeof args.opId === "string" && args.opId ? args.opId : null;
    const state = await this.ensureState(gated);
    const task = this.currentTask(gated.taskId);

    // Post-handback / post-ambiguous-outcome invariant: the bot must re-observe the page
    // via a fresh mybrowser_snapshot before executing any action (except resolving a pending dialog, ARGUS-17).
    if (action !== "dialog" && task.snapshotRequiredEpoch !== undefined && gated.epoch >= task.snapshotRequiredEpoch) {
      throw new HandsError(
        "snapshot_required",
        "La página pudo cambiar (tras devolver el control o tras un resultado incierto); haz primero un mybrowser_snapshot fresco antes de actuar.",
      );
    }

    if (opId) {
      const cached = state.opCache.get(opId);
      if (cached?.status === "inflight") {
        throw new HandsError("duplicate_operation", `La operación ${opId} ya está en curso en esta época.`);
      }
      if (cached?.status === "done" && cached.outcome.ok) {
        return { ok: true, payload: { ...cached.outcome.payload, deduplicated: true } };
      }
      if (state.opCache.size >= 64) {
        const oldest = state.opCache.keys().next().value;
        if (oldest !== undefined) state.opCache.delete(oldest);
      }
      state.opCache.set(opId, { status: "inflight" });
    }

    try {
      const outcome = await this.runActInner(state, task, gated, args, action);
      if (opId && outcome.ok) state.opCache.set(opId, { status: "done", outcome });
      else if (opId) state.opCache.delete(opId);
      return outcome;
    } catch (err) {
      if (opId) state.opCache.delete(opId);
      throw err;
    }
  }

  private async runActInner(state: TaskState, task: TaskRecord, gated: GatedTask, args: Record<string, any>, action: string): Promise<ToolOutcome> {
    const { page, tabId } = await this.pageForTab(state, task, typeof args.tab === "number" ? args.tab : undefined);
    const timeoutMs = clampTimeout(args.timeoutMs, this.opts.actionTimeoutMs ?? DEFAULT_ACTION_TIMEOUT_MS);
    const urlNow = () => stripUrlForSummary(page.url());

    try {
      if (action === "dialog") {
        const pending = state.pendingDialogs.get(page);
        if (!pending) throw new HandsError("invalid_arguments", "No hay ningún diálogo JS pendiente en esta pestaña.");
        const accept = args.accept === true;
        const promptText = typeof args.promptText === "string" ? args.promptText : undefined;
        // ARGUS-05: accepting confirm/prompt/beforeunload passes through the 1-to-1 confirmation policy.
        if (accept && (pending.type === "confirm" || pending.type === "prompt" || pending.type === "beforeunload")) {
          const snippet = pending.message.replace(/\s+/g, " ").trim().slice(0, 80);
          await this.confirmViaExtension(gated, tabId, {
            actionLabel: `aceptar el diálogo «${snippet || pending.type}»`,
            accessibleName: snippet,
            consequential: args.consequential === true,
          });
        }
        try {
          if (accept) await pending.dialog.accept(promptText);
          else await pending.dialog.dismiss();
        } catch (err) {
          // ARGUS-02: if the user already dismissed the dialog manually, clear the stale record.
          if (/No dialog is showing|already handled/i.test(errMessage(err))) {
            state.pendingDialogs.delete(page);
            throw new HandsError("invalid_arguments", "El diálogo JS ya había sido cerrado fuera del bot.");
          }
          throw this.mapPlaywrightError(err, gated.taskId);
        }
        state.pendingDialogs.delete(page);
        return {
          ok: true,
          payload: {
            ok: true, action: "dialog", accepted: accept,
            dialog: { type: pending.type, message: pending.message, defaultValue: pending.defaultValue },
            url: urlNow(),
          },
        };
      }

      if (state.pendingDialogs.has(page)) {
        throw new HandsError("blocked_by_dialog", "Hay un diálogo JS pendiente en esta pestaña; resuélvelo con mybrowser_act { action: \"dialog\", accept, promptText? }.");
      }

      if (action === "navigate") {
        const url = String(args.url ?? "");
        const targetOrigin = originOf(url);
        if (!targetOrigin) throw new HandsError("url_blocked", "URL bloqueada o no http(s).");
        const nav = this.tasks.checkSharedNavigation(gated.taskId, targetOrigin);
        if (!nav.ok) {
          throw new HandsError(nav.code === "shared_tab_origin_locked" ? "origin_locked" : nav.code, nav.message);
        }
        await this.confirmViaExtension(gated, tabId, {
          actionLabel: `navegar a ${hostOf(url) || "otra página"}`,
          targetUrl: url,
          consequential: args.consequential === true,
        });
        let response;
        try {
          response = await page.goto(url, { timeout: timeoutMs, waitUntil: "domcontentloaded" });
        } catch (err) {
          throw this.mapDispatchedError(err, gated);
        }
        state.snapshots.delete(tabId);
        return {
          ok: true,
          payload: {
            ok: true, action: "navigate", url: urlNow(), navigated: true,
            status: typeof response?.status === "function" ? response.status() : null,
            host: hostOf(page.url()) || "",
          },
        };
      }

      if (action === "scroll") {
        try {
          if (typeof args.ref === "string") {
            const { loc } = await this.resolveRef(state, page, tabId, args.ref, args.snapshotId);
            await loc.scrollIntoViewIfNeeded({ timeout: timeoutMs });
            return { ok: true, payload: { ok: true, action: "scroll", ref: args.ref, url: urlNow() } };
          }
          const deltaY = typeof args.deltaY === "number" && Number.isFinite(args.deltaY) ? args.deltaY : 500;
          const deltaX = typeof args.deltaX === "number" && Number.isFinite(args.deltaX) ? args.deltaX : 0;
          await page.mouse.wheel(deltaX, deltaY);
          return { ok: true, payload: { ok: true, action: "scroll", deltaX, deltaY, url: urlNow() } };
        } catch (err) {
          throw this.mapPlaywrightError(err, gated.taskId);
        }
      }

      // Remaining actions operate on a snapshot ref.
      const ref = String(args.ref ?? "");
      const { loc, latest } = await this.resolveRef(state, page, tabId, ref, args.snapshotId);

      if (action === "type") {
        let attrs;
        try {
          attrs = await this.describeElementForPolicy(loc, timeoutMs);
        } catch (err) {
          throw this.mapPlaywrightError(err, gated.taskId);
        }
        if (isSensitiveField({ type: attrs.type, autocomplete: attrs.autocomplete, name: attrs.name, id: attrs.id })) {
          throw new HandsError("sensitive_field", "Ese campo es sensible; el bot no puede escribir en él.");
        }
        const accessibleName = latest?.refs.get(ref)?.name ?? (await this.accessibleNameFor(state, tabId, ref, loc));
        await this.confirmViaExtension(gated, tabId, {
          actionLabel: `escribir en «${accessibleName || "un campo"}»`,
          accessibleName,
          consequential: args.consequential === true,
        });
        const text = String(args.text ?? "");
        const clear = args.clear !== false; // default true
        let raced;
        try {
          const doType = async () => {
            if (clear) {
              await loc.fill(text, { timeout: timeoutMs });
            } else {
              await loc.focus({ timeout: timeoutMs });
              await loc.press("End", { timeout: timeoutMs }).catch(() => {});
              await loc.pressSequentially(text, { timeout: timeoutMs });
            }
          };
          raced = await this.runWithDialogRace(state, page, doType());
        } catch (err) {
          throw this.mapDispatchedError(err, gated);
        }
        const dialogOpened = raced.dialog ? this.maybeDialogOpened(state, page) : null;
        return {
          ok: true,
          payload: { ok: true, action: "type", ref, clear, url: urlNow(), ...(dialogOpened ? { dialogOpened } : {}) },
        };
      }

      if (action === "select") {
        const rawValue = args.value;
        const values = typeof rawValue === "string" ? rawValue : Array.isArray(rawValue) ? rawValue.map(String) : [];
        const accessibleName = latest?.refs.get(ref)?.name ?? (await this.accessibleNameFor(state, tabId, ref, loc));
        await this.confirmViaExtension(gated, tabId, {
          actionLabel: `seleccionar en «${accessibleName || "un campo"}»`,
          accessibleName,
          consequential: args.consequential === true,
        });
        let raced;
        try {
          raced = await this.runWithDialogRace(state, page, loc.selectOption(values, { timeout: timeoutMs }));
        } catch (err) {
          throw this.mapDispatchedError(err, gated);
        }
        const dialogOpened = raced.dialog ? this.maybeDialogOpened(state, page) : null;
        return {
          ok: true,
          payload: { ok: true, action: "select", ref, values, url: urlNow(), ...(dialogOpened ? { dialogOpened } : {}) },
        };
      }

      if (action === "hover") {
        const accessibleName = latest?.refs.get(ref)?.name ?? (await this.accessibleNameFor(state, tabId, ref, loc));
        await this.confirmViaExtension(gated, tabId, {
          actionLabel: `pasar el cursor por «${accessibleName || "un elemento"}»`,
          accessibleName,
          consequential: args.consequential === true,
        });
        try {
          await loc.hover({ timeout: timeoutMs });
        } catch (err) {
          throw this.mapPlaywrightError(err, gated.taskId);
        }
        return { ok: true, payload: { ok: true, action: "hover", ref, url: urlNow() } };
      }

      if (action === "click" || action === "press") {
        let isFileInput = false;
        let targetIsSensitive = false;
        let accessibleName = latest?.refs.get(ref)?.name ?? "";
        const key = action === "press" ? String(args.key ?? "") : "";
        const keyInfo = action === "press" ? classifyPressKey(key) : null;
        if (action === "press") {
          if (!keyInfo?.valid) {
            throw new HandsError("invalid_arguments", keyInfo?.reason || `Tecla no permitida: ${key}`);
          }
          // ARGUS-06: block clipboard paste shortcuts everywhere so clipboard content cannot be exfiltrated via snapshot.
          if (keyInfo.isPaste) {
            throw new HandsError("operation_not_allowed", "Los atajos de pegado del portapapeles (Ctrl+V / Cmd+V / Shift+Insert) están bloqueados.");
          }
        }
        try {
          const attrs = await this.describeElementForPolicy(loc, timeoutMs);
          isFileInput = String(attrs.type ?? "").toLowerCase() === "file";
          targetIsSensitive = isSensitiveField({
            type: attrs.type, autocomplete: attrs.autocomplete, name: attrs.name, id: attrs.id,
          });
        } catch (err) {
          throw this.mapPlaywrightError(err, gated.taskId);
        }
        if (action === "press" && targetIsSensitive) {
          const allowedOnSensitive = key === "Enter" || key === "Tab" || key === "Shift+Tab" || key === "Escape";
          if (!allowedOnSensitive) {
            throw new HandsError("sensitive_field", "No se permite interactuar con esa tecla en un campo sensible.");
          }
        }
        if (!accessibleName) accessibleName = await this.accessibleNameFor(state, tabId, ref, loc);
        let raced;
        if (action === "click") {
          await this.confirmViaExtension(gated, tabId, {
            actionLabel: `hacer clic en «${accessibleName || "un elemento"}»`,
            accessibleName,
            isFileInput,
            consequential: args.consequential === true,
          });
          try {
            raced = await this.runWithDialogRace(state, page, loc.click({ timeout: timeoutMs }));
          } catch (err) {
            throw this.mapDispatchedError(err, gated);
          }
        } else {
          // ARGUS-06 / Ada §3.5c: Enter on a page/form with sensitive inputs is consequential.
          const formHasSensitive = Boolean(latest?.hasSensitive) || targetIsSensitive;
          await this.confirmViaExtension(gated, tabId, {
            actionLabel: `pulsar ${key} en «${accessibleName || "un elemento"}»`,
            accessibleName,
            consequential: args.consequential === true || (Boolean(keyInfo?.isEnter) && formHasSensitive),
          });
          try {
            raced = await this.runWithDialogRace(state, page, loc.press(key, { timeout: timeoutMs }));
          } catch (err) {
            throw this.mapDispatchedError(err, gated);
          }
        }
        const dialogOpened = raced.dialog ? this.maybeDialogOpened(state, page) : null;
        return {
          ok: true,
          payload: {
            ok: true, action, ref, url: urlNow(),
            ...(action === "press" ? { key: String(args.key ?? "") } : {}),
            ...(dialogOpened ? { dialogOpened } : {}),
          },
        };
      }

      throw new HandsError("invalid_arguments", `Acción no soportada: ${String(action)}`);
    } catch (err) {
      throw this.mapPlaywrightError(err, gated.taskId);
    }
  }

  // ---------------------------------------------------------------- screenshot

  async screenshot(gated: GatedTask, args: Record<string, any>): Promise<ToolOutcome> {
    const state = await this.ensureState(gated);
    const task = this.currentTask(gated.taskId);
    const { page, tabId } = await this.pageForTab(state, task, typeof args.tab === "number" ? args.tab : undefined);
    if (state.pendingDialogs.has(page)) {
      throw new HandsError("blocked_by_dialog", "Hay un diálogo JS pendiente en esta pestaña; resuélvelo con mybrowser_act { action: \"dialog\" } antes de capturar.");
    }
    const tabInfo = task.tabs.find((tb) => tb.tabId === tabId);
    const urlBefore = page.url();
    const sensitive = await this.sensitiveCheckViaExtension(gated, tabId, urlBefore);
    if (sensitive) throw new HandsError("sensitive_domain", "Captura denegada en un dominio sensible.");
    const fullPage = args.fullPage === true;
    const timeout = this.opts.actionTimeoutMs ?? DEFAULT_ACTION_TIMEOUT_MS;
    const host = hostOf(urlBefore) || (tabInfo?.host ?? "");
    const verifyPostCapture = async () => {
      const urlAfter = page.url();
      if (urlAfter !== urlBefore) {
        const sensitiveAfter = await this.sensitiveCheckViaExtension(gated, tabId, urlAfter);
        if (sensitiveAfter) throw new HandsError("sensitive_domain", "Captura denegada: la pestaña navegó a un dominio sensible.");
      }
    };

    const tooBig = (buf: Buffer) => buf.length > MAX_SCREENSHOT_BYTES;
    const isPayloadTooLarge = (err: unknown) => /payload_too_large|WS frame cap/i.test(errMessage(err));
    try {
      let buf: Buffer | null = null;
      try {
        buf = await page.screenshot({ type: "png", fullPage, timeout });
      } catch (err) {
        if (!isPayloadTooLarge(err)) throw err;
      }
      if (buf && !tooBig(buf)) {
        await verifyPostCapture();
        return {
          ok: true,
          payload: { taskId: gated.taskId, host, format: "png", bytes: buf.length, fullPage },
          imageBase64: buf.toString("base64"),
          imageMimeType: "image/png",
        };
      }
      // fullPage PNG exceeded the 2 MB cap (or WS frame cap): re-encode as JPEG at decreasing quality.
      for (const quality of [80, 60, 40]) {
        buf = null;
        try {
          buf = await page.screenshot({ type: "jpeg", quality, fullPage, timeout });
        } catch (err) {
          if (!isPayloadTooLarge(err)) throw err;
        }
        if (buf && !tooBig(buf)) {
          await verifyPostCapture();
          return {
            ok: true,
            payload: {
              taskId: gated.taskId, host, format: "jpeg", quality, bytes: buf.length, fullPage, truncated: false,
              truncatedNotice: `La captura ${fullPage ? "fullPage " : ""}PNG superó 2 MB; devuelta como JPEG calidad ${quality}.`,
            },
            imageBase64: buf.toString("base64"),
            imageMimeType: "image/jpeg",
          };
        }
      }
      // Still too large: clip to the viewport as JPEG with a clear notice.
      for (const quality of [60, 40, 20]) {
        buf = await page.screenshot({ type: "jpeg", quality, fullPage: false, timeout });
        if (!tooBig(buf)) {
          await verifyPostCapture();
          return {
            ok: true,
            payload: {
              taskId: gated.taskId, host, format: "jpeg", quality, bytes: buf.length, fullPage: false, truncated: true,
              truncatedNotice: "La captura fullPage superó 2 MB incluso en JPEG; se devolvió solo el viewport como JPEG con aviso de truncado.",
            },
            imageBase64: buf.toString("base64"),
            imageMimeType: "image/jpeg",
          };
        }
      }
      throw new HandsError("cdp_error", "La captura supera el tope de 2 MB incluso en JPEG de baja calidad.");
    } catch (err) {
      throw this.mapPlaywrightError(err, gated.taskId);
    }
  }

  // ---------------------------------------------------------------- screen recording (CDP screencast)

  async record(gated: GatedTask, args: Record<string, any>): Promise<ToolOutcome> {
    if (!this.recorder) {
      throw new HandsError("recording_unavailable", "La grabación de pantalla no está configurada en este bridge.");
    }
    const action = String(args.action ?? "");
    const task = this.currentTask(gated.taskId);

    if (action === "status") {
      return { ok: true, payload: { taskId: gated.taskId, ...this.recorder.status(gated.taskId) } };
    }

    if (action === "stop") {
      if (this.wsServer.isConnected(gated.deviceId)) {
        await this.wsServer.request(
          gated.deviceId,
          "cmd",
          { cmd: { taskId: gated.taskId, epoch: gated.epoch, op: "recordStop", args: { reason: "bot_stop" } } },
          this.opts.cmdTimeoutMs ?? 5_000,
        ).catch(() => {});
      }
      const res = await this.recorder.stop(gated.taskId, "bot_stop");
      if (!res) {
        return { ok: true, payload: { ok: true, taskId: gated.taskId, recording: false, path: null, audio: false, message: "No había ninguna grabación activa." } };
      }
      return { ok: true, payload: { ok: true, ...res } };
    }

    // action === "start"
    const tabId = typeof args.tab === "number" ? args.tab : task.tabs[0]?.tabId;
    if (typeof tabId !== "number" || !task.tabs.some((tb) => tb.tabId === tabId)) {
      throw new HandsError("tab_not_in_task", "Esa pestaña no pertenece a esta tarea.");
    }
    const tabInfo = task.tabs.find((tb) => tb.tabId === tabId);
    const sensitive = await this.sensitiveCheckViaExtension(gated, tabId, tabInfo?.origin || "");
    if (sensitive) {
      throw new HandsError("sensitive_domain", "Grabación denegada en un dominio sensible.");
    }
    let started: { recordingId: string; fps: number; maxDurationSec: number; outPath: string };
    try {
      started = this.recorder.start({
        taskId: gated.taskId,
        deviceId: gated.deviceId,
        botSlug: gated.botSlug,
        tabId,
        fps: typeof args.fps === "number" ? args.fps : undefined,
        maxDurationSec: typeof args.maxDurationSec === "number" ? args.maxDurationSec : undefined,
        onAutoLimit: (tid, reason) => {
          const live = this.tasks.get(tid);
          if (live) {
            void this.wsServer.request(live.deviceId, "cmd", {
              cmd: { taskId: tid, epoch: live.epoch, op: "recordStop", args: { reason } },
            }, 3000).catch(() => {});
          }
        },
      });
    } catch (err) {
      const msg = errMessage(err);
      if (msg === "recording_active") throw new HandsError("recording_active", "Ya hay una grabación activa en esta tarea.");
      if (msg === "recording_unavailable") throw new HandsError("recording_unavailable", "No se encontró ffmpeg en el servidor para ensamblar el vídeo.");
      throw new HandsError("cdp_error", msg);
    }

    const extRes = await this.wsServer.request(
      gated.deviceId,
      "cmd",
      {
        cmd: {
          taskId: gated.taskId,
          epoch: gated.epoch,
          op: "recordStart",
          args: { tabId, fps: started.fps, maxDurationSec: started.maxDurationSec, recordingId: started.recordingId },
        },
      },
      this.opts.cmdTimeoutMs ?? 10_000,
    );
    if (!extRes.ok) {
      await this.recorder.stop(gated.taskId, "start_failed").catch(() => {});
      throw new HandsError(mapConfirmErrorCode(extRes.error.code), extRes.error.message);
    }
    return {
      ok: true,
      payload: {
        ok: true,
        recording: true,
        recordingId: started.recordingId,
        taskId: gated.taskId,
        tab: tabId,
        fps: started.fps,
        maxDurationSec: started.maxDurationSec,
        format: "webm",
        audio: false,
        notice: "Grabación de vídeo sin audio activa. Se detendrá al instante si el usuario pulsa Detener grabación, Tomar control o Detener tarea.",
      },
    };
  }
}
