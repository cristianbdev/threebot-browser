// playwright-core hands for Option B1. Exposes ONLY structured, ref-based browser
// actions over a task-scoped CDP relay; no MCP tool ever accepts arbitrary JavaScript.
// Playwright's own engine (ariaSnapshot mode:'ai', getByRef, actionability, isolated
// world) runs through the extension's audited chrome.debugger relay.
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
  snapshots: Map<number, SnapshotRecord>;
  snapshotCounter: number;
  pendingDialog: PendingDialogInfo | null;
  dialogWaiters: Array<(dialog: PendingDialogInfo) => void>;
  closing: boolean;
}

export interface PwExecutorOptions {
  tasks: TaskManager;
  wsServer: ExtensionWsServer;
  relay: CdpRelay;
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

function mapConfirmErrorCode(code: string): BridgeErrorCode {
  if (code === "shared_tab_origin_locked") return "origin_locked";
  return code as BridgeErrorCode;
}

export class PwExecutor implements BrowserHands {
  private tasks: TaskManager;
  private wsServer: ExtensionWsServer;
  private relay: CdpRelay;
  private opts: PwExecutorOptions;
  private states = new Map<string, TaskState>();

  constructor(opts: PwExecutorOptions) {
    this.opts = opts;
    this.tasks = opts.tasks;
    this.wsServer = opts.wsServer;
    this.relay = opts.relay;
  }

  async dispose(): Promise<void> {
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
      snapshots: new Map(),
      snapshotCounter: 0,
      pendingDialog: null,
      dialogWaiters: [],
      closing: false,
    };
    this.states.set(gated.taskId, state);
    browser.on("disconnected", () => {
      if (this.states.get(gated.taskId) === state) this.states.delete(gated.taskId);
    });
    for (const page of context.pages()) this.attachDialogListener(state, page);
    context.on("page", (page) => this.attachDialogListener(state, page));
    return state;
  }

  private attachDialogListener(state: TaskState, page: Page): void {
    page.on("dialog", (dialog) => {
      if (state.closing) return;
      const info: PendingDialogInfo = {
        dialog,
        type: dialog.type(),
        message: dialog.message(),
        defaultValue: dialog.defaultValue(),
        openedAt: Date.now(),
      };
      state.pendingDialog = info;
      const waiters = state.dialogWaiters.splice(0);
      for (const resolve of waiters) resolve(info);
    });
  }

  async closeTask(taskId: string, _reason = "closed"): Promise<void> {
    const state = this.states.get(taskId);
    if (!state) {
      this.relay.closeTask(taskId, { notifyExtension: true, reason: "closed" });
      return;
    }
    state.closing = true;
    state.pendingDialog = null;
    this.states.delete(taskId);
    await state.browser.close().catch(() => {});
    this.relay.closeTask(taskId, { notifyExtension: true, reason: "closed" });
  }

