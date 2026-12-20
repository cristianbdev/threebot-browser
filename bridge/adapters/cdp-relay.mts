// Task-scoped CDP relay for Option B1: playwright-core (connectOverCDP) talks to a
// per-task loopback WebSocket; every command is validated against the same strict
// policy as the extension and forwarded over the existing authenticated WSS to the
// extension SW, which owns the single chrome.debugger attachment for task tabs.
//
// Isolation: one loopback WS endpoint + single-use random token per active task. Two
// bots with two tasks never share a playwright Browser or see each other's tabs.
//
// Two mandatory mitigations (verified in BrowserMCP/mcp):
//  1. Runtime.enable is queued per session until Page.getFrameTree resolved there.
//  2. Input.* commands that stay unanswered for >500 ms on a quiet/background tab get a
//     requestAnimationFrame nudge (Runtime.evaluate, awaitPromise) in that session.
import http from "node:http";
import { randomBytes } from "node:crypto";
import { WebSocketServer, type WebSocket } from "ws";
import { MAX_WS_PAYLOAD_BYTES, VIRTUAL_TAB_SESSION_PREFIX } from "../../shared/browser-protocol.mts";
// @ts-ignore - dependency-free plain JS policy shared with the extension SW
import { classifyCdpCommand } from "../../extension/src/sw/cdp-policy.js";
import type { TaskManager } from "../core/tasks.mts";
import type { ExtensionWsServer } from "./ws-server.mts";

export const INPUT_FRAME_NUDGE_MS = 500;
export const FRAME_TREE_ENABLE_FALLBACK_MS = 3_000;
export const CDP_RELAY_COMMAND_TIMEOUT_MS = 30_000;

interface PendingExtCommand {
  session: CdpTaskSession;
  cdpId: string;
  pwId: number | null;
  method: string;
  clientSessionId: string | undefined;
  internal: boolean;
  nudgeTimer: NodeJS.Timeout | null;
  timeoutTimer: NodeJS.Timeout | null;
}

interface PendingRuntimeEnable {
  pwId: number;
  method: string;
  params: unknown;
  clientSessionId: string;
}

interface CdpTaskSession {
  taskId: string;
  deviceId: string;
  epoch: number;
  token: string;
  consumed: boolean;
  closed: boolean;
  socket: WebSocket | null;
  tabIds: Set<number>;
  childSessionIds: Set<string>;
  frameTreeReady: Set<string>;
  pendingRuntimeEnable: Map<string, PendingRuntimeEnable[]>;
  frameTreeFallbackTimers: Map<string, NodeJS.Timeout>;
  createdAt: number;
  lastActivityAt: number;
}

export interface CdpRelayOptions {
  wsServer: ExtensionWsServer;
  tasks: TaskManager;
  port?: number;
  inputNudgeMs?: number;
  frameTreeFallbackMs?: number;
  commandTimeoutMs?: number;
}

export interface CdpSessionHandle {
  taskId: string;
  wsUrl: string;
  token: string;
}

export class CdpRelay {
  private wsServer: ExtensionWsServer;
  private tasks: TaskManager;
  private opts: CdpRelayOptions;
  private httpServer: http.Server;
  private wss: WebSocketServer;
  private listening = false;
  private boundPort = 0;
  private sessionsByTask = new Map<string, CdpTaskSession>();
  private sessionsByToken = new Map<string, CdpTaskSession>();
  private extPending = new Map<string, PendingExtCommand>();
  private cdpSeq = 0;
  private onDialogClosed: ((taskId: string, tabId: number) => void) | null = null;
  private pendingIdentityProbes = new Map<string, (tabId: number) => void>();

  setDialogClosedListener(fn: ((taskId: string, tabId: number) => void) | null): void {
    this.onDialogClosed = fn;
  }

