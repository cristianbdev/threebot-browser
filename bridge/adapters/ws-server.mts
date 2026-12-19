import http from "node:http";
import { WebSocketServer, type WebSocket } from "ws";
import {
  CLOSE_CODES,
  HELLO_TIMEOUT_MS,
  isExtensionOrigin,
  isValidEnvelope,
  MAX_WS_PAYLOAD_BYTES,
  PROTOCOL_VERSION,
  SERVER_PING_INTERVAL_MS,
  SERVER_PONG_TIMEOUT_MS,
  type LeaseMode,
  type LeaseState,
} from "../../shared/browser-protocol.mts";
import type { DeviceManager } from "../core/devices.mts";
import type { LeaseManager } from "../core/leases.mts";
import type { JsonFileStore } from "./store-json.mts";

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
  leases: LeaseManager;
  store?: JsonFileStore;
  helloTimeoutMs?: number;
  pingIntervalMs?: number;
  pongTimeoutMs?: number;
  allowTestOrigin?: boolean;
}

export class ExtensionWsServer {
  private server: http.Server;
  private wss: WebSocketServer;
  private connected = new Map<string, ConnectedDevice>();
  private opts: WsServerOptions;
  private pingTimer: NodeJS.Timeout | null = null;
  private sweepTimer: NodeJS.Timeout | null = null;

