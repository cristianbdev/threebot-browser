import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { WebSocket } from "../bridge/node_modules/ws/wrapper.mjs";
import { DeviceManager } from "../bridge/core/devices.mts";
import { TaskManager } from "../bridge/core/tasks.mts";
import { ToolExecutor } from "../bridge/core/tools.mts";
import { JsonFileStore } from "../bridge/adapters/store-json.mts";
import { ExtensionWsServer } from "../bridge/adapters/ws-server.mts";
import { LoopbackMcpServer } from "../bridge/adapters/mcp-http.mts";
import { AdminSocketServer, InMemoryBotRegistry } from "../bridge/adapters/admin-socket.mts";
import { BRIDGE_FEATURES, CLOSE_CODES, PROTOCOL_VERSION, isKnownMessageType } from "../shared/browser-protocol.mts";
import {
  encodeSetupCode,
  formatShortCode,
  normalizeBridgeWssUrl,
  normalizeShortCode,
  normalizeThreebotUrl,
  parseSetupCode,
} from "../shared/setup-code.mts";
// @ts-ignore - plain JS service-worker mirror
import * as swSetupCode from "../extension/src/sw/setup-code.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TEST_ORIGIN = "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------- helpers

function adminRequest(socketPath: string, method: string, route: string, body?: unknown): Promise<{ status: number; data: any }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? "" : JSON.stringify(body);
    const req = http.request(
      { socketPath, path: route, method, headers: payload ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {} },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          let data: any = null;
          try { data = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { /* null */ }
          resolve({ status: res.statusCode ?? 0, data });
        });
      },
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function mcpPost(port: number, token: string, body: unknown): Promise<{ status: number; data: any }> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = http.request(
      {
        host: "127.0.0.1", port, path: "/mcp", method: "POST",
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(payload), authorization: `Bearer ${token}` },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          let data: any = null;
          try { data = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { /* null */ }
          resolve({ status: res.statusCode ?? 0, data });
        });
      },
    );
    req.on("error", reject);
    req.write(payload);
    req.end();
  });
}

function rawHealth(port: number, hostHeader: string): Promise<{ status: number; data: any }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path: "/health", method: "GET", headers: { host: hostHeader } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          let data: any = null;
          try { data = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { /* null */ }
          resolve({ status: res.statusCode ?? 0, data });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

class WsConn {
  ws: WebSocket;
  private queue: any[] = [];
  private waiters: Array<(m: any) => void> = [];
  opened: Promise<void>;
  closed: Promise<{ code: number; reason: string }>;

  constructor(url: string, origin = TEST_ORIGIN) {
    this.ws = new WebSocket(url, { headers: { Origin: origin } });
    this.ws.on("message", (buf: Buffer) => {
      const msg = JSON.parse(buf.toString("utf8"));
      const waiter = this.waiters.shift();
      if (waiter) waiter(msg);
      else this.queue.push(msg);
    });
    this.opened = new Promise((resolve, reject) => {
      this.ws.once("open", () => resolve());
      this.ws.once("error", reject);
    });
    this.closed = new Promise((resolve) => {
      this.ws.on("close", (code, reason) => resolve({ code, reason: reason.toString() }));
    });
  }
  send(payload: Record<string, unknown>): void {
    this.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, ...payload }));
  }
  next(timeoutMs = 3000): Promise<any> {
    const queued = this.queue.shift();
    if (queued) return Promise.resolve(queued);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timeout waiting for WS message")), timeoutMs);
      this.waiters.push((m) => { clearTimeout(timer); resolve(m); });
    });
  }
  async close(timeoutMs = 3000): Promise<{ code: number; reason: string }> {
    try { this.ws.close(); } catch { /* ignore */ }
    return Promise.race([
      this.closed,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout waiting for WS close")), timeoutMs)),
    ]);
  }
}

interface BridgeFixture {
  tmpDir: string;
  store: JsonFileStore;
  devices: DeviceManager;
  tasks: TaskManager;
  bots: InMemoryBotRegistry;
  wsServer: ExtensionWsServer;
  mcpServer: LoopbackMcpServer;
  adminServer: AdminSocketServer;
  wsPort: number;
  mcpPort: number;
  socketPath: string;
  auditPath: string;
  auditText: () => string;
}

async function startBridge(t: TestContext, opts: {
  wsThreebotUrl?: string;
  adminThreebotUrl?: string;
  publicWssUrl?: string;
  bots?: any;
  wsBots?: any;
  now?: () => number;
} = {}): Promise<BridgeFixture> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-v08-"));
  t.after(() => { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ } });
  const store = new JsonFileStore(tmpDir);
  const devices = new DeviceManager({ onChange: () => store.saveDevices(devices.listDevices()) });
  const tasks = new TaskManager();
  const registry = new InMemoryBotRegistry([], (list) => store.saveBots(list));
  const bots = opts.bots ?? registry;
  let mcpPortActual = 0;
  const mcpSeenAt = new Map<string, number>();
  const wsServer = new ExtensionWsServer({
    host: "127.0.0.1",
    port: 0,
    threebotUrl: opts.wsThreebotUrl ?? "https://srv.example.ts.net:10005/",
    devices,
    tasks,
    store,
    mcpSeenAt,
    bots: opts.wsBots !== undefined ? opts.wsBots : bots,
    mcpUrl: () => `http://127.0.0.1:${mcpPortActual}/mcp`,
    now: opts.now,
    helloTimeoutMs: 300,
  });
  const tools = new ToolExecutor({ tasks, wsServer, devices, store });
  const mcpServer = new LoopbackMcpServer({
    port: 0,
    bots: bots as InMemoryBotRegistry,
    tools,
    store,
    mcpSeenAt,
    onMcpSeen: () => wsServer.pushMcpSeen(),
  });
  const adminServer = new AdminSocketServer({
    socketPath: path.join(tmpDir, "admin.sock"),
    devices,
    tasks,
    wsServer,
    bots: bots as any,
    store,
    threebotUrl: opts.adminThreebotUrl ?? opts.wsThreebotUrl ?? "https://srv.example.ts.net:10005/",
    publicWssUrl: opts.publicWssUrl ?? "",
  });
  const { port: wsPort } = await wsServer.listen();
  const { port: mcpPort } = await mcpServer.listen();
  mcpPortActual = mcpPort;
  const { socketPath } = await adminServer.listen();
  t.after(async () => {
    try { await wsServer.close(); } catch { /* ignore */ }
    try { await mcpServer.close(); } catch { /* ignore */ }
    try { await adminServer.close(); } catch { /* ignore */ }
  });
  return {
    tmpDir, store, devices, tasks, bots: registry, wsServer, mcpServer, adminServer, wsPort, mcpPort, socketPath,
    auditPath: path.join(tmpDir, "audit.jsonl"),
    auditText: () => (fs.existsSync(path.join(tmpDir, "audit.jsonl")) ? fs.readFileSync(path.join(tmpDir, "audit.jsonl"), "utf8") : ""),
  };
}

