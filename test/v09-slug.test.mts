import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { fileURLToPath } from "node:url";
// @ts-ignore - plain TS module with erasable syntax only, imported by the Node test runner
import { parseThreebotMessage } from "../extension/src/panel/embedBridge.ts";
import { WebSocket } from "../bridge/node_modules/ws/wrapper.mjs";
import { DeviceManager } from "../bridge/core/devices.mts";
import { TaskManager } from "../bridge/core/tasks.mts";
import { ToolExecutor } from "../bridge/core/tools.mts";
import { JsonFileStore } from "../bridge/adapters/store-json.mts";
import { ExtensionWsServer } from "../bridge/adapters/ws-server.mts";
import { LoopbackMcpServer } from "../bridge/adapters/mcp-http.mts";
import { AdminSocketServer, InMemoryBotRegistry, migrateBotSlugStateOnLoad } from "../bridge/adapters/admin-socket.mts";
import { PROTOCOL_VERSION } from "../shared/browser-protocol.mts";
import {
  BOT_SLUG_RE,
  DERIVED_BOT_TOKEN_RE,
  isBotSlug,
  normalizeBotSlugInput,
} from "../shared/bot-slug.mts";
import * as swBotSlug from "../extension/src/sw/bot-slug.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TEST_ORIGIN = "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------- T-01..T-03

test("T-01 isBotSlug accepts canonical lowercase slugs and rejects uppercase/traversal/too-long", () => {
  for (const slug of ["max", "tester", "a", "a.b_c-d", "a".repeat(64)]) {
    assert.equal(isBotSlug(slug), true, slug);
  }
  for (const slug of ["Tester", "TESTER", ".", "..", "-a", "a".repeat(65), "", null, undefined, 123, "bad slug", "a/b"]) {
    assert.equal(isBotSlug(slug), false, String(slug));
  }
  assert.equal(BOT_SLUG_RE.test("Tester"), false);
});

test("T-02 normalizeBotSlugInput trims/lowercases human input and rejects invalid", () => {
  assert.equal(normalizeBotSlugInput(" Tester "), "tester");
  assert.equal(normalizeBotSlugInput("İ"), null);
  assert.equal(normalizeBotSlugInput("../x"), null);
  assert.equal(normalizeBotSlugInput(""), null);
  assert.equal(normalizeBotSlugInput("a".repeat(65)), null);
  assert.equal(normalizeBotSlugInput("max"), "max");
});

test("T-03 DERIVED_BOT_TOKEN_RE rejects uppercase slug and uppercase MAC", () => {
  const mac = "a".repeat(64);
  assert.equal(DERIVED_BOT_TOKEN_RE.test(`tbb1.tester.${mac}`), true);
  assert.equal(DERIVED_BOT_TOKEN_RE.test(`tbb1.Tester.${mac}`), false);
  assert.equal(DERIVED_BOT_TOKEN_RE.test(`tbb1.tester.${mac.toUpperCase()}`), false);
  assert.equal(DERIVED_BOT_TOKEN_RE.test(`tbb1..${mac}`), false);
});

test("v0.9.0 SW bot-slug mirror matches shared module outputs (parity)", () => {
  const samples: unknown[] = ["max", "tester", "a", "a.b_c-d", "a".repeat(64), "Tester", "TESTER", ".", "..", "-a", "a".repeat(65), "", " Tester ", "İ", "../x", null];
  for (const sample of samples) {
    assert.equal((swBotSlug as any).isBotSlug(sample), isBotSlug(sample), `isBotSlug(${String(sample)})`);
    assert.equal((swBotSlug as any).normalizeBotSlugInput(sample), normalizeBotSlugInput(sample), `normalize(${String(sample)})`);
  }
  const tokens = ["tbb1.tester." + "a".repeat(64), "tbb1.Tester." + "a".repeat(64), "tbb1.tester." + "A".repeat(64)];
  for (const token of tokens) {
    assert.equal((swBotSlug as any).DERIVED_BOT_TOKEN_RE.test(token), DERIVED_BOT_TOKEN_RE.test(token));
  }
  for (const file of ["shared/bot-slug.mts", "extension/src/sw/bot-slug.js"]) {
    const src = fs.readFileSync(path.join(ROOT, file), "utf8");
    assert.equal(/\/\^\[a-z0-9\]\[a-z0-9\._-\]\{0,63\}\$\/i/.test(src), false, `${file} must not use /i`);
  }
});

// ---------------------------------------------------------------- bridge fixture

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

