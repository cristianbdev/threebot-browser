import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WebSocket } from "../bridge/node_modules/ws/wrapper.mjs";
import {
  CLOSE_CODES,
  isBlockedUrl,
  PROTOCOL_VERSION,
  sanitizeUntrustedTitle,
} from "../shared/browser-protocol.mts";
import { DeviceManager, PAIRING_MAX_ATTEMPTS } from "../bridge/core/devices.mts";
import { LeaseManager } from "../bridge/core/leases.mts";
import { JsonFileStore } from "../bridge/adapters/store-json.mts";
import { ExtensionWsServer } from "../bridge/adapters/ws-server.mts";
import { LoopbackMcpServer } from "../bridge/adapters/mcp-http.mts";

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

test("LeaseManager enforces read/act, approvedOrigins gate, epoch monotonicity, and revocation supremacy", () => {
  let now = 1_000_000;
  const mgr = new LeaseManager({ now: () => now });

  const l = mgr.grant({
    deviceId: "dev_1",
    botSlug: "bolt",
    groupId: 7,
    mode: "act",
    tabs: [{ tabId: 10, origin: "https://example.com", title: "Example" }],
  });

  // Approved origin passes; unapproved origin requires approval even in act mode
  assert.equal(mgr.canExecute({ botSlug: "bolt", operation: "act", targetOrigin: "https://example.com" }).ok, true);
  assert.deepEqual(mgr.canExecute({ botSlug: "bolt", operation: "act", targetOrigin: "https://mail.google.com" }), {
    ok: false,
    code: "origin_approval_required",
  });
  // Read still works on unapproved origin inside the leased group
  assert.equal(mgr.canExecute({ botSlug: "bolt", operation: "read", targetOrigin: "https://mail.google.com" }).ok, true);

  // Human takeover blocks execution
  mgr.updateFromExtension({ deviceId: "dev_1", leaseId: l.leaseId, state: "human_control", epoch: 2 });
  assert.deepEqual(mgr.canExecute({ botSlug: "bolt", operation: "read" }), { ok: false, code: "human_in_control" });

  // Offline pause + reconnect reconciliation where extension revocation ALWAYS wins
  mgr.markDeviceOffline("dev_1");
  assert.deepEqual(mgr.canExecute({ botSlug: "bolt", operation: "read" }), { ok: false, code: "device_offline" });
  const reconciled = mgr.reconcileOnReconnect("dev_1", [
    { leaseId: l.leaseId, state: "revoked", mode: "act", epoch: 3 },
  ]);
  assert.equal(reconciled.length, 0);
  assert.deepEqual(mgr.canExecute({ botSlug: "bolt", operation: "read" }), { ok: false, code: "no_lease" });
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

  // Original code is now burned
  const afterBurn = dm.redeemPairingCode({ code, origin: TEST_ORIGIN, deviceName: "Brave" });
  assert.equal(afterBurn.ok, false);

  // Fresh code succeeds and binds origin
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

test("E2E bridge WS auth, origin rejection, MCP loopback isolation, and browser_status", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "threebot-browser-test-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const store = new JsonFileStore(tmpDir);
  const devices = new DeviceManager({ onChange: () => store.saveDevices(devices.listDevices()) });
  const leases = new LeaseManager();
  const wsServer = new ExtensionWsServer({
    port: 0,
    threebotUrl: "https://example.ts.net:10005/",
    devices,
    leases,
    store,
    helloTimeoutMs: 250,
  });
  const mcpServer = new LoopbackMcpServer({
    port: 0,
    devices,
    leases,
    wsServer,
    store,
  });

  const { port: wsPort } = await wsServer.listen();
  const { port: mcpPort } = await mcpServer.listen();
  t.after(async () => {
    await wsServer.close();
    await mcpServer.close();
  });

  // 1. Non-extension origin is rejected with 403 on upgrade
  await assert.rejects(
    () =>
      new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${wsPort}/ws`, { headers: { Origin: "https://evil.example" } });
        ws.on("open", () => resolve());
        ws.on("error", reject);
      }),
  );

  // 2. Missing hello times out with 4401
  const closeCode = await new Promise<number>((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${wsPort}/ws`, { headers: { Origin: TEST_ORIGIN } });
    ws.on("close", (code) => resolve(code));
  });
  assert.equal(closeCode, CLOSE_CODES.AUTH_FAILED);

  // 3. Pair + grant lease + query MCP browser_status
  const { code } = devices.createPairingCode();
  const extWs = new WebSocket(`ws://127.0.0.1:${wsPort}/ws`, { headers: { Origin: TEST_ORIGIN } });
  const nextMsg = () =>
    new Promise<any>((resolve) => {
      extWs.once("message", (buf) => resolve(JSON.parse(buf.toString("utf8"))));
    });
  await new Promise<void>((resolve) => extWs.once("open", () => resolve()));

  extWs.send(JSON.stringify({ v: PROTOCOL_VERSION, type: "pair", code, deviceName: "Brave-Win", extVersion: "0.1.0" }));
  const paired = await nextMsg();
  assert.equal(paired.type, "paired");
  assert.ok(paired.deviceId && paired.token);

  extWs.send(
    JSON.stringify({
      v: PROTOCOL_VERSION,
      type: "lease.grant",
      botSlug: "bolt",
      groupId: 42,
      mode: "read",
      tabs: [{ tabId: 9, origin: "https://github.com", title: "Issue #497" }],
    }),
  );
  const granted = await nextMsg();
  assert.equal(granted.type, "lease");
  assert.equal(granted.lease.botSlug, "bolt");

  // 4. MCP rejects proxy headers and unauthorized tokens, accepts valid Bot Bearer
  const { token: botToken } = mcpServer.enableBot("bolt");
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

  const statusRes = await fetch(`http://127.0.0.1:${mcpPort}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${botToken}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "browser_status", arguments: {} } }),
  });
  assert.equal(statusRes.status, 200);
  const statusJson = await statusRes.json();
  const statusPayload = JSON.parse(statusJson.result.content[0].text);
  assert.equal(statusPayload.device, "online");
  assert.equal(statusPayload.leases.length, 1);
  assert.equal(statusPayload.leases[0].mode, "read");

  extWs.close();
});