async function pairViaWs(fix: BridgeFixture, args: { code?: string; expectedThreebotOrigin?: string; deviceName?: string } = {}): Promise<{
  conn: WsConn;
  paired?: any;
  closed?: { code: number; reason: string };
  code: string;
}> {
  const code = args.code ?? fix.devices.createPairingCode().code;
  const conn = new WsConn(`ws://127.0.0.1:${fix.wsPort}/ws`);
  await conn.opened;
  conn.send({
    type: "pair",
    code,
    deviceName: args.deviceName ?? "V08",
    ...(args.expectedThreebotOrigin !== undefined ? { expectedThreebotOrigin: args.expectedThreebotOrigin } : {}),
  });
  const outcome = await Promise.race([
    conn.next().then((m) => ({ kind: "message" as const, msg: m })),
    conn.closed.then((c) => ({ kind: "close" as const, close: c })),
  ]);
  if (outcome.kind === "message" && outcome.msg.type === "paired") {
    return { conn, paired: outcome.msg, code };
  }
  const closed = outcome.kind === "close" ? outcome.close : await conn.closed;
  return { conn, closed, code };
}

async function helloConn(fix: BridgeFixture, paired: { deviceId: string; token: string }, opts: {
  allowAllBots?: boolean;
  botsEnabled?: string[];
  botsBlocked?: string[];
  version?: string;
} = {}): Promise<{ conn: WsConn; welcome: any }> {
  const conn = new WsConn(`ws://127.0.0.1:${fix.wsPort}/ws`);
  await conn.opened;
  conn.send({
    type: "hello",
    protocol: PROTOCOL_VERSION,
    deviceId: paired.deviceId,
    token: paired.token,
    extVersion: opts.version ?? "0.8.0",
    allowAllBots: opts.allowAllBots ?? true,
    botsEnabled: opts.botsEnabled ?? [],
    botsBlocked: opts.botsBlocked ?? [],
    tasks: [],
  });
  const welcome = await conn.next();
  assert.equal(welcome.type, "welcome");
  return { conn, welcome };
}

async function askMcpConfig(conn: WsConn, id: string, botSlug: unknown): Promise<any> {
  conn.send({ type: "bot.mcpConfig", id, botSlug });
  for (;;) {
    const msg = await conn.next();
    if (msg.type === "bot.mcpConfig" && msg.id === id) return msg;
  }
}

function badSetupCode(overrides: Record<string, unknown> = {}, base: Record<string, unknown> = {}): string {
  const payload = {
    v: 1,
    threebotUrl: "https://a.example/",
    bridgeWssUrl: "wss://a.example/ws",
    code: "ABCDEFGHJK",
    exp: Math.floor(Date.now() / 1000) + 3600,
    ...base,
    ...overrides,
  };
  return `tbsetup1.${Buffer.from(JSON.stringify(payload), "utf8").toString("base64url")}`;
}

// ================================================================ 1. shared/setup-code