class WsConn {
  ws: WebSocket;
  private queue: any[] = [];
  private waiters: Array<(m: any) => void> = [];
  opened: Promise<void>;
  closed: Promise<{ code: number; reason: string }>;
  constructor(url: string) {
    this.ws = new WebSocket(url, { headers: { Origin: TEST_ORIGIN } });
    this.ws.on("message", (buf: Buffer) => {
      const msg = JSON.parse(buf.toString("utf8"));
      const waiter = this.waiters.shift();
      if (waiter) waiter(msg); else this.queue.push(msg);
    });
    this.opened = new Promise((resolve, reject) => {
      this.ws.once("open", () => resolve());
      this.ws.once("error", reject);
    });
    this.closed = new Promise((resolve) => this.ws.on("close", (code, reason) => resolve({ code, reason: reason.toString() })));
  }
  send(payload: Record<string, unknown>): void { this.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, ...payload })); }
  next(timeoutMs = 3000): Promise<any> {
    const queued = this.queue.shift();
    if (queued) return Promise.resolve(queued);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timeout waiting for WS message")), timeoutMs);
      this.waiters.push((m) => { clearTimeout(timer); resolve(m); });
    });
  }
  close(): void { try { this.ws.close(); } catch { /* ignore */ } }
}

interface Fixture {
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
  auditText: () => string;
}

async function startFixture(t: { after: (fn: () => void | Promise<void>) => void }, opts: { onShared?: (msg: any) => void } = {}): Promise<Fixture> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-v09-slug-"));
  t.after(() => { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ } });
  const store = new JsonFileStore(tmpDir);
  const devices = new DeviceManager({ onChange: () => store.saveDevices(devices.listDevices()) });
  const tasks = new TaskManager();
  const bots = new InMemoryBotRegistry([], (list) => store.saveBots(list));
  const wsServer = new ExtensionWsServer({
    host: "127.0.0.1", port: 0, threebotUrl: "http://127.0.0.1:3780/", devices, tasks, store, bots,
    helloTimeoutMs: 300,
  });
  const stubHands = {
    snapshot: async (gated: { taskId: string; botSlug: string }) => ({
      ok: true as const,
      payload: { taskId: gated.taskId, snapshotId: "snap1", url: "https://example.com/", title: "T", untrusted: true, ariaTree: "- button [ref=e1]", pendingDialog: null },
    }),
    act: async () => ({ ok: true as const, payload: { ok: true } }),
    screenshot: async () => ({ ok: true as const, payload: { host: "example.com" }, imageBase64: "iVBORw0KGgo=", imageMimeType: "image/png" as const }),
    closeTask: async () => {},
  };
  const tools = new ToolExecutor({ tasks, wsServer, devices, store, hands: stubHands });
  const mcpServer = new LoopbackMcpServer({ port: 0, bots, tools, store });
  const adminServer = new AdminSocketServer({
    socketPath: path.join(tmpDir, "admin.sock"), devices, tasks, wsServer, bots, store,
    threebotUrl: "http://127.0.0.1:3780/",
  });
  const { port: wsPort } = await wsServer.listen();
  const { port: mcpPort } = await mcpServer.listen();
  const { socketPath } = await adminServer.listen();
  t.after(async () => {
    try { await wsServer.close(); } catch { /* ignore */ }
    try { await mcpServer.close(); } catch { /* ignore */ }
    try { await adminServer.close(); } catch { /* ignore */ }
  });
  const fixture: Fixture = {
    tmpDir, store, devices, tasks, bots, wsServer, mcpServer, adminServer, wsPort, mcpPort, socketPath,
    auditText: () => (fs.existsSync(path.join(tmpDir, "audit.jsonl")) ? fs.readFileSync(path.join(tmpDir, "audit.jsonl"), "utf8") : ""),
  };
  const originalHandle = (wsServer as any).handleBotMcpConfig;
  void originalHandle;
  const origRequest = wsServer.request.bind(wsServer);
  wsServer.request = async (deviceId, type, payload, timeoutMs) => {
    if (type === "task.createShared" && opts.onShared) opts.onShared(payload);
    return origRequest(deviceId, type, payload, timeoutMs);
  };
  return fixture;
}

async function pairAndHello(fix: Fixture, helloOpts: { allowAllBots?: boolean; botsEnabled?: string[]; botsBlocked?: string[] } = {}) {
  const { code } = fix.devices.createPairingCode(undefined, ["browser"]);
  const pair = new WsConn(`ws://127.0.0.1:${fix.wsPort}/ws`);
  await pair.opened;
  pair.send({ type: "pair", code, deviceName: "SlugTest" });
  const paired = await pair.next();
  assert.equal(paired.type, "paired");
  pair.close();
  const conn = new WsConn(`ws://127.0.0.1:${fix.wsPort}/ws`);
  await conn.opened;
  conn.send({
    type: "hello", protocol: PROTOCOL_VERSION, deviceId: paired.deviceId, token: paired.token, extVersion: "0.9.0",
    allowAllBots: helloOpts.allowAllBots ?? true,
    botsEnabled: helloOpts.botsEnabled ?? [],
    botsBlocked: helloOpts.botsBlocked ?? [],
    tasks: [],
  });
  const welcome = await conn.next();
  assert.equal(welcome.type, "welcome");
  return { conn, paired, welcome };
}