  closeTab(taskId: string, tabId: number): void {
    const state = this.states.get(taskId);
    if (state) state.snapshots.delete(tabId);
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
    const idx = task.tabs.findIndex((tb) => tb.tabId === targetTabId);
    if (idx < 0) throw new HandsError("tab_not_in_task", "Esa pestaña no pertenece a esta tarea.");
    // Target.attachedToTarget events are emitted in task.tabs order (new tabs append to
    // both lists), so Playwright's default-context pages line up with task.tabs.
    const deadline = Date.now() + 1500;
    let pages = state.context.pages().filter((p) => !p.isClosed());
    while (pages.length <= idx && Date.now() < deadline) {
      await sleep(25);
      pages = state.context.pages().filter((p) => !p.isClosed());
    }
    const page = pages[idx];
    if (!page) throw new HandsError("cdp_error", "playwright-core aún no ve la pestaña de la tarea en el relay.");
    return { page, tabId: targetTabId };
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

  private async sensitiveCheckViaExtension(gated: GatedTask, url: string): Promise<boolean> {
    const result = await this.wsServer.request(
      gated.deviceId,
      "cmd",
      { cmd: { taskId: gated.taskId, epoch: gated.epoch, op: "sensitiveCheck", args: { url } } },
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

  private async maybeDialogOpened(state: TaskState): Promise<{ type: string; message: string; defaultValue: string } | null> {
    const pending = state.pendingDialog;
    if (!pending) return null;
    return { type: pending.type, message: pending.message, defaultValue: pending.defaultValue };
  }

  /**
   * Run a Playwright action while racing against a dialog opening. A JS dialog blocks the
   * renderer and would otherwise hang the action until timeout; return dialogOpened
   * instead and let mybrowser_act { action: "dialog" } resolve it.
   */
  private async runWithDialogRace(state: TaskState, action: Promise<unknown>): Promise<{ dialog: PendingDialogInfo | null; value: unknown }> {
    if (state.pendingDialog) {
      throw new HandsError("blocked_by_dialog", "Hay un diálogo JS pendiente; resuélvelo con mybrowser_act { action: \"dialog\", accept, promptText? }.");
    }
    let resolveDialog!: (dialog: PendingDialogInfo) => void;
    const dialogPromise = new Promise<PendingDialogInfo>((resolve) => { resolveDialog = resolve; });
    state.dialogWaiters.push(resolveDialog);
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
      if (state.pendingDialog) return { dialog: state.pendingDialog, value: undefined };
      throw err;
    } finally {
      const idx = state.dialogWaiters.indexOf(resolveDialog);
      if (idx >= 0) state.dialogWaiters.splice(idx, 1);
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

  async snapshot(gated: GatedTask, args: Record<string, any>): Promise<ToolOutcome> {
    const state = await this.ensureState(gated);
    const task = this.currentTask(gated.taskId);
    const { page, tabId } = await this.pageForTab(state, task, typeof args.tab === "number" ? args.tab : undefined);
    const url = stripUrlForSummary(page.url());
    const last = state.snapshots.get(tabId);

    if (state.pendingDialog) {
      // Renderer is blocked while a JS dialog is open: never call ariaSnapshot here, it
      // would hang. Report the pending dialog and reuse the last known tree.
      state.snapshotCounter += 1;
      const snapshotId = `snap_${Date.now().toString(36)}_${state.snapshotCounter}`;
      const payload: Record<string, unknown> = {
        taskId: gated.taskId,
        snapshotId,
        url,
        title: last?.title ?? "",
        untrusted: true,
        ariaTree: last?.ariaTree ?? "",
        pendingDialog: { type: state.pendingDialog.type, message: state.pendingDialog.message, defaultValue: state.pendingDialog.defaultValue },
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
    const { text, truncated } = truncateUtf8(fullTree, MAX_SNAPSHOT_BYTES);
    state.snapshotCounter += 1;
    const snapshotId = `snap_${Date.now().toString(36)}_${state.snapshotCounter}`;
    let title = last?.title ?? "";
    try { title = sanitizeUntrustedTitle(await page.title()); } catch { /* keep last */ }
    const record: SnapshotRecord = {
      snapshotId, url, title, ariaTree: text, refs: parseAriaRefs(text), at: Date.now(), truncated,
    };
    state.snapshots.set(tabId, record);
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

  // ---------------------------------------------------------------- act

  async act(gated: GatedTask, args: Record<string, any>): Promise<ToolOutcome> {
    const action = args.action as string;
    const state = await this.ensureState(gated);
    const task = this.currentTask(gated.taskId);
    const { page, tabId } = await this.pageForTab(state, task, typeof args.tab === "number" ? args.tab : undefined);
    const timeoutMs = clampTimeout(args.timeoutMs, this.opts.actionTimeoutMs ?? DEFAULT_ACTION_TIMEOUT_MS);
    const urlNow = () => stripUrlForSummary(page.url());

    try {
      if (action === "dialog") {
        const pending = state.pendingDialog;
        if (!pending) throw new HandsError("invalid_arguments", "No hay ningún diálogo JS pendiente en esta pestaña.");
        const accept = args.accept === true;
        const promptText = typeof args.promptText === "string" ? args.promptText : undefined;
        try {
          if (accept) await pending.dialog.accept(promptText);
          else await pending.dialog.dismiss();
        } catch (err) {
          throw this.mapPlaywrightError(err, gated.taskId);
        }
        state.pendingDialog = null;
        return {
          ok: true,
          payload: {
            ok: true, action: "dialog", accepted: accept,
            dialog: { type: pending.type, message: pending.message, defaultValue: pending.defaultValue },
            url: urlNow(),
          },
        };
      }

      if (state.pendingDialog) {
        throw new HandsError("blocked_by_dialog", "Hay un diálogo JS pendiente; resuélvelo con mybrowser_act { action: \"dialog\", accept, promptText? }.");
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
          throw this.mapPlaywrightError(err, gated.taskId);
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
          raced = await this.runWithDialogRace(state, doType());
        } catch (err) {
          throw this.mapPlaywrightError(err, gated.taskId);
        }
        const dialogOpened = raced.dialog ? await this.maybeDialogOpened(state) : null;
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
          raced = await this.runWithDialogRace(state, loc.selectOption(values, { timeout: timeoutMs }));
        } catch (err) {
          throw this.mapPlaywrightError(err, gated.taskId);
        }
        const dialogOpened = raced.dialog ? await this.maybeDialogOpened(state) : null;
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
        let accessibleName = latest?.refs.get(ref)?.name ?? "";
        try {
          if (action === "click") {
            const attrs = await this.describeElementForPolicy(loc, timeoutMs);
            isFileInput = String(attrs.type ?? "").toLowerCase() === "file";
          }
        } catch (err) {
          throw this.mapPlaywrightError(err, gated.taskId);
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
            raced = await this.runWithDialogRace(state, loc.click({ timeout: timeoutMs }));
          } catch (err) {
            throw this.mapPlaywrightError(err, gated.taskId);
          }
        } else {
          const key = String(args.key ?? "");
          // Enter can submit a form; the extension confirmation policy stays authoritative.
          await this.confirmViaExtension(gated, tabId, {
            actionLabel: `pulsar ${key} en «${accessibleName || "un elemento"}»`,
            accessibleName,
            consequential: args.consequential === true,
          });
          try {
            raced = await this.runWithDialogRace(state, loc.press(key, { timeout: timeoutMs }));
          } catch (err) {
            throw this.mapPlaywrightError(err, gated.taskId);
          }
        }
        const dialogOpened = raced.dialog ? await this.maybeDialogOpened(state) : null;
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
    if (state.pendingDialog) {
      throw new HandsError("blocked_by_dialog", "Hay un diálogo JS pendiente; resuélvelo con mybrowser_act { action: \"dialog\" } antes de capturar.");
    }
    const tabInfo = task.tabs.find((tb) => tb.tabId === tabId);
    const sensitive = await this.sensitiveCheckViaExtension(gated, tabInfo?.origin || page.url());
    if (sensitive) throw new HandsError("sensitive_domain", "Captura denegada en un dominio sensible.");
    const fullPage = args.fullPage === true;
    const timeout = this.opts.actionTimeoutMs ?? DEFAULT_ACTION_TIMEOUT_MS;
    const host = hostOf(page.url()) || (tabInfo?.host ?? "");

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
}