test("v0.8.0 setup-code: encode/parse roundtrip, normalization, max size and strict validation", () => {
  const now = Date.now();
  const exp = Math.floor(now / 1000) + 3600;
  const remote = encodeSetupCode({
    threebotUrl: "https://My-Server.TS.NET:10005",
    bridgeWssUrl: "wss://My-Server.TS.NET:10007/ws",
    code: "ABCDEFGHJK",
    exp,
  });
  assert.ok(remote.startsWith("tbsetup1."));
  assert.ok(remote.length <= 1024);
  const parsedRemote = parseSetupCode(remote, now);
  assert.equal(parsedRemote.ok, true);
  if (parsedRemote.ok) {
    assert.equal(parsedRemote.value.threebotUrl, "https://my-server.ts.net:10005/");
    assert.equal(parsedRemote.value.bridgeWssUrl, "wss://my-server.ts.net:10007/ws");
    assert.equal(parsedRemote.value.code, "ABCDEFGHJK");
    assert.equal(parsedRemote.value.exp, exp);
    assert.equal(parsedRemote.value.sameHost, true);
  }

  const local = encodeSetupCode({
    threebotUrl: "http://127.0.0.1:3780/",
    bridgeWssUrl: "ws://127.0.0.1:3791/ws",
    code: "ABCDEFGHJK",
    exp,
  });
  const parsedLocal = parseSetupCode(local, now);
  assert.equal(parsedLocal.ok, true);
  if (parsedLocal.ok) assert.equal(parsedLocal.value.sameHost, true);
  assert.ok(local.length <= 1024);

  const ipv6 = encodeSetupCode({
    threebotUrl: "http://[::1]:3780/",
    bridgeWssUrl: "ws://[::1]:3791/ws",
    code: "ABCDEFGHJK",
    exp,
  });
  const parsedIpv6 = parseSetupCode(ipv6, now);
  assert.equal(parsedIpv6.ok, true);

  // Hosts differ (Threebot on Cloudflare + bridge on tailnet) is valid, sameHost false.
  const diffHost = parseSetupCode(badSetupCode({ bridgeWssUrl: "wss://evil.example/ws" }), now);
  assert.equal(diffHost.ok, true);
  if (diffHost.ok) assert.equal(diffHost.value.sameHost, false);

  // Whitespace around the code is trimmed.
  const trimmed = parseSetupCode(`  ${local}  `, now);
  assert.equal(trimmed.ok, true);

  const cases: Array<[string, string, string]> = [
    ["http_remote", badSetupCode({ threebotUrl: "http://a.example/" }), "threebot_scheme"],
    ["ws_remote", badSetupCode({ bridgeWssUrl: "ws://a.example/ws" }), "bridge_scheme"],
    ["creds", badSetupCode({ threebotUrl: "https://user:pw@a.example/" }), "threebot_credentials"],
    ["javascript", badSetupCode({ threebotUrl: "javascript:alert(1)" }), "threebot_scheme"],
    ["query", badSetupCode({ bridgeWssUrl: "wss://a.example/ws?token=x" }), "bridge_query"],
    ["mixed", badSetupCode({ threebotUrl: "http://127.0.0.1:3780/" }), "mixed_loopback"],
    ["extra_key", badSetupCode({ name: "Tu banco" }), "unexpected_keys"],
    ["expired", badSetupCode({ exp: 1 }), "expired"],
    ["bad_code", badSetupCode({ code: "abc" }), "code"],
    ["version", badSetupCode({ v: 2 }), "version"],
    ["threebot_path", badSetupCode({ threebotUrl: "https://a.example/app" }), "threebot_path"],
    ["bridge_path", badSetupCode({ bridgeWssUrl: "wss://a.example/ws2" }), "bridge_path"],
    ["ipv6_mixed", badSetupCode({ threebotUrl: "http://[::1]:3780/" }), "mixed_loopback"],
    ["exp_zero", badSetupCode({ exp: 0 }), "exp"],
  ];
  for (const [name, code, expected] of cases) {
    const res = parseSetupCode(code, now);
    assert.equal(res.ok, false, name);
    if (!res.ok) assert.equal(res.error, expected, name);
  }

  const noPrefix = parseSetupCode("abc", now);
  assert.equal(noPrefix.ok, false);
  if (!noPrefix.ok) assert.equal(noPrefix.error, "prefix");

  const otherPrefix = parseSetupCode("tbsetup2.abc", now);
  assert.equal(otherPrefix.ok, false);
  if (!otherPrefix.ok) assert.equal(otherPrefix.error, "prefix");

  const badCharset = parseSetupCode("tbsetup1.not+base64!", now);
  assert.equal(badCharset.ok, false);
  if (!badCharset.ok) assert.equal(badCharset.error, "charset");

  const malformed = parseSetupCode("tbsetup1.A", now);
  assert.equal(malformed.ok, false);
  if (!malformed.ok) assert.equal(malformed.error, "malformed");

  const arrayJson = `tbsetup1.${Buffer.from("[1,2,3]", "utf8").toString("base64url")}`;
  const arr = parseSetupCode(arrayJson, now);
  assert.equal(arr.ok, false);
  if (!arr.ok) assert.equal(arr.error, "malformed");

  const tooLong = parseSetupCode("tbsetup1." + "A".repeat(1100), now);
  assert.equal(tooLong.ok, false);
  if (!tooLong.ok) assert.equal(tooLong.error, "too_long");

  assert.throws(() => encodeSetupCode({ threebotUrl: "http://a.example/", bridgeWssUrl: "wss://a.example/ws", code: "ABCDEFGHJK", exp }), /threebot_scheme/);
  assert.throws(() => encodeSetupCode({ threebotUrl: "https://a.example/app", bridgeWssUrl: "wss://a.example/ws", code: "ABCDEFGHJK", exp }), /threebot_path/);
  assert.throws(() => encodeSetupCode({ threebotUrl: "https://a.example/", bridgeWssUrl: "wss://a.example/other", code: "ABCDEFGHJK", exp }), /bridge_path/);

  // normalizeShortCode & helpers
  assert.equal(normalizeShortCode("abcde-fghjk"), "ABCDEFGHJK");
  assert.equal(normalizeShortCode("  ABCDE FGHJK "), "ABCDEFGHJK");
  assert.equal(normalizeShortCode("ABC0EFGHJK"), null, "0 is not in the alphabet");
  assert.equal(normalizeShortCode("ABC"), null);
  assert.equal(formatShortCode("ABCDEFGHJK"), "ABCDE-FGHJK");
  assert.equal(normalizeThreebotUrl("https://Example.com:443/").ok, true);
  assert.equal(normalizeThreebotUrl("http://example.com/").ok, false);
  assert.equal(normalizeBridgeWssUrl("wss://example.com/ws").ok, true);
  assert.equal(normalizeBridgeWssUrl("wss://example.com/").ok, false);

  // Purity: no Node Buffer in either shared module or SW mirror (ignore comments).
  const stripComments = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const sharedSrc = stripComments(fs.readFileSync(path.join(ROOT, "shared/setup-code.mts"), "utf8"));
  assert.equal(/\bBuffer\b/.test(sharedSrc), false, "shared/setup-code.mts must not use Buffer");
  const swSrc = stripComments(fs.readFileSync(path.join(ROOT, "extension/src/sw/setup-code.js"), "utf8"));
  assert.equal(/\bBuffer\b/.test(swSrc), false, "SW setup-code.js must not use Buffer");
});

test("v0.8.0 setup-code: SW mirror matches shared module outputs (parity)", () => {
  const now = Date.parse("2026-12-21T12:00:00Z");
  const samples = [
    { threebotUrl: "http://127.0.0.1:3780/", bridgeWssUrl: "ws://127.0.0.1:3791/ws", code: "ABCDEFGHJK", exp: Math.floor(now / 1000) + 60 },
    { threebotUrl: "https://srv.tail1234.ts.net:10005/", bridgeWssUrl: "wss://srv.tail1234.ts.net:10007/ws", code: "ZZZZZZZZZZ", exp: Math.floor(now / 1000) + 3600 },
    { threebotUrl: "https://A.Example:443", bridgeWssUrl: "wss://b.example/ws", code: "23456789AB", exp: Math.floor(now / 1000) + 7200 },
  ];
  for (const sample of samples) {
    const a = encodeSetupCode(sample);
    const b = (swSetupCode as any).encodeSetupCode(sample);
    assert.equal(a, b, "encoded setup codes must be byte-identical");
    assert.deepEqual((swSetupCode as any).parseSetupCode(a, now), parseSetupCode(a, now));
  }
  const invalids = [
    "nope",
    badSetupCode({ threebotUrl: "http://a.example/" }),
    badSetupCode({ bridgeWssUrl: "wss://a.example/ws?x=1" }),
    badSetupCode({ exp: 1 }),
    "tbsetup1.@@@",
  ];
  for (const raw of invalids) {
    assert.deepEqual((swSetupCode as any).parseSetupCode(raw, now), parseSetupCode(raw, now));
  }
  for (const raw of ["abcde-fghjk", "bad", "ABCDE FGHJK"]) {
    assert.equal((swSetupCode as any).normalizeShortCode(raw), normalizeShortCode(raw));
  }
  assert.equal(isKnownMessageType("bot.mcpConfig"), true);
  assert.deepEqual([...BRIDGE_FEATURES], ["bot.mcpConfig", "pair.expectedThreebot"]);
  assert.equal(CLOSE_CODES.THREEBOT_MISMATCH, 4409);
});