async function askMcpConfig(conn: WsConn, id: string, botSlug: unknown): Promise<any> {
  conn.send({ type: "bot.mcpConfig", id, botSlug });
  for (;;) {
    const msg = await conn.next();
    if (msg.type === "bot.mcpConfig" && msg.id === id) return msg;
  }
}

// ---------------------------------------------------------------- T-04..T-08

test("T-04 bot.mcpConfig rejects Tester (invalid_arguments); tester works and its token verifies in mcp-http", async (t) => {
  const fix = await startFixture(t);
  const { conn } = await pairAndHello(fix);
  const bad = await askMcpConfig(conn, "bad-1", "Tester");
  assert.equal(bad.ok, false);
  assert.equal(bad.error.code, "invalid_arguments");
  const ok = await askMcpConfig(conn, "ok-1", "tester");
  assert.equal(ok.ok, true);
  assert.equal(ok.botSlug, "tester");
  assert.match(ok.headerValue, /^Bearer tbb1\.tester\.[0-9a-f]{64}$/);
  const token = String(ok.headerValue).slice("Bearer ".length);
  const init = await mcpPost(fix.mcpPort, token, { jsonrpc: "2.0", id: 1, method: "initialize" });
  assert.equal(init.status, 200);
  assert.equal(init.data.result.serverInfo.name, "mybrowser");
  // Uppercase token form never verifies.
  const upper = await mcpPost(fix.mcpPort, token.replace("tbb1.tester.", "tbb1.Tester."), { jsonrpc: "2.0", id: 2, method: "initialize" });
  assert.equal(upper.status, 401);
  conn.close();
});

test("T-05 task.sharedCreated rejects bot Tester; tester task lets mybrowser_snapshot with tester token run (no no_task)", async (t) => {
  const fix = await startFixture(t);
  const { conn, paired } = await pairAndHello(fix, { allowAllBots: true });
  conn.send({ type: "task.sharedCreated", id: "sc-bad", taskId: `tsk_${"a".repeat(32)}`, bot: "Tester", tabId: 5, origin: "https://example.com", clientMessageId: "c-bad" });
  const bad = await conn.next();
  assert.equal(bad.type, "task.sharedCreated");
  assert.equal(bad.ok, false);
  assert.equal(bad.error.code, "invalid_arguments");
  const taskId = `tsk_${"b".repeat(32)}`;
  conn.send({ type: "task.sharedCreated", id: "sc-ok", taskId, bot: "tester", tabId: 5, origin: "https://example.com", clientMessageId: "c-ok" });
  const ok = await conn.next();
  assert.equal(ok.ok, true);
  assert.equal(ok.taskId, taskId);
  assert.equal(fix.tasks.get(taskId)?.botSlug, "tester");
  const token = fix.bots.peekDerivedBotToken("tester");
  assert.ok("token" in token);
  const snap = await mcpPost(fix.mcpPort, "token" in token ? token.token : "", {
    jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "mybrowser_snapshot", arguments: { task: taskId } },
  });
  assert.equal(snap.status, 200);
  const payload = JSON.parse(snap.data.result.content[0].text);
  assert.equal(payload.snapshotId, "snap1");
  assert.equal(payload.code, undefined);
  assert.equal(payload.error, undefined);
  conn.close();
  void paired;
});

test("T-06 hello normalizes botsBlocked (Tester blocks tester) and drops non-canonical botsEnabled", async (t) => {
  const fix = await startFixture(t);
  const first = await pairAndHello(fix, { allowAllBots: true, botsBlocked: ["Tester"] });
  assert.deepEqual(first.welcome.botsBlocked, ["tester"]);
  assert.equal(fix.wsServer.isBotAllowedOnDevice(first.paired.deviceId, "tester"), false);
  first.conn.close();

  const second = await pairAndHello(fix, { allowAllBots: false, botsEnabled: ["Tester", "tester"], botsBlocked: ["Tester"] });
  assert.deepEqual(second.welcome.botsEnabled, ["tester"]);
  assert.deepEqual(second.welcome.botsBlocked, ["tester"]);
  assert.equal(fix.wsServer.isBotAllowedOnDevice(second.paired.deviceId, "tester"), false, "blocked wins over enabled");
  second.conn.close();

  const third = await pairAndHello(fix, { allowAllBots: false, botsEnabled: ["Tester"], botsBlocked: [] });
  assert.deepEqual(third.welcome.botsEnabled, []);
  assert.equal(fix.wsServer.isBotAllowedOnDevice(third.paired.deviceId, "tester"), false, "uppercase entry is discarded fail-closed");
  third.conn.close();
});

