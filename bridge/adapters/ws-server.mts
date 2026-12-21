import http from "node:http";
import { randomUUID } from "node:crypto";
import { WebSocketServer, type WebSocket } from "ws";
import {
  BRIDGE_FEATURES,
  CLOSE_CODES,
  HELLO_TIMEOUT_MS,
  MAX_WS_PAYLOAD_BYTES,
  PROTOCOL_VERSION,
  SERVER_PING_INTERVAL_MS,
  SERVER_PONG_TIMEOUT_MS,
  bridgeError,
  isBlockedUrl,
  isExtensionOrigin,
  isPlainObject,
  isValidEnvelope,
  type BridgeError,
  type BridgeErrorCode,
  type TaskState,
  type TaskSummary,
} from "../../shared/browser-protocol.mts";
import { isBotSlug, normalizeBotSlugInput } from "../../shared/bot-slug.mts";
import { deviceScopesOf, type DeviceManager } from "../core/devices.mts";
import type { TaskManager } from "../core/tasks.mts";
import type { JsonFileStore } from "./store-json.mts";
import type { BotRegistry } from "./admin-socket.mts";

export interface ConnectedDevice {
  deviceId: string;
  origin: string;
  ws: WebSocket;
  connectedAt: number;
  lastPongAt: number;
  extVersion: string;
}

export interface WsServerOptions {
  host?: string;
  port: number;
  threebotUrl: string;
  devices: DeviceManager;
  tasks: TaskManager;
  store?: JsonFileStore;
  /** Shared with the MCP listener (main.mts): last authenticated MCP call per bot slug. */
  mcpSeenAt?: Map<string, number>;
  helloTimeoutMs?: number;
  pingIntervalMs?: number;
  pongTimeoutMs?: number;
  allowTestOrigin?: boolean;
  /** v0.8.0: bot registry for the authenticated bot.mcpConfig request (ADA-07). */
  bots?: BotRegistry;
  /** v0.8.0: loopback MCP URL advertised in bot.mcpConfig (may be resolved lazily). */
  mcpUrl?: string | (() => string);
  /** v0.8.0: clock hook for deterministic rate-limit tests. */
  now?: () => number;
}

export type ExtensionResult =
  | { ok: true; data: any }
  | { ok: false; error: BridgeError };

interface PendingRequest {
  resolve: (result: ExtensionResult) => void;
  timer: NodeJS.Timeout;
}

const LOOPBACK_RE = /^(127\.0\.0\.1|::1|::ffff:127\.0\.0\.1|\[::1\])$/;

function filterEnabledSlugs(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const slug of raw) {
    if (typeof slug !== "string" || !isBotSlug(slug) || seen.has(slug)) continue;
    seen.add(slug);
    out.push(slug);
  }
  return out;
}

function normalizeBlockedSlugs(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const rawSlug of raw) {
    if (typeof rawSlug !== "string") continue;
    const slug = normalizeBotSlugInput(rawSlug);
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    out.push(slug);
  }
  return out;
}

/** Hooks for the B1 CDP relay + playwright-core executor (registered after construction). */
export interface CdpBridgeHandlers {
  onResult?: (deviceId: string, msg: Record<string, any>) => void;
  onEvent?: (deviceId: string, msg: Record<string, any>) => void;
  onDetach?: (deviceId: string, msg: Record<string, any>) => void;
  onTaskEnded?: (deviceId: string, taskId: string, reason: string) => void;
  onTaskIdle?: (deviceId: string, taskId: string) => void;
  onDeviceOffline?: (deviceId: string) => void;
}

export interface RecordBridgeHandlers {
  onFrame?: (deviceId: string, msg: Record<string, any>) => void;
  onStopped?: (deviceId: string, msg: Record<string, any>) => void;
  onTaskState?: (deviceId: string, taskId: string, state: TaskState, reason?: string) => void;
  onDeviceOffline?: (deviceId: string) => void;
}

interface DeviceBotPolicy {
  allowAll: boolean;
  enabled: Set<string>;
  blocked: Set<string>;
}

export class ExtensionWsServer {
  private server: http.Server;
  private wss: WebSocketServer;
  private connected = new Map<string, ConnectedDevice>();
  private deviceBots = new Map<string, DeviceBotPolicy>();
  private pending = new Map<string, PendingRequest>();
  private opts: WsServerOptions;
  private pingTimer: NodeJS.Timeout | null = null;
  private sweepTimer: NodeJS.Timeout | null = null;
  private cdpHandlers: CdpBridgeHandlers = {};
  private recordHandlers: RecordBridgeHandlers = {};
  private botMcpRate = new Map<string, number[]>();