// ================================================================ 2. bridge /pair + setupCode

test("v0.8.0 bridge /pair returns threebotUrl, bridgeWssUrl and setupCode (ADA-06), error on incoherent config", async (t) => {
  const local = await startBridge(t, { wsThreebotUrl: "http://127.0.0.1:3780/", adminThreebotUrl: "http://127.0.0.1:3780/" });
  const pair = await adminRequest(local.socketPath, "POST", "/pair", { scopes: ["browser"], ttl: "24h" });
  assert.equal(pair.status, 200);
  assert.equal(pair.data.ttlMs, 24 * 60 * 60 * 1000);
  assert.equal(pair.data.threebotUrl, "http://127.0.0.1:3780/");
  assert.equal(pair.data.bridgeWssUrl, `ws://127.0.0.1:${local.wsPort}/ws`);
  assert.equal(typeof pair.data.setupCode, "string");
  const parsed = parseSetupCode(pair.data.setupCode);
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.equal(parsed.value.threebotUrl, "http://127.0.0.1:3780/");
    assert.equal(parsed.value.bridgeWssUrl, `ws://127.0.0.1:${local.wsPort}/ws`);
    assert.equal(parsed.value.code, pair.data.code);
    assert.equal(parsed.value.exp, Math.floor(pair.data.expiresAt / 1000));
  }
  assert.equal(pair.data.setupCodeError, undefined);
  const defaultPair = await adminRequest(local.socketPath, "POST", "/pair", { scopes: ["browser"] });
  assert.equal(defaultPair.data.ttlMs, 24 * 60 * 60 * 1000, "CLI/admin default TTL stays 24h");

  // ADA-06: public WSS comes from the bridge options/env, not the CLI env.
  const remote = await startBridge(t, {
    wsThreebotUrl: "https://srv.example.ts.net:10005/",
    publicWssUrl: "wss://srv.example.ts.net:10007/ws",
  });
  const remotePair = await adminRequest(remote.socketPath, "POST", "/pair", { scopes: ["browser"] });
  const remoteParsed = parseSetupCode(remotePair.data.setupCode);
  assert.equal(remoteParsed.ok, true);
  if (remoteParsed.ok) {
    assert.equal(remoteParsed.value.threebotUrl, "https://srv.example.ts.net:10005/");
    assert.equal(remoteParsed.value.bridgeWssUrl, "wss://srv.example.ts.net:10007/ws");
  }

  // Incoherent config: public remote WSS + loopback THREEBOT_URL must not silently emit a code.
  const incoherent = await startBridge(t, {
    wsThreebotUrl: "http://127.0.0.1:3780/",
    publicWssUrl: "wss://srv.example.ts.net:10007/ws",
  });
  const bad = await adminRequest(incoherent.socketPath, "POST", "/pair", { scopes: ["browser"] });
  assert.equal(bad.status, 200);
  assert.equal(bad.data.setupCode, null);
  assert.equal(bad.data.setupCodeError, "threebot_url_loopback_with_public_wss");
  assert.equal(bad.data.bridgeWssUrl, "wss://srv.example.ts.net:10007/ws");
  assert.equal(typeof bad.data.code, "string");
});

// ================================================================ 3. expectedThreebotOrigin + 4409

test("v0.8.0 pair expectedThreebotOrigin: mismatch closes 4409, burns code, audits threebot_mismatch; correct/absent works", async (t) => {
  const fix = await startBridge(t, { wsThreebotUrl: "https://srv.example.ts.net:10005/" });
  // Correct origin
  const ok = await pairViaWs(fix, { expectedThreebotOrigin: "https://srv.example.ts.net:10005" });
  assert.equal(ok.paired?.type, "paired");
  assert.equal(ok.paired?.threebotUrl, "https://srv.example.ts.net:10005/");
  assert.equal(fix.devices.listDevices().length, 1);
  ok.conn.close();

  // Mismatch: validate code first, burn it, audit and close 4409; no device created.
  const before = fix.devices.listDevices().length;
  const mismatch = await pairViaWs(fix, { expectedThreebotOrigin: "https://evil.example" });
  const closed = mismatch.closed ?? await mismatch.conn.closed;
  assert.equal(closed.code, 4409);
  assert.equal(closed.reason, "threebot_mismatch");
  assert.equal(fix.devices.listDevices().length, before, "mismatch must not create a device");
  const auditAfterMismatch = fix.auditText();
  assert.match(auditAfterMismatch, /"event":"pair\.redeem"/);
  assert.match(auditAfterMismatch, /"detail":"threebot_mismatch"/);
  assert.match(auditAfterMismatch, /"outcome":"denied"/);

  // The code is burned: same code with the correct origin must fail (no oracle reuse).
  const reuse = await pairViaWs(fix, { code: mismatch.code, expectedThreebotOrigin: "https://srv.example.ts.net:10005" });
  const reuseClosed = reuse.closed ?? await reuse.conn.closed;
  assert.equal(reuseClosed.code, CLOSE_CODES.AUTH_FAILED);
  assert.equal(fix.devices.listDevices().length, before);

  // Without the optional field, behavior is unchanged.
  const legacy = await pairViaWs(fix);
  assert.equal(legacy.paired?.type, "paired");
  assert.equal(fix.devices.listDevices().length, before + 1);
  legacy.conn.close();
});

// ================================================================ 4. welcome.features + /health