  constructor(opts: WsServerOptions) {
    this.opts = opts;
    this.server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/health") {
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(
          JSON.stringify({
            ok: true,
            protocol: PROTOCOL_VERSION,
            connectedDevices: this.connected.size,
          }),
        );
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
      // Never accept tokens in URL query parameters.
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
          this.connected.delete(deviceId);
          this.opts.leases.markDeviceOffline(deviceId);
          continue;
        }
        if (conn.ws.readyState === conn.ws.OPEN) {
          this.sendJson(conn.ws, { v: PROTOCOL_VERSION, type: "ping", t: now });
        }
      }
    }, pingMs);
    this.pingTimer.unref();

    this.sweepTimer = setInterval(() => {
      const expired = this.opts.leases.sweepExpired();
      for (const rec of expired) {
        const conn = this.connected.get(rec.deviceId);
        if (conn && conn.ws.readyState === conn.ws.OPEN) {
          this.sendJson(conn.ws, {
            v: PROTOCOL_VERSION,
            type: "lease.expired",
            leaseId: rec.leaseId,
            reason: "ttl_or_offline_grace",
          });
        }
      }
    }, 10_000);
    this.sweepTimer.unref();

    const addr = this.server.address();
    return { port: typeof addr === "object" && addr ? addr.port : this.opts.port };
  }

  async close(): Promise<void> {
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    for (const conn of this.connected.values()) {
      conn.ws.close(1001, "server_shutdown");
    }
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

  disconnectDevice(deviceId: string): void {
    const conn = this.connected.get(deviceId);
    if (conn) {
      conn.ws.close(CLOSE_CODES.FORBIDDEN_ORIGIN_OR_REVOKED, "device_revoked");
      this.connected.delete(deviceId);
    }
    this.opts.leases.revokeAllForDevice(deviceId);
  }

  private sendJson(ws: WebSocket, payload: Record<string, unknown>): void {
    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify(payload));
    }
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
          const res = this.opts.devices.redeemPairingCode({ code, origin, deviceName });
          if (!res.ok) {
            this.opts.store?.appendAudit({ event: "pair.redeem", outcome: "denied", detail: res.reason });
            const closeCode = res.reason === "burned" ? CLOSE_CODES.RATE_LIMITED : CLOSE_CODES.AUTH_FAILED;
            ws.close(closeCode, res.reason);
            return;
          }
          this.opts.store?.appendAudit({ event: "pair.redeem", deviceId: res.device.deviceId, outcome: "ok" });
          this.sendJson(ws, {
            v: PROTOCOL_VERSION,
            type: "paired",
            deviceId: res.device.deviceId,
            token: res.token,
            threebotUrl: this.opts.threebotUrl,
          });
          authedDeviceId = res.device.deviceId;
          this.registerConnected(authedDeviceId, origin, ws, String(msg.extVersion ?? "0.0.0"));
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
            const code =
              check.reason === "origin_mismatch" || check.reason === "revoked"
                ? CLOSE_CODES.FORBIDDEN_ORIGIN_OR_REVOKED
                : CLOSE_CODES.AUTH_FAILED;
            ws.close(code, check.reason);
            return;
          }
          authedDeviceId = check.device.deviceId;
          this.registerConnected(authedDeviceId, origin, ws, String(msg.extVersion ?? "0.0.0"));
          const extLeases = Array.isArray(msg.leases)
            ? msg.leases.filter(
                (l): l is { leaseId: string; state: LeaseState; mode: LeaseMode; epoch: number } =>
                  typeof l === "object" && l !== null && typeof (l as any).leaseId === "string",
              )
            : [];
          const reconciled = this.opts.leases.reconcileOnReconnect(authedDeviceId, extLeases);
          this.opts.store?.appendAudit({ event: "ws.hello", deviceId: authedDeviceId, outcome: "ok" });
          this.sendJson(ws, {
            v: PROTOCOL_VERSION,
            type: "welcome",
            serverTime: Date.now(),
            threebotUrl: this.opts.threebotUrl,
            leases: reconciled,
          });
          return;
        }

        ws.close(CLOSE_CODES.AUTH_FAILED, "expected_pair_or_hello");
        return;
      }

      // Authenticated messages
      const conn = this.connected.get(authedDeviceId);
      if (conn) conn.lastPongAt = Date.now();

      if (msg.type === "ping") {
        this.sendJson(ws, { v: PROTOCOL_VERSION, type: "pong", t: msg.t ?? Date.now(), serverTime: Date.now() });
        return;
      }
      if (msg.type === "pong") {
        return;
      }
      if (msg.type === "lease.grant") {
        const botSlug = typeof msg.botSlug === "string" ? msg.botSlug.trim() : "";
        const groupId = typeof msg.groupId === "number" ? msg.groupId : -1;
        const mode: LeaseMode = msg.mode === "act" ? "act" : "read";
        const tabs = Array.isArray(msg.tabs) ? (msg.tabs as any[]) : [];
        if (!botSlug || groupId < 0) return;
        const rec = this.opts.leases.grant({ deviceId: authedDeviceId, botSlug, groupId, mode, tabs });
        this.opts.store?.appendAudit({
          event: "lease.grant",
          deviceId: authedDeviceId,
          botSlug,
          outcome: "ok",
          detail: mode,
        });
        this.sendJson(ws, {
          v: PROTOCOL_VERSION,
          type: "lease",
          lease: this.opts.leases.toSummary(rec),
        });
        return;
      }
      if (msg.type === "lease.update") {
        const leaseId = typeof msg.leaseId === "string" ? msg.leaseId : "";
        const state = msg.state as LeaseState;
        const epoch = typeof msg.epoch === "number" ? msg.epoch : 0;
        const mode = msg.mode === "act" || msg.mode === "read" ? msg.mode : undefined;
        const approvedOrigins = Array.isArray(msg.approvedOrigins) ? (msg.approvedOrigins as string[]) : undefined;
        const tabs = Array.isArray(msg.tabs) ? (msg.tabs as any[]) : undefined;
        const updated = this.opts.leases.updateFromExtension({
          deviceId: authedDeviceId,
          leaseId,
          state,
          mode,
          epoch,
          approvedOrigins,
          tabs,
        });
        if (updated) {
          this.opts.store?.appendAudit({
            event: "lease.update",
            deviceId: authedDeviceId,
            botSlug: updated.botSlug,
            outcome: "ok",
            detail: `${updated.state}:${updated.mode}:e${updated.epoch}`,
          });
          this.sendJson(ws, {
            v: PROTOCOL_VERSION,
            type: "lease",
            lease: this.opts.leases.toSummary(updated),
          });
        }
        return;
      }
    });

    ws.on("close", () => {
      clearTimeout(helloTimer);
      if (authedDeviceId && this.connected.get(authedDeviceId)?.ws === ws) {
        this.connected.delete(authedDeviceId);
        this.opts.leases.markDeviceOffline(authedDeviceId);
        this.opts.store?.appendAudit({ event: "ws.closed", deviceId: authedDeviceId, outcome: "ok" });
      }
    });
  }

  private registerConnected(deviceId: string, origin: string, ws: WebSocket, extVersion: string): void {
    const prev = this.connected.get(deviceId);
    if (prev && prev.ws !== ws) {
      prev.ws.close(1000, "replaced_by_new_connection");
    }
    const now = Date.now();
    this.connected.set(deviceId, {
      deviceId,
      origin,
      ws,
      connectedAt: now,
      lastPongAt: now,
      extVersion,
    });
  }
}