  /** ARGUS-08: correlate a Playwright Page to its exact tabId by watching an inert nonce echo on its sessionId. */
  waitForPageIdentity(nonce: string, timeoutMs = 3_000): Promise<number | null> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingIdentityProbes.delete(nonce);
        resolve(null);
      }, timeoutMs);
      timer.unref?.();
      this.pendingIdentityProbes.set(nonce, (tabId) => {
        clearTimeout(timer);
        this.pendingIdentityProbes.delete(nonce);
        resolve(tabId);
      });
    });
  }

  constructor(opts: CdpRelayOptions) {
    this.opts = opts;
    this.wsServer = opts.wsServer;
    this.tasks = opts.tasks;
    this.httpServer = http.createServer((_req, res) => {
      res.writeHead(404, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ error: "not found" }));
    });
    this.wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_PAYLOAD_BYTES });
    this.httpServer.on("upgrade", (req, socket, head) => {
      // ARGUS-12: refuse browser-originated upgrades (CSWSH) and non-loopback Host headers (DNS rebinding).
      const expectedHost = `127.0.0.1:${this.boundPort}`;
      if (req.headers.origin !== undefined || req.headers.host !== expectedHost) {
        socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const match = /^\/cdp\/([A-Za-z0-9_-]+)$/.exec(url.pathname);
      if (!match) {
        socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      const session = this.sessionsByToken.get(match[1]!);
      if (!session || session.consumed || session.closed) {
        // Single-use token: an already-consumed or unknown token never accepts a second client.
        socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      session.consumed = true;
      this.wss.handleUpgrade(req, socket, head, (ws) => this.attachPlaywrightSocket(session, ws));
    });

    this.wsServer.setCdpHandlers({
      onResult: (deviceId, msg) => this.handleCdpResult(deviceId, msg),
      onEvent: (deviceId, msg) => this.handleCdpEvent(deviceId, msg),
      onDetach: (deviceId, msg) => this.handleCdpDetach(deviceId, msg),
      onTaskEnded: (_deviceId, taskId) => { this.closeTask(taskId, { notifyExtension: false, reason: "task_ended" }); },
      onTaskIdle: (_deviceId, taskId) => { this.closeTask(taskId, { notifyExtension: false, reason: "idle" }); },
      onDeviceOffline: (deviceId) => { this.closeDeviceSessions(deviceId, "device_offline"); },
    });
  }

  async listen(): Promise<{ port: number }> {
    if (this.listening) return { port: this.boundPort };
    await new Promise<void>((resolve, reject) => {
      this.httpServer.once("error", reject);
      this.httpServer.listen(this.opts.port ?? 0, "127.0.0.1", () => {
        this.httpServer.off("error", reject);
        resolve();
      });
    });
    const addr = this.httpServer.address();
    this.boundPort = typeof addr === "object" && addr ? addr.port : (this.opts.port ?? 0);
    this.listening = true;
    return { port: this.boundPort };
  }

  async close(): Promise<void> {
    for (const taskId of [...this.sessionsByTask.keys()]) {
      this.closeTask(taskId, { notifyExtension: true, reason: "relay_shutdown" });
    }
    for (const pending of this.extPending.values()) this.clearPendingTimers(pending);
    this.extPending.clear();
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
    if (this.listening) {
      await new Promise<void>((resolve) => this.httpServer.close(() => resolve()));
      this.listening = false;
    }
  }

  /** Create a fresh isolated loopback CDP endpoint for a task. Returns a single-use ws URL. */
  async openSession(taskId: string, deviceId: string, epoch: number): Promise<CdpSessionHandle> {
    if (!this.listening) await this.listen();
    // A task has at most one live playwright-core connection.
    if (this.sessionsByTask.has(taskId)) {
      this.closeTask(taskId, { notifyExtension: true, reason: "replaced" });
    }
    const token = randomBytes(24).toString("base64url");
    const session: CdpTaskSession = {
      taskId, deviceId, epoch, token,
      consumed: false, closed: false, socket: null,
      tabIds: new Set(), childSessionIds: new Set(),
      frameTreeReady: new Set(), pendingRuntimeEnable: new Map(), frameTreeFallbackTimers: new Map(),
      createdAt: Date.now(), lastActivityAt: Date.now(),
    };
    this.sessionsByTask.set(taskId, session);
    this.sessionsByToken.set(token, session);
    return { taskId, wsUrl: `ws://127.0.0.1:${this.boundPort}/cdp/${token}`, token };
  }

  /** Close the task's relay connection and tell the extension to detach its debuggers. */
  closeTask(taskId: string, opts: { notifyExtension?: boolean; reason?: string } = {}): void {
    const session = this.sessionsByTask.get(taskId);
    if (!session) return;
    this.teardownSession(session, { notifyExtension: opts.notifyExtension === true, reason: opts.reason ?? "closed" });
  }

  closeDeviceSessions(deviceId: string, reason = "device_offline"): void {
    for (const session of [...this.sessionsByTask.values()]) {
      if (session.deviceId === deviceId) this.teardownSession(session, { notifyExtension: false, reason });
    }
  }

  hasSession(taskId: string): boolean {
    const session = this.sessionsByTask.get(taskId);
    return Boolean(session && !session.closed && session.socket && session.socket.readyState === session.socket.OPEN);
  }

  sessionCount(): number {
    return this.sessionsByTask.size;
  }

  private teardownSession(session: CdpTaskSession, opts: { notifyExtension: boolean; reason: string }): void {
    if (session.closed) return;
    session.closed = true;
    this.sessionsByTask.delete(session.taskId);
    this.sessionsByToken.delete(session.token);
    for (const [cdpId, pending] of [...this.extPending]) {
      if (pending.session !== session) continue;
      this.extPending.delete(cdpId);
      this.clearPendingTimers(pending);
      if (pending.pwId !== null && !pending.internal) {
        this.replyError(session, pending.pwId, -32000, `CDP relay closed: ${opts.reason}`, pending.clientSessionId);
      }
    }
    for (const timer of session.frameTreeFallbackTimers.values()) clearTimeout(timer);
    session.frameTreeFallbackTimers.clear();
    session.pendingRuntimeEnable.clear();
    if (opts.notifyExtension) {
      this.wsServer.sendCdp(session.deviceId, {
        type: "cdp.detach", taskId: session.taskId, epoch: session.epoch, reason: opts.reason,
      });
    }
    const ws = session.socket;
    session.socket = null;
    if (ws) {
      try { ws.close(1000, opts.reason.slice(0, 60)); } catch { /* ignore */ }
    }
  }

  // ---------------------------------------------------------------- playwright side

  private attachPlaywrightSocket(session: CdpTaskSession, ws: WebSocket): void {
    session.socket = ws;
    session.lastActivityAt = Date.now();
    ws.on("message", (raw) => this.handlePlaywrightMessage(session, ws, raw));
    ws.on("close", () => {
      if (session.closed) return;
      // Playwright closed the connection (browser.close / transport close): clean up and
      // detach the extension debuggers for this task.
      this.teardownSession(session, { notifyExtension: true, reason: "playwright_closed" });
    });
    ws.on("error", () => { /* close handles teardown */ });
  }

  private handlePlaywrightMessage(session: CdpTaskSession, ws: WebSocket, raw: unknown): void {
    if (session.closed || session.socket !== ws) return;
    let msg: any;
    try { msg = JSON.parse(String(raw)); } catch { return; }
    if (!msg || typeof msg !== "object" || typeof msg.method !== "string") return;
    const id = typeof msg.id === "number" || typeof msg.id === "string" ? msg.id : null;
    const method = msg.method as string;
    const params = msg.params && typeof msg.params === "object" ? msg.params : {};
    const clientSessionId = typeof msg.sessionId === "string" && msg.sessionId ? msg.sessionId : undefined;
    session.lastActivityAt = Date.now();

    if (this.pendingIdentityProbes.size > 0 && clientSessionId?.startsWith(VIRTUAL_TAB_SESSION_PREFIX)) {
      const rest = clientSessionId.slice(VIRTUAL_TAB_SESSION_PREFIX.length);
      if (/^\d+$/.test(rest)) {
        const serialized = JSON.stringify(params);
        for (const [nonce, resolve] of [...this.pendingIdentityProbes]) {
          if (serialized.includes(nonce)) resolve(Number(rest));
        }
      }
    }

    const task = this.tasks.get(session.taskId);
    if (!task || task.state === "ended") {
      this.replyError(session, id, -32000, "Task has ended.", clientSessionId);
      return;
    }

    // Bridge mirror validation (same pure policy module as the extension SW). The
    // extension re-validates with its own blockedDomains config and owns the authoritative
    // tab/session ownership table.
    const verdict = classifyCdpCommand({
      method,
      params,
      sessionId: clientSessionId,
      taskKind: task.kind === "own" ? "own" : "shared",
      lockedOrigin: task.lockedOrigin,
      blockedDomains: [],
      tabIds: [...session.tabIds],
      childSessionIds: [...session.childSessionIds],
    });
    if (verdict.action === "deny") {
      this.replyError(session, id, verdict.code === "url_blocked" || verdict.code === "origin_locked" ? -32000 : -32601, verdict.message, clientSessionId);
      return;
    }
    if (verdict.action === "noop") {
      this.replyResult(session, id, {}, clientSessionId);
      return;
    }

    // Mitigation 1: per session, hold Runtime.enable until Page.getFrameTree resolved.
    if (method === "Runtime.enable" && clientSessionId && !session.frameTreeReady.has(clientSessionId)) {
      if (id !== null) {
        const queue = session.pendingRuntimeEnable.get(clientSessionId) ?? [];
        queue.push({ pwId: id, method, params, clientSessionId });
        session.pendingRuntimeEnable.set(clientSessionId, queue);
        this.ensureFrameTreeFallback(session, clientSessionId);
      }
      return;
    }

    if (id === null) return; // notifications without id: nothing to forward/answer
    this.forwardToExtension(session, id, method, params, clientSessionId, false);
  }

  private ensureFrameTreeFallback(session: CdpTaskSession, clientSessionId: string): void {
    if (session.frameTreeFallbackTimers.has(clientSessionId)) return;
    const ms = this.opts.frameTreeFallbackMs ?? FRAME_TREE_ENABLE_FALLBACK_MS;
    const timer = setTimeout(() => {
      session.frameTreeFallbackTimers.delete(clientSessionId);
      if (!session.closed) this.markFrameTreeReadyAndFlush(session, clientSessionId);
    }, ms);
    timer.unref?.();
    session.frameTreeFallbackTimers.set(clientSessionId, timer);
  }

  private markFrameTreeReadyAndFlush(session: CdpTaskSession, clientSessionId: string): void {
    session.frameTreeReady.add(clientSessionId);
    const fallback = session.frameTreeFallbackTimers.get(clientSessionId);
    if (fallback) {
      clearTimeout(fallback);
      session.frameTreeFallbackTimers.delete(clientSessionId);
    }
    const queued = session.pendingRuntimeEnable.get(clientSessionId) ?? [];
    session.pendingRuntimeEnable.delete(clientSessionId);
    for (const cmd of queued) {
      if (session.closed) return;
      this.forwardToExtension(session, cmd.pwId, cmd.method, cmd.params, cmd.clientSessionId, false);
    }
  }

  private forwardToExtension(
    session: CdpTaskSession,
    pwId: number,
    method: string,
    params: unknown,
    clientSessionId: string | undefined,
    internal: boolean,
  ): void {
    const cdpId = `c${++this.cdpSeq}`;
    const pending: PendingExtCommand = {
      session, cdpId, pwId: internal ? null : pwId, method, clientSessionId, internal,
      nudgeTimer: null, timeoutTimer: null,
    };
    const timeoutMs = this.opts.commandTimeoutMs ?? CDP_RELAY_COMMAND_TIMEOUT_MS;
    pending.timeoutTimer = setTimeout(() => {
      if (this.extPending.get(cdpId) !== pending) return;
      this.extPending.delete(cdpId);
      this.clearPendingTimers(pending);
      if (!pending.internal && pending.pwId !== null) {
        this.replyError(session, pending.pwId, -32000, `CDP command timed out: ${method}`, pending.clientSessionId);
      }
    }, timeoutMs);
    pending.timeoutTimer.unref?.();
    this.extPending.set(cdpId, pending);
    if (process.env.TB_CDP_DEBUG) console.error(`[cdp-relay] set ${cdpId} size=${this.extPending.size} keys=${[...this.extPending.keys()].join(",")}`);

    // Mitigation 2: nudge quiet/background tabs when an Input.* command stalls.
    if (method.startsWith("Input.")) {
      const nudgeMs = this.opts.inputNudgeMs ?? INPUT_FRAME_NUDGE_MS;
      pending.nudgeTimer = setTimeout(() => {
        pending.nudgeTimer = null;
        if (session.closed || this.extPending.get(cdpId) !== pending) return;
        this.forwardToExtension(
          session,
          0,
          "Runtime.evaluate",
          { expression: "new Promise(r => requestAnimationFrame(() => r()))", awaitPromise: true, returnByValue: true },
          clientSessionId,
          true,
        );
      }, nudgeMs);
      pending.nudgeTimer.unref?.();
    }

    const sent = this.wsServer.sendCdp(session.deviceId, {
      type: "cdp.send",
      cdpId,
      taskId: session.taskId,
      epoch: session.epoch,
      method,
      params,
      ...(clientSessionId ? { sessionId: clientSessionId } : {}),
    });
    if (process.env.TB_CDP_DEBUG) console.error(`[cdp-relay] -> ext ${cdpId} ${method} session=${clientSessionId ?? "-"} sent=${sent}`);
    if (!sent) {
      this.extPending.delete(cdpId);
      this.clearPendingTimers(pending);
      if (!internal) this.replyError(session, pwId, -32000, "Extension is offline; CDP relay unavailable.", clientSessionId);
    }
  }

  private clearPendingTimers(pending: PendingExtCommand): void {
    if (pending.nudgeTimer) { clearTimeout(pending.nudgeTimer); pending.nudgeTimer = null; }
    if (pending.timeoutTimer) { clearTimeout(pending.timeoutTimer); pending.timeoutTimer = null; }
  }

  private sendToPlaywright(session: CdpTaskSession, payload: Record<string, unknown>): void {
    const ws = session.socket;
    if (!ws || session.closed || ws.readyState !== ws.OPEN) return;
    try { ws.send(JSON.stringify(payload)); } catch { /* close handles teardown */ }
  }

  private replyResult(session: CdpTaskSession, id: number | string | null, result: unknown, sessionId?: string): void {
    if (id === null) return;
    this.sendToPlaywright(session, { id, result: result ?? {}, ...(sessionId ? { sessionId } : {}) });
  }

  private replyError(session: CdpTaskSession, id: number | string | null, code: number, message: string, sessionId?: string): void {
    if (id === null) return;
    this.sendToPlaywright(session, { id, error: { code, message }, ...(sessionId ? { sessionId } : {}) });
  }

  // ---------------------------------------------------------------- extension side

  private handleCdpResult(deviceId: string, msg: Record<string, any>): void {
    const cdpId = typeof msg.cdpId === "string" ? msg.cdpId : "";
    const pending = this.extPending.get(cdpId);
    if (process.env.TB_CDP_DEBUG && !pending) console.error(`[cdp-relay] <- ext ${cdpId} UNMATCHED ok=${msg.ok} keys=${[...this.extPending.keys()].join(",")}`);
    if (!pending) return; // late result after teardown/timeout
    if (pending.session.deviceId !== deviceId) return;
    this.extPending.delete(cdpId);
    this.clearPendingTimers(pending);
    const session = pending.session;
    if (session.closed) return;

    if (process.env.TB_CDP_DEBUG) console.error(`[cdp-relay] <- ext ${cdpId} ${pending.method} ok=${msg.ok} err=${msg.ok ? "" : JSON.stringify(msg.error)}`);
    const ok = msg.ok === true;
    if (ok && pending.method === "Page.getFrameTree" && pending.clientSessionId) {
      this.markFrameTreeReadyAndFlush(session, pending.clientSessionId);
    } else if (!ok && pending.method === "Page.getFrameTree" && pending.clientSessionId) {
      this.markFrameTreeReadyAndFlush(session, pending.clientSessionId);
    }
    if (pending.internal || pending.pwId === null) return;

    if (ok) {
      this.replyResult(session, pending.pwId, msg.result ?? {}, pending.clientSessionId);
      return;
    }
    const err = msg.error && typeof msg.error === "object" ? msg.error : {};
    const code = typeof err.cdpCode === "number" ? err.cdpCode : -32000;
    const message = typeof err.message === "string" && err.message ? err.message : "CDP command failed";
    this.replyError(session, pending.pwId, code, message, pending.clientSessionId);
    if (err.code === "aborted_by_human" || err.code === "task_ended" || err.code === "no_task" || err.code === "human_in_control") {
      // The task was stopped/taken over: drop the playwright connection immediately.
      this.closeTask(session.taskId, { notifyExtension: false, reason: String(err.code) });
    }
  }

  private handleCdpEvent(deviceId: string, msg: Record<string, any>): void {
    const taskId = typeof msg.taskId === "string" ? msg.taskId : "";
    const session = this.sessionsByTask.get(taskId);
    if (!session || session.closed || session.deviceId !== deviceId) return;
    const method = typeof msg.method === "string" ? msg.method : "";
    const params = msg.params && typeof msg.params === "object" ? msg.params : {};
    const outerSessionId = typeof msg.sessionId === "string" && msg.sessionId ? msg.sessionId : undefined;
    session.lastActivityAt = Date.now();

    if (method === "Target.attachedToTarget") {
      const inner = typeof params.sessionId === "string" ? params.sessionId : "";
      if (inner && !outerSessionId && inner.startsWith(VIRTUAL_TAB_SESSION_PREFIX)) {
        const rest = inner.slice(VIRTUAL_TAB_SESSION_PREFIX.length);
        if (/^\d+$/.test(rest)) session.tabIds.add(Number(rest));
      } else if (inner) {
        session.childSessionIds.add(inner);
      }
    } else if (method === "Target.detachedFromTarget") {
      const inner = typeof params.sessionId === "string" ? params.sessionId : "";
      if (inner) {
        session.childSessionIds.delete(inner);
        if (inner.startsWith(VIRTUAL_TAB_SESSION_PREFIX)) {
          const rest = inner.slice(VIRTUAL_TAB_SESSION_PREFIX.length);
          if (/^\d+$/.test(rest)) session.tabIds.delete(Number(rest));
        }
      }
      if (typeof params.targetId === "string" && /^\d+$/.test(params.targetId)) {
        session.tabIds.delete(Number(params.targetId));
      }
    } else if (method === "Page.javascriptDialogClosed" && outerSessionId?.startsWith(VIRTUAL_TAB_SESSION_PREFIX)) {
      const rest = outerSessionId.slice(VIRTUAL_TAB_SESSION_PREFIX.length);
      if (/^\d+$/.test(rest)) this.onDialogClosed?.(taskId, Number(rest));
    }
    this.sendToPlaywright(session, {
      method,
      params,
      ...(outerSessionId ? { sessionId: outerSessionId } : {}),
    });
  }

  private handleCdpDetach(deviceId: string, msg: Record<string, any>): void {
    const taskId = typeof msg.taskId === "string" ? msg.taskId : "";
    const session = this.sessionsByTask.get(taskId);
    if (!session || session.deviceId !== deviceId) return;
    this.teardownSession(session, { notifyExtension: false, reason: typeof msg.reason === "string" ? msg.reason : "cdp_detach" });
  }
}