test("T-07 load migration normalizes revoked slugs, removes uppercase bot records, audits and is idempotent", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-v09-mig-"));
  try {
    const store = new JsonFileStore(tmpDir);
    store.saveMcpMasterSecret("a".repeat(64), ["Tester", "tester", "../x", "MAX"]);
    store.saveBots([
      { botSlug: "Tester", tokenHash: "b".repeat(64), createdAt: 1 },
      { botSlug: "max", tokenHash: "c".repeat(64), createdAt: 2 },
    ]);
    const first = migrateBotSlugStateOnLoad(store, store.loadBots(), "a".repeat(64), ["Tester", "tester", "../x", "MAX"]);
    assert.equal(first.migrated, true);
    assert.deepEqual(first.revokedSlugs, ["tester", "max"]);
    assert.deepEqual(first.bots.map((b) => b.botSlug), ["max"]);
    const savedSecret = store.loadOrCreateMcpMasterSecret();
    assert.deepEqual(savedSecret.revokedSlugs, ["tester", "max"]);
    assert.deepEqual(store.loadBots().map((b) => b.botSlug), ["max"]);
    const audit = fs.readFileSync(path.join(tmpDir, "audit.jsonl"), "utf8");
    assert.match(audit, /"event":"bots\.slug_migrated"/);
    assert.equal(audit.includes('"botSlug":"Tester"'), true, "removed record audit identifies the rejected slug");
    const auditLines = audit.trim().split("\n").length;

    // Second load is a no-op: no new audit lines, lists remain canonical.
    const second = migrateBotSlugStateOnLoad(store, store.loadBots(), "a".repeat(64), savedSecret.revokedSlugs);
    assert.equal(second.migrated, false);
    assert.equal(fs.readFileSync(path.join(tmpDir, "audit.jsonl"), "utf8").trim().split("\n").length, auditLines);
    // Revoked names stay revoked in registry (max was also normalized from MAX).
    const registry = new InMemoryBotRegistry([], undefined, "a".repeat(64), undefined, first.revokedSlugs);
    assert.deepEqual(registry.peekDerivedBotToken("tester"), { revoked: true });
    assert.deepEqual(registry.peekDerivedBotToken("max"), { revoked: true });
    const live = new InMemoryBotRegistry([], undefined, "a".repeat(64), undefined, ["Tester"]);
    const token = live.peekDerivedBotToken("tester");
    assert.equal("revoked" in token, true, "legacy uppercase revocation normalized fail-closed");
    assert.equal(live.verifyDerivedBotToken(`tbb1.tester.${"0".repeat(64)}`), null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("T-08 admin /bots/disable normalizes Tester to tester; traversal 400; /bots/enable rejects 65 chars", async (t) => {
  const fix = await startFixture(t);
  const enabled = await adminRequest(fix.socketPath, "POST", "/bots/enable", { botSlug: "tester" });
  assert.equal(enabled.status, 200);
  const disable = await adminRequest(fix.socketPath, "POST", "/bots/disable", { botSlug: "Tester" });
  assert.equal(disable.status, 200);
  assert.equal(disable.data.botSlug, "tester");
  assert.deepEqual(fix.bots.peekDerivedBotToken("tester"), { revoked: true });
  const traversal = await adminRequest(fix.socketPath, "POST", "/bots/disable", { botSlug: "../x" });
  assert.equal(traversal.status, 400);
  const tooLong = await adminRequest(fix.socketPath, "POST", "/bots/enable", { botSlug: "a".repeat(65) });
  assert.equal(tooLong.status, 400);
  const uppercaseEnable = await adminRequest(fix.socketPath, "POST", "/bots/enable", { botSlug: "Tester" });
  assert.equal(uppercaseEnable.status, 400);
  const tokenUppercase = await adminRequest(fix.socketPath, "POST", "/bots/token", { botSlug: "Tester" });
  assert.equal(tokenUppercase.status, 400);
});

test("v0.9.0 embedBridge discards non-canonical bot slugs as bot:null (ADA-13)", () => {
  const bad = parseThreebotMessage({ v: 1, type: "threebot:context", bot: { slug: "Tester", name: "Tester", color: null }, threadId: null, mcp: "missing" });
  const good = parseThreebotMessage({ v: 1, type: "threebot:context", bot: { slug: "tester", name: "Tester", color: null }, threadId: null, mcp: "missing" });
  assert.equal(bad?.type, "threebot:context");
  assert.equal(bad && bad.type === "threebot:context" ? bad.bot : undefined, null);
  assert.equal(good && good.type === "threebot:context" ? good.bot?.slug : undefined, "tester");
});