test("v0.8.0 welcome announces features and /health validates loopback Host, exposes threebotUrl and setupPending (ADA-10)", async (t) => {
  const fix = await startBridge(t, { wsThreebotUrl: "https://srv.example.ts.net:10005/" });
  const healthOk = await fetch(`http://127.0.0.1:${fix.wsPort}/health`);
  assert.equal(healthOk.status, 200);
  const h1: any = await healthOk.json();
  assert.equal(h1.ok, true);
  assert.equal(h1.protocol, 2);
  assert.equal(h1.threebotUrl, "https://srv.example.ts.net:10005/");
  assert.equal(h1.setupPending, true);
  assert.equal(h1.connectedDevices, 0);

  const localhostHealth = await rawHealth(fix.wsPort, `localhost:${fix.wsPort}`);
  assert.equal(localhostHealth.status, 200);
  const ipv6Health = await rawHealth(fix.wsPort, `[::1]:${fix.wsPort}`);
  assert.equal(ipv6Health.status, 200);
  const evil = await rawHealth(fix.wsPort, "evil.example");
  assert.equal(evil.status, 403);
  const wrongPort = await rawHealth(fix.wsPort, "127.0.0.1:9999");
  assert.equal(wrongPort.status, 403);
  assert.match(fix.auditText(), /"event":"ws\.health_rejected"/);

  const paired = await pairViaWs(fix);
  assert.equal(paired.paired?.type, "paired");
  paired.conn.close();
  const h2: any = await (await fetch(`http://127.0.0.1:${fix.wsPort}/health`)).json();
  assert.equal(h2.setupPending, false, "an active (non-revoked) device means setup is no longer pending");

  const { conn, welcome } = await helloConn(fix, paired.paired);
  assert.deepEqual(welcome.features, ["bot.mcpConfig", "pair.expectedThreebot"]);
  assert.equal(welcome.threebotUrl, "https://srv.example.ts.net:10005/");
  conn.close();
});

// ================================================================ 5. bot.mcpConfig success + audit hygiene

test("v0.8.0 bot.mcpConfig success returns exact contract, token verifies in mcp-http, audit has no token/MAC", async (t) => {
  const fix = await startBridge(t, { wsThreebotUrl: "http://127.0.0.1:3780/" });
  const paired = await pairViaWs(fix, { expectedThreebotOrigin: "http://127.0.0.1:3780" });
  assert.equal(paired.paired?.type, "paired");
  paired.conn.close();
  const { conn } = await helloConn(fix, paired.paired, { allowAllBots: true, botsBlocked: ["blocked-bot"] });

  const expectedToken = fix.bots.peekDerivedBotToken("tester");
  assert.equal("token" in expectedToken, true);
  const response = await askMcpConfig(conn, "mcp-1", "tester");
  assert.equal(response.ok, true);
  assert.equal(response.id, "mcp-1");
  assert.equal(response.type, "bot.mcpConfig");
  assert.equal(response.botSlug, "tester");
  assert.equal(response.serverName, "mybrowser");
  assert.equal(response.transport, "http");
  assert.equal(response.mcpUrl, `http://127.0.0.1:${fix.mcpPort}/mcp`);
  assert.equal(response.mcpUrlScope, "bridge-host");
  assert.equal(response.headerName, "Authorization");
  assert.equal(response.headerValue, `Bearer ${("token" in expectedToken ? expectedToken.token : "")}`);
  assert.match(response.headerValue, /^Bearer tbb1\.tester\.[0-9a-f]{64}$/);

  // The disclosed token authenticates against the real loopback MCP listener.
  const token = String(response.headerValue).slice("Bearer ".length);
  const init = await mcpPost(fix.mcpPort, token, { jsonrpc: "2.0", id: 1, method: "initialize" });
  assert.equal(init.status, 200);
  assert.equal(init.data.result.serverInfo.name, "mybrowser");

  // Audit: bots.token_disclosed ok via=device; never the token nor 64 consecutive hex.
  const audit = fix.auditText();
  assert.match(audit, /"event":"bots\.token_disclosed"/);
  assert.match(audit, /"detail":"via=device"/);
  assert.match(audit, /"outcome":"ok"/);
  assert.equal(audit.includes("tbb1."), false, "audit must never contain tbb1.");
  assert.equal(audit.includes(token), false, "audit must never contain the token");
  assert.equal(/[0-9a-f]{64}/.test(audit), false, "audit must never contain a 64-hex token/MAC");
  conn.close();
});

// ================================================================ 6. bot.mcpConfig error paths + order