  setCdpHandlers(handlers: CdpBridgeHandlers): void {
    this.cdpHandlers = { ...this.cdpHandlers, ...handlers };
  }

  setRecordHandlers(handlers: RecordBridgeHandlers): void {
    this.recordHandlers = { ...this.recordHandlers, ...handlers };
  }

  constructor(opts: WsServerOptions) {
    this.opts = opts;
    this.server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/health") {
        // ADA-10: loopback Host allowlist (same rule as mcp-http.mts) prevents DNS rebinding.
        const port = this.boundPort();
        const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]);
        const host = req.headers.host ?? "";
        const remote = req.socket.remoteAddress ?? "";
        if (!LOOPBACK_RE.test(remote) || !allowedHosts.has(host)) {
          this.opts.store?.appendAudit({ event: "ws.health_rejected", outcome: "denied" });
          res.writeHead(403, { "content-type": "application/json", "cache-control": "no-store" });
          res.end(JSON.stringify({ error: "forbidden" }));
          return;
        }
        const activeDevices = this.opts.devices.listDevices().filter((d) => !d.revokedAt).length;
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify({
          ok: true,
          protocol: PROTOCOL_VERSION,
          connectedDevices: this.connected.size,
          threebotUrl: this.opts.threebotUrl,
          setupPending: activeDevices === 0 && this.connected.size === 0,
        }));
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
    });

    this.wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_PAYLOAD_BYTES });

    this.server.on("upgrade", (req, socket, head) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname !== "/ws") {
        socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      if (url.searchParams.has("token") || url.searchParams.has("code")) {
        socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      const origin = req.headers.origin;
      const originOk = isExtensionOrigin(origin) || (this.opts.allowTestOrigin && origin === "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
      if (!originOk || !origin) {
        this.opts.store?.appendAudit({ event: "ws.origin_rejected", outcome: "denied" });
        socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.handleConnection(ws, origin);
      });
    });
  }

  async listen(): Promise<{ port: number }> {
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.opts.port, this.opts.host ?? "127.0.0.1", () => {
        this.server.off("error", reject);
        resolve();
      });
    });

    const pingMs = this.opts.pingIntervalMs ?? SERVER_PING_INTERVAL_MS;
    const pongMs = this.opts.pongTimeoutMs ?? SERVER_PONG_TIMEOUT_MS;

    this.pingTimer = setInterval(() => {
      const now = Date.now();
      for (const [deviceId, conn] of this.connected.entries()) {
        if (now - conn.lastPongAt > pongMs) {
          conn.ws.terminate();
          // ARGUS-09a: same common cleanup as a normal close (subs, bots, offline pause).
          this.cleanupConnection(deviceId);
          continue;
        }
        if (conn.ws.readyState === conn.ws.OPEN) {
          this.sendJson(conn.ws, { v: PROTOCOL_VERSION, type: "ping", t: now });
        }
      }
    }, pingMs);
    this.pingTimer.unref();

    this.sweepTimer = setInterval(() => {
      for (const rec of this.opts.tasks.sweepIdle()) {
        this.cdpHandlers.onTaskIdle?.(rec.deviceId, rec.taskId);
        const conn = this.connected.get(rec.deviceId);
        if (conn?.ws.readyState === conn.ws.OPEN) {
          this.sendJson(conn.ws, { v: PROTOCOL_VERSION, type: "task.update", task: this.opts.tasks.toSummary(rec) });
        }
      }
    }, 10_000);
    this.sweepTimer.unref();

    const addr = this.server.address();
    return { port: typeof addr === "object" && addr ? addr.port : this.opts.port };
  }

  private boundPort(): number {
    const addr = this.server.address();
    return typeof addr === "object" && addr ? addr.port : this.opts.port;
  }

  /** Bound TCP port, or null before listen(). Used by the admin socket for setup codes. */
  getPort(): number | null {
    const addr = this.server.address();
    return typeof addr === "object" && addr ? addr.port : null;
  }

  async close(): Promise<void> {
    if (this.mcpPushTimer) clearTimeout(this.mcpPushTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    for (const pending of this.pending.values()) clearTimeout(pending.timer);
    this.pending.clear();
    for (const conn of this.connected.values()) conn.ws.close(1001, "server_shutdown");
    this.connected.clear();
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  isAnyDeviceOnline(): boolean {
    return this.connected.size > 0;
  }

  listConnectedDeviceIds(): string[] {
    return [...this.connected.keys()];
  }

  enabledBotsForDevice(deviceId: string): string[] {
    const p = this.deviceBots.get(deviceId);
    if (!p) return [];
    return [...p.enabled];
  }

  blockedBotsForDevice(deviceId: string): string[] {
    const p = this.deviceBots.get(deviceId);
    if (!p) return [];
    return [...p.blocked];
  }

  isBotAllowedOnDevice(deviceId: string, botSlug: string): boolean {
    if (!this.hasBrowserScope(deviceId)) return false;
    const p = this.deviceBots.get(deviceId);
    if (!p) return false;
    if (p.blocked.has(botSlug)) return false;
    if (p.allowAll) return true;
    return p.enabled.has(botSlug);
  }

  isConnected(deviceId: string): boolean {
    return this.connected.has(deviceId);
  }

  /** ARGUS-01: browser control requires the browser scope, checked fresh from the registry. */
  private hasBrowserScope(deviceId: string): boolean {
    const device = this.opts.devices.getDevice(deviceId);
    return Boolean(device && deviceScopesOf(device).includes("browser"));
  }

  isBotEnabledHere(botSlug: string): boolean {
    for (const deviceId of this.connected.keys()) {
      if (this.isBotAllowedOnDevice(deviceId, botSlug)) return true;
    }
    return false;
  }

  findDeviceForBot(botSlug: string): string | null {
    for (const deviceId of this.connected.keys()) {
      if (this.isBotAllowedOnDevice(deviceId, botSlug)) return deviceId;
    }
    return null;
  }

  private lastMcpPushAt = 0;
  private mcpPushTimer: NodeJS.Timeout | null = null;

  /** ARGUS-15: each device only learns the mcpSeenAt of bots allowed on it. */
  mcpSeenSnapshot(forDeviceId?: string): Record<string, number> {
    const all = this.opts.mcpSeenAt ?? new Map<string, number>();
    if (!forDeviceId) return Object.fromEntries(all);
    return Object.fromEntries([...all].filter(([slug]) => this.isBotAllowedOnDevice(forDeviceId, slug)));
  }

  /** Push the mcpSeenAt signal (diagnosis row 3), throttled: at most one broadcast
   * per 3 s with trailing-edge coalescing, not one per MCP call (ARGUS-15). */
  pushMcpSeen(): void {
    const now = Date.now();
    const wait = 3_000 - (now - this.lastMcpPushAt);
    if (wait <= 0) {
      this.flushMcpSeen();
      return;
    }
    if (!this.mcpPushTimer) {
      this.mcpPushTimer = setTimeout(() => {
        this.mcpPushTimer = null;
        this.flushMcpSeen();
      }, wait);
      this.mcpPushTimer.unref?.();
    }
  }

  private flushMcpSeen(): void {
    this.lastMcpPushAt = Date.now();
    for (const deviceId of this.connected.keys()) {
      this.sendToDevice(deviceId, {
        type: "device.bots",
        enabled: this.enabledBotsForDevice(deviceId),
        mcpSeenAt: this.mcpSeenSnapshot(deviceId),
      });
    }
  }

  /** ARGUS-01/12/21: side effects of an admin scope revocation on live state. */
  onScopeRevoked(deviceId: string, scope: "browser"): void {
    const affected = this.opts.tasks.listForDevice(deviceId);
    for (const summary of affected) {
      this.sendToDevice(deviceId, {
        type: "task.end",
        taskId: summary.taskId,
        reason: "device_revoked",
      });
    }
    this.opts.tasks.revokeAllForDevice(deviceId);
    for (const summary of affected) this.cdpHandlers.onTaskEnded?.(deviceId, summary.taskId, "device_revoked");
    this.deviceBots.delete(deviceId);
  }

  /** ARGUS-12/21: end a bot's tasks everywhere and tell each owning extension. */
  notifyBotTasksEnded(botSlug: string, reason: "bot_disabled" = "bot_disabled"): void {
    const records = this.opts.tasks.recordsForBot(botSlug);
    this.opts.tasks.endAllForBot(botSlug, reason);
    for (const rec of records) {
      this.sendToDevice(rec.deviceId, {
        type: "task.end",
        taskId: rec.taskId,
        reason,
      });
      this.cdpHandlers.onTaskEnded?.(rec.deviceId, rec.taskId, reason);
    }
  }

  /**
   * B1: send a task-scoped CDP relay message (cdp.send / cdp.detach) to an extension.
   * Requires the browser scope and a live connection; returns false if not delivered.
   */
  sendCdp(deviceId: string, payload: Record<string, unknown>): boolean {
    if (!this.hasBrowserScope(deviceId)) return false;
    const conn = this.connected.get(deviceId);
    if (!conn || conn.ws.readyState !== conn.ws.OPEN) return false;
    this.sendJson(conn.ws, { v: PROTOCOL_VERSION, ...payload });
    return true;
  }

  /** Correlated bridge -> extension request (task.create / task.createShared / cmd). */
  async request(deviceId: string, type: string, payload: Record<string, unknown>, timeoutMs = 30_000): Promise<ExtensionResult> {
    if ((type === "task.create" || type === "task.createShared" || type === "cmd") && !this.hasBrowserScope(deviceId)) {
      return { ok: false, error: bridgeError("scope_missing", "This device does not have the browser scope.") };
    }
    const conn = this.connected.get(deviceId);
    if (!conn || conn.ws.readyState !== conn.ws.OPEN) {
      return { ok: false, error: bridgeError("device_offline", "Extension device is offline.") };
    }
    const id = randomUUID();
    return new Promise<ExtensionResult>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve({ ok: false, error: bridgeError("timeout", `Extension did not answer ${type} within ${timeoutMs} ms.`) });
      }, timeoutMs);
      timer.unref();
      this.pending.set(id, { resolve, timer });
      this.sendJson(conn.ws, { v: PROTOCOL_VERSION, type, id, ...payload });
    });
  }

  sendToDevice(deviceId: string, payload: Record<string, unknown>): boolean {
    const conn = this.connected.get(deviceId);
    if (!conn || conn.ws.readyState !== conn.ws.OPEN) return false;
    this.sendJson(conn.ws, { v: PROTOCOL_VERSION, ...payload });
    return true;
  }

  disconnectDevice(deviceId: string): void {
    const conn = this.connected.get(deviceId);
    if (conn) {
      conn.ws.close(CLOSE_CODES.FORBIDDEN_ORIGIN_OR_REVOKED, "device_revoked");
      this.connected.delete(deviceId);
      this.deviceBots.delete(deviceId);
    }
    this.opts.tasks.revokeAllForDevice(deviceId);
  }

  private sendJson(ws: WebSocket, payload: Record<string, unknown>): void {
    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }

  /** Common teardown for every disconnect path (terminate, close, replaced socket). */
  private cleanupConnection(deviceId: string): void {
    this.connected.delete(deviceId);
    this.deviceBots.delete(deviceId);
    this.opts.tasks.markDeviceOffline(deviceId);
    this.cdpHandlers.onDeviceOffline?.(deviceId);
    this.recordHandlers.onDeviceOffline?.(deviceId);
  }

  private applyDeviceBots(deviceId: string, enabled: string[], opts: { allowAll?: boolean; blocked?: string[] } = {}): void {
    // ARGUS-01: a device without the browser scope cannot register allowed bots at all.
    const scoped = this.hasBrowserScope(deviceId);
    const prev = this.deviceBots.get(deviceId);
    const next: DeviceBotPolicy = scoped
      ? {
          allowAll: opts.allowAll === true,
          enabled: new Set(enabled),
          blocked: new Set(opts.blocked ?? []),
        }
      : { allowAll: false, enabled: new Set(), blocked: new Set() };
    if (!scoped && (enabled.length > 0 || opts.allowAll === true)) {
      this.opts.store?.appendAudit({ event: "device.bots", deviceId, outcome: "denied", detail: "scope_missing:browser" });
    }
    this.deviceBots.set(deviceId, next);
    // End tasks of any bot that transitioned from allowed to disallowed on this device.
    const activeForDevice = this.opts.tasks.listForDevice(deviceId);
    const seenSlugs = new Set<string>([
      ...(prev ? prev.enabled : []),
      ...activeForDevice.map((t) => t.botSlug),
      ...next.blocked,
    ]);
    for (const slug of seenSlugs) {
      const wasAllowed = prev ? (!prev.blocked.has(slug) && (prev.allowAll || prev.enabled.has(slug))) : false;
      const nowAllowed = !next.blocked.has(slug) && (next.allowAll || next.enabled.has(slug));
      if (wasAllowed && !nowAllowed) {
        const records = this.opts.tasks.recordsForBot(slug).filter((r) => r.deviceId === deviceId);
        // ARGUS-37: only end this bot's tasks on the device that blocked it, keeping other devices intact.
        this.opts.tasks.endAllForBot(slug, "bot_disabled", deviceId);
        for (const rec of records) this.cdpHandlers.onTaskEnded?.(rec.deviceId, rec.taskId, "bot_disabled");
      }
    }
    const detail = next.allowAll
      ? `allowAll:blocked=[${[...next.blocked].join(",")}]`
      : [...next.enabled].join(",");
    this.opts.store?.appendAudit({ event: "device.bots", deviceId, outcome: "ok", detail });
  }

  private handleConnection(ws: WebSocket, origin: string): void {
    let authedDeviceId: string | null = null;
    const helloTimer = setTimeout(() => {
      if (!authedDeviceId) {
        this.opts.store?.appendAudit({ event: "ws.hello_timeout", outcome: "denied" });
        ws.close(CLOSE_CODES.AUTH_FAILED, "hello_timeout");
      }
    }, this.opts.helloTimeoutMs ?? HELLO_TIMEOUT_MS);
    helloTimer.unref();

    ws.on("error", (err) => {
      this.opts.store?.appendAudit({
        event: "ws.error",
        ...(authedDeviceId ? { deviceId: authedDeviceId } : {}),
        outcome: "error",
        detail: String((err as Error)?.message || err).slice(0, 160),
      });
    });

    ws.on("message", (raw) => {
      let msg: unknown;
      try {
        msg = JSON.parse(raw.toString("utf8"));
      } catch {
        ws.close(CLOSE_CODES.AUTH_FAILED, "invalid_json");
        return;
      }
      if (!isValidEnvelope(msg)) {
        ws.close(CLOSE_CODES.PROTOCOL_MISMATCH, "invalid_envelope");
        return;
      }

      if (!authedDeviceId) {
        clearTimeout(helloTimer);
        if (msg.type === "pair") {
          const code = typeof msg.code === "string" ? msg.code : "";
          const deviceName = typeof msg.deviceName === "string" ? msg.deviceName : "Browser";
          const expectedThreebotOrigin = typeof msg.expectedThreebotOrigin === "string" ? msg.expectedThreebotOrigin : undefined;
          let threebotOrigin: string | undefined;
          try { threebotOrigin = new URL(this.opts.threebotUrl).origin; } catch { threebotOrigin = undefined; }
          const res = this.opts.devices.redeemPairingCode({
            code,
            origin,
            deviceName,
            ...(expectedThreebotOrigin !== undefined ? { expectedThreebotOrigin, threebotOrigin } : {}),
          });
          if (!res.ok) {
            this.opts.store?.appendAudit({ event: "pair.redeem", outcome: "denied", detail: res.reason });
            if (res.reason === "threebot_mismatch") ws.close(CLOSE_CODES.THREEBOT_MISMATCH, "threebot_mismatch");
            else ws.close(res.reason === "burned" ? CLOSE_CODES.RATE_LIMITED : CLOSE_CODES.AUTH_FAILED, res.reason);
            return;
          }
          this.opts.store?.appendAudit({ event: "pair.redeem", deviceId: res.device.deviceId, outcome: "ok" });
          authedDeviceId = res.device.deviceId;
          this.registerConnected(authedDeviceId, origin, ws, String(msg.extVersion ?? "0.0.0"));
          this.sendJson(ws, {
            v: PROTOCOL_VERSION,
            type: "paired",
            deviceId: res.device.deviceId,
            token: res.token,
            scopes: deviceScopesOf(res.device),
            threebotUrl: this.opts.threebotUrl,
          });
          return;
        }

        if (msg.type === "hello") {
          if (msg.protocol !== PROTOCOL_VERSION) {
            ws.close(CLOSE_CODES.PROTOCOL_MISMATCH, "protocol_mismatch");
            return;
          }
          const deviceId = typeof msg.deviceId === "string" ? msg.deviceId : "";
          const token = typeof msg.token === "string" ? msg.token : "";
          const check = this.opts.devices.verifyHello({ deviceId, token, origin });
          if (!check.ok) {
            this.opts.store?.appendAudit({ event: "ws.hello", deviceId: deviceId || undefined, outcome: "denied", detail: check.reason });
            const code = check.reason === "origin_mismatch" || check.reason === "revoked"
              ? CLOSE_CODES.FORBIDDEN_ORIGIN_OR_REVOKED
              : CLOSE_CODES.AUTH_FAILED;
            ws.close(code, check.reason);
            return;
          }
          authedDeviceId = check.device.deviceId;
          this.registerConnected(authedDeviceId, origin, ws, String(msg.extVersion ?? "0.0.0"));
          const extTasks = Array.isArray(msg.tasks)
            ? msg.tasks.filter((t): t is { taskId: string; state: TaskState; epoch: number; stateBeforeOffline?: TaskState } =>
                isPlainObject(t) && typeof t.taskId === "string")
            : [];
          const reconciled = this.opts.tasks.reconcileOnReconnect(authedDeviceId, extTasks);
          const enabled = filterEnabledSlugs(msg.botsEnabled);
          const blocked = normalizeBlockedSlugs(msg.botsBlocked);
          const allowAll = msg.allowAllBots === true;
          this.applyDeviceBots(authedDeviceId, enabled, { allowAll, blocked });
          this.opts.store?.appendAudit({ event: "ws.hello", deviceId: authedDeviceId, outcome: "ok" });
          this.sendJson(ws, {
            v: PROTOCOL_VERSION,
            type: "welcome",
            serverTime: Date.now(),
            threebotUrl: this.opts.threebotUrl,
            features: [...BRIDGE_FEATURES],
            scopes: deviceScopesOf(check.device),
            allowAllBots: allowAll,
            botsEnabled: enabled,
            botsBlocked: blocked,
            mcpSeenAt: this.mcpSeenSnapshot(authedDeviceId),
            tasks: reconciled,
          });
          return;
        }

        ws.close(CLOSE_CODES.AUTH_FAILED, "expected_pair_or_hello");
        return;
      }

      // Authenticated messages
      const conn = this.connected.get(authedDeviceId);
      if (conn) conn.lastPongAt = Date.now();
      const deviceId = authedDeviceId;

      if (msg.type === "ping") {
        this.sendJson(ws, { v: PROTOCOL_VERSION, type: "pong", t: msg.t ?? Date.now(), serverTime: Date.now() });
        return;
      }
      if (msg.type === "pong") return;

      if (msg.type === "cdp.result") {
        this.cdpHandlers.onResult?.(deviceId, msg as Record<string, any>);
        return;
      }
      if (msg.type === "cdp.event") {
        this.cdpHandlers.onEvent?.(deviceId, msg as Record<string, any>);
        return;
      }
      if (msg.type === "cdp.detach") {
        this.cdpHandlers.onDetach?.(deviceId, msg as Record<string, any>);
        return;
      }
      if (msg.type === "record.frame") {
        this.recordHandlers.onFrame?.(deviceId, msg as Record<string, any>);
        return;
      }
      if (msg.type === "record.stopped") {
        this.recordHandlers.onStopped?.(deviceId, msg as Record<string, any>);
        return;
      }

      if (msg.type === "device.bots") {
        const enabled = filterEnabledSlugs(msg.enabled);
        const blocked = normalizeBlockedSlugs(msg.blocked);
        const allowAll = msg.allowAll === true;
        this.applyDeviceBots(deviceId, enabled, { allowAll, blocked });
        // Answer with the same type so the extension learns the mcpSeenAt signal (row 3).
        this.sendJson(ws, {
          v: PROTOCOL_VERSION, type: "device.bots",
          allowAll,
          enabled: this.enabledBotsForDevice(deviceId),
          blocked: this.blockedBotsForDevice(deviceId),
          mcpSeenAt: this.mcpSeenSnapshot(deviceId),
        });
        return;
      }

      if (msg.type === "task.update") {
        const task = isPlainObject(msg.task) ? msg.task : msg;
        const taskId = typeof task.taskId === "string" ? task.taskId : "";
        const state = task.state as TaskState;
        const epoch = typeof task.epoch === "number" ? task.epoch : 0;
        if (!taskId || !state) return;
        const updated = this.opts.tasks.updateFromExtension({
          deviceId,
          taskId,
          state,
          epoch,
          reason: task.reason as never,
          tabs: Array.isArray(task.tabs) ? (task.tabs as never) : undefined,
          groupId: typeof task.groupId === "number" ? task.groupId : undefined,
        });
        if (updated) {
          this.opts.store?.appendAudit({
            event: "task.update", deviceId, botSlug: updated.botSlug, outcome: "ok",
            detail: `${updated.state}:e${updated.epoch}`,
          });
          this.recordHandlers.onTaskState?.(deviceId, updated.taskId, updated.state, updated.endReason ?? undefined);
          if (updated.state === "ended") {
            this.cdpHandlers.onTaskEnded?.(deviceId, updated.taskId, updated.endReason ?? "ended");
          }
        }
        if (typeof msg.id === "string" && msg.id) {
          this.sendJson(ws, {
            v: PROTOCOL_VERSION,
            type: "task.updateAck",
            id: msg.id,
            ok: true,
            taskId,
            state: updated?.state ?? state,
          });
        }
        return;
      }

      if (msg.type === "result") {
        const id = typeof msg.id === "string" ? msg.id : "";
        const pending = this.pending.get(id);
        if (pending) {
          this.pending.delete(id);
          clearTimeout(pending.timer);
          if (msg.ok === true) {
            pending.resolve({ ok: true, data: msg.data ?? null });
          } else {
            const err = isPlainObject(msg.error) ? msg.error : {};
            pending.resolve({
              ok: false,
              error: bridgeError(
                (typeof err.code === "string" ? err.code : "invalid_arguments") as BridgeError["code"],
                typeof err.message === "string" ? err.message : "Extension rejected the request.",
                typeof err.currentOrigin === "string" ? { currentOrigin: err.currentOrigin } : undefined,
              ),
            });
          }
        }
        return;
      }

      if (msg.type === "bot.mcpConfig") {
        this.handleBotMcpConfig(ws, deviceId, msg);
        return;
      }

      if (msg.type === "task.sharedCreated") {
        // Embed v3: the extension created a shared task locally (user gesture checked in
        // the panel) and reports it here; the bridge mirrors it idempotently by
        // clientMessageId and acks before the extension answers the iframe.
        const reply = (payload: Record<string, unknown>) =>
          this.sendJson(ws, { v: PROTOCOL_VERSION, type: "task.sharedCreated", ...payload });
        if (!this.hasBrowserScope(deviceId)) {
          this.opts.store?.appendAudit({ event: "task.sharedCreated", deviceId, outcome: "denied", detail: "scope_missing:browser" });
          reply({ id: msg.id, ok: false, error: bridgeError("scope_missing", "This device does not have the browser scope.") });
          return;
        }
        const bot = typeof msg.bot === "string" && isBotSlug(msg.bot) ? msg.bot : "";
        const tabId = typeof msg.tabId === "number" && Number.isSafeInteger(msg.tabId) && msg.tabId >= 0 ? msg.tabId : null;
        const origin = typeof msg.origin === "string" ? msg.origin : "";
        const clientMessageId = typeof msg.clientMessageId === "string" && msg.clientMessageId ? msg.clientMessageId : null;
        const extTaskId = typeof msg.taskId === "string" && /^tsk_[0-9a-f]{32}$/.test(msg.taskId) ? msg.taskId : undefined;
        if (!bot || tabId === null || !origin) {
          reply({ id: msg.id, ok: false, error: bridgeError("invalid_arguments", "task.sharedCreated needs bot, tabId and origin.") });
          return;
        }
        // ARGUS-15: origin must be a bare http(s) origin and not policy-blocked.
        let parsedOrigin: URL | null = null;
        try { parsedOrigin = new URL(origin); } catch { parsedOrigin = null; }
        if (!parsedOrigin || parsedOrigin.origin !== origin || (parsedOrigin.protocol !== "http:" && parsedOrigin.protocol !== "https:") || isBlockedUrl(origin)) {
          reply({ id: msg.id, ok: false, error: bridgeError("invalid_arguments", "task.sharedCreated origin must be a bare http(s) origin.") });
          return;
        }
        if (!this.isBotAllowedOnDevice(deviceId, bot)) {
          this.opts.store?.appendAudit({ event: "task.sharedCreated", deviceId, botSlug: bot, outcome: "denied", detail: "bot_not_enabled" });
          reply({ id: msg.id, ok: false, error: bridgeError("bot_not_enabled", `${bot} is blocked in this browser.`) });
          return;
        }
        const created = this.opts.tasks.createShared({
          deviceId, botSlug: bot, tabId, origin,
          ...(extTaskId ? { taskId: extTaskId } : {}),
          ...(clientMessageId ? { clientMessageId } : {}),
        });
        if (!created.ok) {
          reply({ id: msg.id, ok: false, error: bridgeError(created.code, created.message) });
          return;
        }
        this.opts.store?.appendAudit({
          event: "task.sharedCreated", deviceId, botSlug: bot, outcome: "ok",
          detail: `${created.task.taskId}${created.reused ? ":reused" : ""}`,
        });
        reply({ id: msg.id, ok: true, taskId: created.task.taskId, reused: created.reused });
        return;
      }
    });

    ws.on("close", () => {
      clearTimeout(helloTimer);
      if (authedDeviceId && this.connected.get(authedDeviceId)?.ws === ws) {
        this.cleanupConnection(authedDeviceId);
        this.opts.store?.appendAudit({ event: "ws.closed", deviceId: authedDeviceId, outcome: "ok" });
      }
    });
  }

  private resolveMcpUrl(): string {
    const configured = this.opts.mcpUrl;
    if (typeof configured === "function") return configured();
    if (typeof configured === "string" && configured) return configured;
    return "http://127.0.0.1:3792/mcp";
  }

  private checkBotMcpRate(deviceId: string): { ok: true } | { ok: false; retryAfterMs: number } {
    const now = (this.opts.now ?? Date.now)();
    const MINUTE_MS = 60_000;
    const HOUR_MS = 3_600_000;
    const list = (this.botMcpRate.get(deviceId) ?? []).filter((t) => now - t < HOUR_MS);
    const inLastMinute = list.filter((t) => now - t < MINUTE_MS);
    if (inLastMinute.length >= 5) {
      return { ok: false, retryAfterMs: Math.max(1, MINUTE_MS - (now - inLastMinute[0]!)) };
    }
    if (list.length >= 30) {
      return { ok: false, retryAfterMs: Math.max(1, HOUR_MS - (now - list[0]!)) };
    }
    list.push(now);
    this.botMcpRate.set(deviceId, list);
    return { ok: true };
  }

  /** v0.8.0 (Ada §3.2): authenticated bot.mcpConfig with exact 7-check order. */
  private handleBotMcpConfig(ws: WebSocket, deviceId: string, msg: Record<string, any>): void {
    const id = typeof msg.id === "string" ? msg.id : "";
    const rawSlug = typeof msg.botSlug === "string" ? msg.botSlug : "";
    const reply = (payload: Record<string, unknown>) =>
      this.sendJson(ws, { v: PROTOCOL_VERSION, type: "bot.mcpConfig", id, ...payload });
    const deny = (code: BridgeErrorCode, message: string, botSlug?: string, extra?: Partial<BridgeError>) => {
      this.opts.store?.appendAudit({
        event: "bots.token_disclosed",
        deviceId,
        ...(botSlug ? { botSlug } : {}),
        outcome: "denied",
        detail: code,
      });
      reply({ ok: false, error: { ...bridgeError(code, message), ...(extra ?? {}) } });
    };

    // 1. Authenticated device with scope browser, read fresh from the registry.
    const device = this.opts.devices.getDevice(deviceId);
    if (!device || device.revokedAt || !deviceScopesOf(device).includes("browser")) {
      deny("scope_missing", "This device does not have the browser scope.");
      return;
    }
    // 2. Canonical bot slug (unvalidated input is never written to the audit log).
    if (typeof msg.botSlug !== "string" || !isBotSlug(rawSlug)) {
      deny("invalid_arguments", "botSlug is invalid.");
      return;
    }
    const botSlug = rawSlug;
    // 3. Bot allowed on this device.
    if (!this.isBotAllowedOnDevice(deviceId, botSlug)) {
      deny("bot_not_enabled", `${botSlug} is blocked in this browser.`, botSlug);
      return;
    }
    // 4. Registry supports derived tokens.
    const registry = this.opts.bots;
    if (!registry || typeof registry.peekDerivedBotToken !== "function") {
      deny("operation_not_allowed", "Derived bot tokens are not supported by this bridge.", botSlug);
      return;
    }
    // 5. Not revoked (ADA-07: side-effect-free peek, never reactivates).
    let derived: { botSlug: string; token: string } | { revoked: true };
    try {
      derived = registry.peekDerivedBotToken(botSlug);
    } catch {
      deny("invalid_arguments", "botSlug is invalid.");
      return;
    }
    if ("revoked" in derived) {
      deny("bot_revoked", "This bot was disabled on the server; re-enable it there.", botSlug);
      return;
    }
    // 6. Per-device rate limit (5/min and 30/hour, in memory).
    const rate = this.checkBotMcpRate(deviceId);
    if (!rate.ok) {
      deny("rate_limited", "Too many bot MCP config requests.", botSlug, { retryAfterMs: rate.retryAfterMs });
      return;
    }
    // 7. Emit response and audit (never the token nor its MAC).
    this.opts.store?.appendAudit({
      event: "bots.token_disclosed",
      deviceId,
      botSlug,
      outcome: "ok",
      detail: "via=device",
    });
    reply({
      ok: true,
      botSlug,
      serverName: "mybrowser",
      transport: "http",
      mcpUrl: this.resolveMcpUrl(),
      mcpUrlScope: "bridge-host",
      headerName: "Authorization",
      headerValue: `Bearer ${derived.token}`,
    });
  }

  private registerConnected(deviceId: string, origin: string, ws: WebSocket, extVersion: string): void {
    const prev = this.connected.get(deviceId);
    if (prev && prev.ws !== ws) {
      prev.ws.close(1000, "replaced_by_new_connection");
    }
    const now = Date.now();
    this.connected.set(deviceId, { deviceId, origin, ws, connectedAt: now, lastPongAt: now, extVersion });
  }
}
