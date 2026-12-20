import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WebSocket } from "../bridge/node_modules/ws/wrapper.mjs";
import {
  CLOSE_CODES,
  PROTOCOL_VERSION,
  isBlockedUrl,
  sanitizeUntrustedTitle,
} from "../shared/browser-protocol.mts";
import { DeviceManager, PAIRING_MAX_ATTEMPTS } from "../bridge/core/devices.mts";
import { TaskManager } from "../bridge/core/tasks.mts";
import { ToolExecutor } from "../bridge/core/tools.mts";
import { JsonFileStore } from "../bridge/adapters/store-json.mts";
import { ExtensionWsServer } from "../bridge/adapters/ws-server.mts";
import { LoopbackMcpServer } from "../bridge/adapters/mcp-http.mts";
import { AdminSocketServer, InMemoryBotRegistry } from "../bridge/adapters/admin-socket.mts";
import http from "node:http";

const TEST_ORIGIN = "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const OTHER_ORIGIN = "chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

test("protocol helpers enforce denylist and title sanitization", () => {
  assert.equal(isBlockedUrl("chrome://extensions"), true);
  assert.equal(isBlockedUrl("brave://settings"), true);
  assert.equal(isBlockedUrl("file:///etc/passwd"), true);
  assert.equal(isBlockedUrl("https://bank.example.com/login", ["bank.example.com"]), true);
  assert.equal(isBlockedUrl("https://sub.bank.example.com/", ["bank.example.com"]), true);
  assert.equal(isBlockedUrl("https://example.com/docs", ["bank.example.com"]), false);
  assert.equal(sanitizeUntrustedTitle("Hello\nWorld\t" + "x".repeat(100)).length, 80);
});

test("DeviceManager burns pairing code after 5 failed attempts and binds origin", () => {
  const dm = new DeviceManager();
  const { code } = dm.createPairingCode();

  for (let i = 0; i < PAIRING_MAX_ATTEMPTS - 1; i++) {
    const r = dm.redeemPairingCode({ code: "WRONG00000", origin: TEST_ORIGIN, deviceName: "Brave" });
    assert.equal(r.ok, false);
  }
  const burned = dm.redeemPairingCode({ code: "WRONG00000", origin: TEST_ORIGIN, deviceName: "Brave" });
  assert.deepEqual(burned, { ok: false, reason: "burned" });

  const afterBurn = dm.redeemPairingCode({ code, origin: TEST_ORIGIN, deviceName: "Brave" });
  assert.equal(afterBurn.ok, false);

  const fresh = dm.createPairingCode();
  const paired = dm.redeemPairingCode({ code: fresh.code, origin: TEST_ORIGIN, deviceName: "Brave" });
  assert.equal(paired.ok, true);
  if (paired.ok) {
    assert.deepEqual(dm.verifyHello({ deviceId: paired.device.deviceId, token: paired.token, origin: OTHER_ORIGIN }), {
      ok: false,
      reason: "origin_mismatch",
    });
    assert.equal(dm.verifyHello({ deviceId: paired.device.deviceId, token: paired.token, origin: TEST_ORIGIN }).ok, true);
  }
});