test("v0.8.0 bot.mcpConfig: exact error codes, check order and ADA-07 revoked bot never reactivated", async (t) => {
  let fakeNow = 10_000_000;
  const fix = await startBridge(t, { wsThreebotUrl: "https://srv.example.ts.net:10005/", now: () => fakeNow });
  const paired = await pairViaWs(fix, { expectedThreebotOrigin: "https://srv.example.ts.net:10005" });
  paired.conn.close();

  // Pre-derive a token for ada, then revoke via bots.disable (same as admin disable).
  const adaBefore = fix.bots.deriveBotToken("ada");
  fix.bots.disable("ada");
  fix.bots.disable("blocked-bot"); // revoked AND blocked: step 3 must win over step 5.

  const { conn, welcome } = await helloConn(fix, paired.paired, { allowAllBots: true, botsBlocked: ["blocked-bot"] });
  assert.deepEqual(welcome.features, [...BRIDGE_FEATURES]);

  // 2. Invalid slugs (strict regex, no traversal).
  for (const [i, slug] of ["../x", ".", "..", "bad slug", "a".repeat(65), "", 123, null].entries()) {
    const res = await askMcpConfig(conn, `bad-${i}`, slug);
    assert.equal(res.ok, false, `slug ${String(slug)}`);
    assert.equal(res.error.code, "invalid_arguments");
    assert.equal(res.error.retryable, false);
  }

  // 3. Blocked on device (wins over revoked for blocked-bot, proving order 3 before 5).
  const blocked = await askMcpConfig(conn, "blocked-1", "blocked-bot");
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error.code, "bot_not_enabled");
  assert.equal(blocked.error.retryable, false);

  // 5. Revoked bot -> bot_revoked, never reactivated (ADA-07 regression).
  const revoked1 = await askMcpConfig(conn, "revoked-1", "ada");
  assert.equal(revoked1.ok, false);
  assert.equal(revoked1.error.code, "bot_revoked");
  assert.equal(revoked1.error.retryable, false);
  assert.deepEqual(fix.bots.peekDerivedBotToken("ada"), { revoked: true });
  assert.equal(fix.bots.verifyDerivedBotToken(adaBefore.token), null);
  const revoked2 = await askMcpConfig(conn, "revoked-2", "ada");
  assert.equal(revoked2.ok, false);
  assert.equal(revoked2.error.code, "bot_revoked");
  assert.deepEqual(fix.bots.peekDerivedBotToken("ada"), { revoked: true }, "WS path must never reactivate a revoked bot");
  assert.equal(fix.bots.list().some((b) => b.botSlug === "ada"), false);

  // Audit for denied paths: outcome denied + reason, no token/MAC.
  const auditDenied = fix.auditText();
  assert.match(auditDenied, /"event":"bots\.token_disclosed","deviceId":"[^"]+","botSlug":"ada","outcome":"denied","detail":"bot_revoked"/);
  assert.equal(auditDenied.includes("tbb1."), false);
  assert.equal(/[0-9a-f]{64}/.test(auditDenied), false, auditDenied);

  // A valid bot still works after failures.
  const ok = await askMcpConfig(conn, "ok-1", "tester");
  assert.equal(ok.ok, true);

  // 1. Missing browser scope -> scope_missing (fresh read from registry).
  fix.devices.revokeScope(paired.paired.deviceId, "browser");
  const noScope = await askMcpConfig(conn, "scope-1", "tester");
  assert.equal(noScope.ok, false);
  assert.equal(noScope.error.code, "scope_missing");
  assert.equal(noScope.error.retryable, false);
  // Restore scope: device allowed again.
  fix.devices.grantScope(paired.paired.deviceId, "browser");
  const restored = await askMcpConfig(conn, "scope-2", "tester");
  assert.equal(restored.ok, true);

  // 4. Registry without derived-token support -> operation_not_allowed.
  const noDerived = await startBridge(t, {
    wsThreebotUrl: "https://srv.example.ts.net:10005/",
    bots: { list: () => [], enable: () => ({ botSlug: "x", token: "t" }), disable: () => false },
    wsBots: { list: () => [], enable: () => ({ botSlug: "x", token: "t" }), disable: () => false },
  });
  const p2 = await pairViaWs(noDerived, { expectedThreebotOrigin: "https://srv.example.ts.net:10005" });
  p2.conn.close();
  const h2 = await helloConn(noDerived, p2.paired);
  const notAllowed = await askMcpConfig(h2.conn, "nod-1", "tester");
  assert.equal(notAllowed.ok, false);
  assert.equal(notAllowed.error.code, "operation_not_allowed");
  assert.equal(notAllowed.error.retryable, false);
  h2.conn.close();

  // Explicit CLI path keeps its reactivation semantics (deriveBotToken).
  assert.equal("token" in fix.bots.deriveBotToken("ada"), true);
  assert.equal("token" in fix.bots.peekDerivedBotToken("ada"), true);
  conn.close();
});

// ================================================================ 7. rate limit 5/min and 30/hour

test("v0.8.0 bot.mcpConfig rate limit: 5/min and 30/hour per device with retryAfterMs", async (t) => {
  let fakeNow = 10_000_000;
  const fix = await startBridge(t, { wsThreebotUrl: "https://srv.example.ts.net:10005/", now: () => fakeNow });
  const paired = await pairViaWs(fix, { expectedThreebotOrigin: "https://srv.example.ts.net:10005" });
  paired.conn.close();
  const { conn } = await helloConn(fix, paired.paired);

  for (let i = 0; i < 5; i++) {
    const r = await askMcpConfig(conn, `min-${i}`, "tester");
    assert.equal(r.ok, true, `request ${i} should succeed`);
  }
  const sixth = await askMcpConfig(conn, "min-5", "tester");
  assert.equal(sixth.ok, false);
  assert.equal(sixth.error.code, "rate_limited");
  assert.equal(sixth.error.retryable, true);
  assert.equal(sixth.error.retryAfterMs, 60_000);

  // Per-device: a second paired device is not affected by the first device's minute bucket.
  const second = await pairViaWs(fix, { expectedThreebotOrigin: "https://srv.example.ts.net:10005", deviceName: "Second" });
  second.conn.close();
  const h2 = await helloConn(fix, second.paired);
  const secondOk = await askMcpConfig(h2.conn, "second-1", "tester");
  assert.equal(secondOk.ok, true);
  h2.conn.close();

  // Advance minute by minute: 5 more OK each minute until 30 in the hour.
  let total = 5;
  for (let minute = 1; minute < 6; minute++) {
    fakeNow += 60_001;
    for (let i = 0; i < 5; i++) {
      const r = await askMcpConfig(conn, `m${minute}-${i}`, "tester");
      assert.equal(r.ok, true, `minute ${minute} request ${i}`);
      total += 1;
    }
  }
  assert.equal(total, 30);
  // Move past the minute window but still inside the hour: 30/hour bucket rejects.
  fakeNow += 60_001;
  const hourly = await askMcpConfig(conn, "hour-1", "tester");
  assert.equal(hourly.ok, false);
  assert.equal(hourly.error.code, "rate_limited");
  assert.equal(hourly.error.retryable, true);
  assert.ok(hourly.error.retryAfterMs > 0 && hourly.error.retryAfterMs <= 3_600_000, `retryAfterMs=${hourly.error.retryAfterMs}`);

  // Once the hour passes, requests succeed again.
  fakeNow += 3_600_000;
  const afterHour = await askMcpConfig(conn, "hour-2", "tester");
  assert.equal(afterHour.ok, true);
  conn.close();
});

// ================================================================ 7b. first-start TTY code (15 min, only with zero active devices)