function adminRequest(socketPath: string, method: string, route: string, body?: unknown): Promise<{ status: number; data: any }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? "" : JSON.stringify(body);
    const req = http.request(
      { socketPath, path: route, method, headers: payload ? { "content-type": "application/json" } : {} },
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

test("E2E bridge v2: WS auth, admin unix socket, MCP guards, mybrowser_status without handles", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "threebot-browser-test-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const store = new JsonFileStore(tmpDir);
  const devices = new DeviceManager({ onChange: () => store.saveDevices(devices.listDevices()) });
  const tasks = new TaskManager();
  const bots = new InMemoryBotRegistry([], (list) => store.saveBots(list));
  const mcpSeenAt = new Map<string, number>();
  const wsServer = new ExtensionWsServer({
    port: 0,
    threebotUrl: "https://example.ts.net:10005/",
    devices,
    tasks,
    store,
    mcpSeenAt,
    helloTimeoutMs: 250,
  });
  const tools = new ToolExecutor({ tasks, wsServer, store });
  const mcpServer = new LoopbackMcpServer({
    port: 0, bots, tools, store, mcpSeenAt,
    onMcpSeen: () => wsServer.pushMcpSeen(),
  });
  const adminServer = new AdminSocketServer({
    socketPath: path.join(tmpDir, "admin.sock"),
    devices,
    tasks,
    wsServer,
    bots,
    store,
  });

  const { port: wsPort } = await wsServer.listen();
  const { port: mcpPort } = await mcpServer.listen();
  const { socketPath } = await adminServer.listen();
  t.after(async () => {
    await wsServer.close();
    await mcpServer.close();
    await adminServer.close();
  });
  assert.equal(fs.statSync(socketPath).mode & 0o777, 0o600);

  // Admin over the Unix socket: pair (browser scope, 24h default TTL), enable a bot.
  const badTtl = await adminRequest(socketPath, "POST", "/pair", { ttl: "31d" });
  assert.equal(badTtl.status, 400);
  const pairRes = await adminRequest(socketPath, "POST", "/pair", { scopes: ["browser"], ttl: "24h" });
  assert.equal(pairRes.status, 200);
  assert.deepEqual(pairRes.data.scopes, ["browser"]);
  assert.equal(pairRes.data.ttlMs, 24 * 60 * 60 * 1000);
  const enableRes = await adminRequest(socketPath, "POST", "/bots/enable", { botSlug: "max" });
  assert.equal(enableRes.status, 200);
  const botToken = enableRes.data.token as string;
  assert.ok(botToken);

  // HTTP /admin/* on the MCP listener is gone.
  const httpAdmin = await fetch(`http://127.0.0.1:${mcpPort}/admin/status`);
  assert.equal(httpAdmin.status, 404);
  const httpAdminPair = await fetch(`http://127.0.0.1:${mcpPort}/admin/pair`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  assert.equal(httpAdminPair.status, 404);

  // Non-extension origin rejected on upgrade.
  await assert.rejects(
    () =>
      new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${wsPort}/ws`, { headers: { Origin: "https://evil.example" } });
        ws.on("open", () => resolve());
        ws.on("error", reject);
      }),
  );

  // Missing hello times out with 4401.
  const closeCode = await new Promise<number>((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${wsPort}/ws`, { headers: { Origin: TEST_ORIGIN } });
    ws.on("close", (code) => resolve(code));
  });
  assert.equal(closeCode, CLOSE_CODES.AUTH_FAILED);

  // Pair over WS with the admin-issued code, then hello with device.bots.
  const extWs = new WebSocket(`ws://127.0.0.1:${wsPort}/ws`, { headers: { Origin: TEST_ORIGIN } });
  const queue: any[] = [];
  const waiters: Array<(m: any) => void> = [];
  extWs.on("message", (buf) => {
    const msg = JSON.parse(buf.toString("utf8"));
    const waiter = waiters.shift();
    if (waiter) waiter(msg);
    else queue.push(msg);
  });
  const nextMsg = () => new Promise<any>((resolve) => {
    const queued = queue.shift();
    if (queued) resolve(queued);
    else waiters.push(resolve);
  });
  await new Promise<void>((resolve) => extWs.once("open", () => resolve()));

  extWs.send(JSON.stringify({ v: PROTOCOL_VERSION, type: "pair", code: pairRes.data.code, deviceName: "Brave-Win", extVersion: "0.2.0" }));
  const paired = await nextMsg();
  assert.equal(paired.type, "paired");
  assert.deepEqual(paired.scopes, ["browser"]);
  assert.ok(paired.deviceId && paired.token);

  // Real extensions pair on a throwaway socket, then hello on a fresh one.
  extWs.close();
  await new Promise((resolve) => setTimeout(resolve, 50));
  const helloWs = new WebSocket(`ws://127.0.0.1:${wsPort}/ws`, { headers: { Origin: TEST_ORIGIN } });
  const helloQueue: any[] = [];
  const helloWaiters: Array<(m: any) => void> = [];
  helloWs.on("message", (buf) => {
    const msg = JSON.parse(buf.toString("utf8"));
    const waiter = helloWaiters.shift();
    if (waiter) waiter(msg);
    else helloQueue.push(msg);
  });
  const nextHello = () => new Promise<any>((resolve) => {
    const queued = helloQueue.shift();
    if (queued) resolve(queued);
    else helloWaiters.push(resolve);
  });
  await new Promise<void>((resolve) => helloWs.once("open", () => resolve()));

  helloWs.send(JSON.stringify({
    v: PROTOCOL_VERSION, type: "hello", protocol: PROTOCOL_VERSION,
    deviceId: paired.deviceId, token: paired.token, extVersion: "0.2.0",
    botsEnabled: ["max"], tasks: [],
  }));
  const welcome = await nextHello();
  assert.equal(welcome.type, "welcome");
  assert.deepEqual(welcome.scopes, ["browser"]);
  assert.deepEqual(welcome.botsEnabled, ["max"]);
  assert.deepEqual(welcome.mcpSeenAt, {});

  // MCP guards: bad Host, Origin present, wrong content-type, proxy header all 403.
  const badHostStatus = await new Promise<number>((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1", port: mcpPort, path: "/mcp", method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${botToken}`, host: "evil.example" },
      },
      (res) => { res.resume(); res.on("end", () => resolve(res.statusCode ?? 0)); },
    );
    req.on("error", reject);
    req.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }));
  });
  assert.equal(badHostStatus, 403);

  const withOrigin = await fetch(`http://127.0.0.1:${mcpPort}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${botToken}`, origin: "https://evil.example" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  assert.equal(withOrigin.status, 403);

  const wrongCt = await fetch(`http://127.0.0.1:${mcpPort}/mcp`, {
    method: "POST",
    headers: { "content-type": "text/plain", authorization: `Bearer ${botToken}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  assert.equal(wrongCt.status, 403);

  const proxyRes = await fetch(`http://127.0.0.1:${mcpPort}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${botToken}`, "x-forwarded-for": "10.0.0.1" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  assert.equal(proxyRes.status, 403);

  const unauthRes = await fetch(`http://127.0.0.1:${mcpPort}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer wrong" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  assert.equal(unauthRes.status, 401);

  // Valid mybrowser_status: enabledHere true, count only, no handles.
  const statusRes = await fetch(`http://127.0.0.1:${mcpPort}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${botToken}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "mybrowser_status", arguments: {} } }),
  });
  assert.equal(statusRes.status, 200);
  const statusJson = await statusRes.json();
  const statusPayload = JSON.parse(statusJson.result.content[0].text);
  assert.equal(statusPayload.device, "online");
  assert.equal(statusPayload.enabledHere, true);
  assert.equal(statusPayload.activeTasks, 0);
  assert.equal(JSON.stringify(statusPayload).includes("tsk_"), false);

  // The authenticated MCP call above recorded mcpSeenAt and pushed it to the extension.
  assert.ok(mcpServer.mcpSeenAtFor("max"));
  const seenPush = await nextHello();
  assert.equal(seenPush.type, "device.bots");
  assert.equal(typeof seenPush.mcpSeenAt.max, "number");

  // Embed v3: extension-reported shared task registers idempotently by clientMessageId.
  const sharedTaskId = `tsk_${"c".repeat(32)}`;
  const sendShared = (bot: string) => {
    helloWs.send(JSON.stringify({
      v: PROTOCOL_VERSION, type: "task.sharedCreated", id: "sc-1",
      taskId: sharedTaskId, bot, tabId: 77, origin: "https://example.com", clientMessageId: "cm-1",
    }));
    return nextHello();
  };
  const ack1 = await sendShared("max");
  assert.equal(ack1.ok, true);
  assert.equal(ack1.taskId, sharedTaskId);
  assert.equal(tasks.get(sharedTaskId)?.botSlug, "max");
  const ack2 = await sendShared("max");
  assert.equal(ack2.ok, true);
  assert.equal(ack2.reused, true, "same clientMessageId reuses the bridge record");
  const ack3 = await sendShared("ada");
  assert.equal(ack3.ok, false);
  assert.equal(ack3.error.code, "bot_not_enabled", "only bots enabled on this browser may be reported");

  // The retired chat scope cannot be granted or revoked; browser revocation cuts control.
  const badRevoke = await adminRequest(socketPath, "POST", "/devices/revoke", { deviceId: paired.deviceId, scope: "chat" });
  assert.equal(badRevoke.status, 400);
  const revokeRes = await adminRequest(socketPath, "POST", "/devices/revoke", { deviceId: paired.deviceId, scope: "browser" });
  assert.equal(revokeRes.status, 200);
  assert.deepEqual(revokeRes.data.scopes, []);
  assert.equal(tasks.get(sharedTaskId)?.state, "ended");

  helloWs.close();
});