test("v0.8.0 first-start TTY: emits a 15 min tbsetup1 code only when zero active devices exist", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-v08-tty-"));
  t.after(() => { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ } });
  const env = {
    ...process.env,
    THREEBOT_BROWSER_DATA_DIR: tmpDir,
    THREEBOT_BROWSER_ADMIN_SOCK: path.join(tmpDir, "admin.sock"),
    THREEBOT_BROWSER_WS_PORT: "0",
    THREEBOT_BROWSER_MCP_PORT: "0",
    THREEBOT_URL: "http://127.0.0.1:3780/",
    THREEBOT_BROWSER_PUBLIC_WSS_URL: "",
  };
  const spawnTty = () => {
    const child = spawn("script", ["-qefc", `exec ${process.execPath} bridge/main.mts`, "/dev/null"], {
      cwd: ROOT,
      env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d: Buffer) => { out += d.toString(); });
    child.stderr.on("data", (d: Buffer) => { err += d.toString(); });
    return { child, getOut: () => out, getErr: () => err };
  };
  const killTty = async (proc: ReturnType<typeof spawnTty>) => {
    try { process.kill(-proc.child.pid!, "SIGKILL"); } catch { /* already gone */ }
    await sleep(150);
  };

  const nowSec = Math.floor(Date.now() / 1000);
  const first = spawnTty();
  t.after(() => { try { process.kill(-first.child.pid!, "SIGKILL"); } catch { /* ignore */ } });
  let setupLine: string | null = null;
  let startedLine: string | null = null;
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const lines = first.getOut().split(/\r?\n/).map((l) => l.replace(/\r/g, ""));
    startedLine = startedLine ?? lines.find((l) => l.includes("\"event\":\"bridge.started\"")) ?? null;
    setupLine = setupLine ?? lines.find((l) => l.trim().startsWith("tbsetup1."))?.trim() ?? null;
    if (startedLine && setupLine) break;
    if (first.child.exitCode !== null) throw new Error(`bridge TTY exited early: ${first.getOut()} ${first.getErr()}`);
    await sleep(50);
  }
  assert.ok(startedLine, `bridge did not start in TTY: out=${first.getOut()} err=${first.getErr()}`);
  assert.ok(setupLine, `first-start TTY did not emit tbsetup1: out=${first.getOut()});
`);
  const parsed = parseSetupCode(setupLine!);
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.equal(parsed.value.threebotUrl, "http://127.0.0.1:3780/");
    assert.ok(!/^wss:/.test(parsed.value.bridgeWssUrl), "local bridge URL by default");
    assert.ok(Math.abs(parsed.value.exp - (nowSec + 900)) <= 15, `first-start TTL must be 15 min, got ${parsed.value.exp - nowSec}s`);
    const code = parsed.value.code;
    assert.match(first.getOut(), new RegExp(`Short code \\(only if Threebot and the browser are on this same computer\\): ${formatShortCode(code)}`));
    // Pair using that code so an active device exists.
    const wsUrl = String(JSON.parse(startedLine!).wsListen).replace(/^http/, "ws");
    const conn = new WsConn(wsUrl);
    await conn.opened;
    conn.send({ type: "pair", code, deviceName: "TTY-Pair" });
    const pairedMsg = await conn.next();
    assert.equal(pairedMsg.type, "paired");
    conn.close();
  }
  await killTty(first);

  // Restart with an active device: no first-start code must be printed.
  const second = spawnTty();
  t.after(() => { try { process.kill(-second.child.pid!, "SIGKILL"); } catch { /* ignore */ } });
  let secondStarted = false;
  const deadline2 = Date.now() + 15_000;
  while (Date.now() < deadline2 && !secondStarted) {
    secondStarted = second.getOut().split(/\r?\n/).some((l) => l.includes("\"event\":\"bridge.started\""));
    if (second.child.exitCode !== null) throw new Error(`bridge TTY restart exited early: ${second.getOut()} ${second.getErr()}`);
    await sleep(50);
  }
  assert.equal(secondStarted, true);
  await sleep(600);
  assert.equal(/\btbsetup1\./.test(second.getOut()), false, "no first-start code when an active device already exists");
  await killTty(second);
});

// ================================================================ 8. CLI pair (ADA-06 source of truth, 24h default preserved)

test("v0.8.0 cli pair prints bridge-sourced tbsetup1 on an isolated line + short code; TTL default 24h and --ttl 1h", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-v08-cli-"));
  t.after(() => { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ } });
  const env = {
    ...process.env,
    THREEBOT_BROWSER_DATA_DIR: tmpDir,
    THREEBOT_BROWSER_ADMIN_SOCK: path.join(tmpDir, "admin.sock"),
    THREEBOT_BROWSER_WS_PORT: "0",
    THREEBOT_BROWSER_MCP_PORT: "0",
    THREEBOT_URL: "https://cli-server.example.ts.net:10005/",
    THREEBOT_BROWSER_PUBLIC_WSS_URL: "wss://cli-server.example.ts.net:10007/ws",
  };
  const child = spawn(process.execPath, ["bridge/main.mts"], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  let err = "";
  child.stdout.on("data", (d: Buffer) => { out += d.toString(); });
  child.stderr.on("data", (d: Buffer) => { err += d.toString(); });
  t.after(() => { try { child.kill("SIGKILL"); } catch { /* ignore */ } });

  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (out.split("\n").some((line) => line.includes("\"event\":\"bridge.started\""))) break;
    if (child.exitCode !== null) throw new Error(`bridge exited early: ${err}`);
    await sleep(50);
  }
  const startedLine = out.split("\n").find((line) => line.includes("\"event\":\"bridge.started\""));
  assert.ok(startedLine, `bridge did not start: out=${out} err=${err}`);
  assert.equal(/\btbsetup1\./.test(out), false, "non-TTY first start must not print a setup code");

  // CLI runs with a DIFFERENT env (no THREEBOT_URL/PUBLIC_WSS_URL): bridge is the source of truth.
  const cliEnv = {
    ...process.env,
    THREEBOT_BROWSER_DATA_DIR: tmpDir,
    THREEBOT_BROWSER_ADMIN_SOCK: path.join(tmpDir, "admin.sock"),
  };
  const nowSec = Math.floor(Date.now() / 1000);
  const cliOut = execFileSync(process.execPath, ["bridge/cli.mts", "pair"], { cwd: ROOT, env: cliEnv, encoding: "utf8", timeout: 10_000 });
  const lines = cliOut.split(/\r?\n/).filter((l) => l.trim().length > 0);
  assert.ok(lines[0]!.startsWith("tbsetup1."), `first line must be the isolated setup code: ${JSON.stringify(lines[0])}`);
  const parsed = parseSetupCode(lines[0]!);
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.equal(parsed.value.threebotUrl, "https://cli-server.example.ts.net:10005/");
    assert.equal(parsed.value.bridgeWssUrl, "wss://cli-server.example.ts.net:10007/ws");
    assert.ok(Math.abs(parsed.value.exp - (nowSec + 86400)) <= 15, "default pair TTL stays 24h");
    assert.match(cliOut, new RegExp(`Short code \\(only if Threebot and the browser are on this same computer\\): ${formatShortCode(parsed.value.code)}`));
  }
  assert.match(cliOut, /Bridge URL: wss:\/\/cli-server\.example\.ts\.net:10007\/ws/);

  const ttlOut = execFileSync(process.execPath, ["bridge/cli.mts", "pair", "--ttl", "1h"], { cwd: ROOT, env: cliEnv, encoding: "utf8", timeout: 10_000 });
  const ttlLine = ttlOut.split(/\r?\n/)[0]!;
  assert.ok(ttlLine.startsWith("tbsetup1."));
  const ttlParsed = parseSetupCode(ttlLine);
  assert.equal(ttlParsed.ok, true);
  if (ttlParsed.ok) assert.ok(Math.abs(ttlParsed.value.exp - (nowSec + 3600)) <= 15, "--ttl 1h honored");
});

// ================================================================ 9. SW harness: ADA-08 + requestBotMcpConfig guards

test("v0.8.0 SW harness: ADA-08 fixed threebotUrl, explicit confirmation, pair validation, bot.mcpConfig never persisted/logged", () => {
  const harness = path.join(ROOT, "test", "fixtures", "sw-v08-harness.mjs");
  const cases = [
    "welcome_change",
    "pair_mismatch_origin",
    "pair_invalid_url",
    "pair_4409",
    "pair_success",
    "mcp_config",
    "mcp_feature_missing",
  ];
  for (const which of cases) {
    let output = "";
    try {
      output = execFileSync(process.execPath, [harness, ROOT, which], { encoding: "utf8", timeout: 30_000 });
    } catch (err: any) {
      throw new Error(`SW harness ${which} failed:\n${err.stdout ?? ""}\n${err.stderr ?? ""}`);
    }
    assert.match(output, new RegExp(`^SWV08_OK ${which}`, "m"), `${which}: ${output}`);
  }
});

test("v0.8.0 ARGUS-44 regressions: credential origin pinned; origin change/mismatch clears credential and leaves 0 DNR rules", () => {
  const harness = path.join(ROOT, "test", "fixtures", "sw-v08-harness.mjs");
  const cases = [
    "cred_repair_new_bridge",
    "cred_resolve_welcome_change",
    "cred_update_settings",
    "cred_origin_mismatch",
    "cred_migration_legacy",
    "cred_same_origin_keeps",
  ];
  for (const which of cases) {
    let output = "";
    try {
      output = execFileSync(process.execPath, [harness, ROOT, which], { encoding: "utf8", timeout: 30_000 });
    } catch (err: any) {
      throw new Error(`SW harness ${which} failed:\n${err.stdout ?? ""}\n${err.stderr ?? ""}`);
    }
    assert.match(output, new RegExp(`^SWV08_OK ${which}`, "m"), `${which}: ${output}`);
  }
});

test("v0.8.0 ARGUS-45: *.ts.net remote hosts are not treated as familiar; both hosts + reminder stay visible", () => {
  const appSrc = fs.readFileSync(path.join(ROOT, "extension/src/panel/App.tsx"), "utf8");
  const fnStart = appSrc.indexOf("function isFamiliarSetupPair(");
  assert.ok(fnStart >= 0);
  const fnEnd = appSrc.indexOf("function evaluateCodeInput(", fnStart);
  assert.ok(fnEnd > fnStart);
  const familiarFn = appSrc.slice(fnStart, fnEnd).replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  assert.equal(/ts\.net/i.test(familiarFn), false, "ARGUS-45: isFamiliarSetupPair must not trust *.ts.net");
  assert.match(familiarFn, /isLoopbackHost\(th\)\s*&&\s*isLoopbackHost\(bh\)/);
  assert.equal(appSrc.includes("ni de tu tailnet"), false, "warning must not imply *.ts.net belongs to your tailnet");
  assert.equal(appSrc.includes('t("onboarding.pasteOwnCodes")'), true);
  // Both Threebot and bridge hosts are always rendered in the confirmation preview.
  assert.match(appSrc, /\{t\("onboarding\.previewThreebot"\)\}<\/span> <strong>\{hostLabel\(codeState\.threebotUrl\)\}<\/strong>/);
  assert.match(appSrc, /\{t\("onboarding\.previewBridge"\)\}<\/span> <strong>\{hostLabel\(codeState\.bridgeWssUrl\)\}<\/strong>/);
});

test("v0.8.0 static guards: embedBridge message list stays closed and panel never forwards MCP config to the iframe", () => {
  const embedSrc = fs.readFileSync(path.join(ROOT, "extension/src/panel/embedBridge.ts"), "utf8");
  assert.equal(/mcp.?config/i.test(embedSrc), false, "embedBridge must not know about MCP config messages");
  const swSrc = fs.readFileSync(path.join(ROOT, "extension/src/sw/sw.js"), "utf8");
  // onMessageExternal only accepts the Embed v3 credential message.
  const externalBlock = swSrc.slice(swSrc.indexOf("chrome.runtime.onMessageExternal.addListener"));
  const externalHandler = externalBlock.slice(0, externalBlock.indexOf("function ensureWatchdogAlarm"));
  assert.match(externalHandler, /msg\.type !== "threebot:device-credential"/);
  assert.equal(/requestBotMcpConfig|bot\.mcpConfig/.test(externalHandler), false);
  // Panel App never posts MCP config data to the iframe via postToThreebot.
  const appSrc = fs.readFileSync(path.join(ROOT, "extension/src/panel/App.tsx"), "utf8");
  for (const match of appSrc.matchAll(/postToThreebot\([\s\S]*?\}\);/g)) {
    assert.equal(/headerValue|tbb1\.|mcpConfig|mcpUrl/.test(match[0]), false, "MCP data must never be posted to the iframe");
  }
  // Manifest advertises optional wss:// for remote WebSocket DNR (ADA-09) and version 0.9.1.
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "extension/manifest.json"), "utf8"));
  assert.equal(manifest.version, "0.9.1");
  assert.ok(Array.isArray(manifest.optional_host_permissions));
  assert.ok(manifest.optional_host_permissions.includes("https://*/*"));
  assert.ok(manifest.optional_host_permissions.includes("wss://*/*"));
  const rootPkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const extPkg = JSON.parse(fs.readFileSync(path.join(ROOT, "extension/package.json"), "utf8"));
  assert.equal(rootPkg.version, "0.9.1");
  assert.equal(extPkg.version, "0.9.1");
});
