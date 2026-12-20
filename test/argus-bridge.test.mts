import test from "node:test";
import assert from "node:assert/strict";
import { PROTOCOL_VERSION, CONFIRM_TIMEOUT_MS } from "../shared/browser-protocol.mts";
import { DeviceManager } from "../bridge/core/devices.mts";
import { TaskManager } from "../bridge/core/tasks.mts";
import { ToolExecutor, ACT_CMD_TIMEOUT_MS } from "../bridge/core/tools.mts";
import { ExtensionWsServer } from "../bridge/adapters/ws-server.mts";
import { WebSocket } from "../bridge/node_modules/ws/wrapper.mjs";

const ORIGIN = "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const TASK_ID = "tsk_" + "b".repeat(32);

async function connectDevice(server: ExtensionWsServer, port: number, scopes: string[], onTaskCreate?: (ws: any, m: any) => void) {
  const devices = (server as any).opts.devices as DeviceManager;
  const { code } = devices.createPairingCode(undefined, scopes);
  let ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Origin: ORIGIN } });
  await new Promise((r) => ws.once("open", r));
  ws.send(JSON.stringify({ v: PROTOCOL_VERSION, type: "pair", code, deviceName: "x", extVersion: "0.2.0" }));
  const paired: any = await new Promise((r) => ws.once("message", (b: any) => r(JSON.parse(b.toString()))));
  ws.close();
  ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Origin: ORIGIN } });
  await new Promise((r) => ws.once("open", r));
  ws.send(JSON.stringify({
    v: PROTOCOL_VERSION, type: "hello", protocol: PROTOCOL_VERSION,
    deviceId: paired.deviceId, token: paired.token, extVersion: "0.2.0",
    botsEnabled: ["max"], tasks: [],
  }));
  const welcome: any = await new Promise((r) => ws.once("message", (b: any) => r(JSON.parse(b.toString()))));
  const received: any[] = [];
  ws.on("message", (b: any) => {
    const m = JSON.parse(b.toString());
    received.push(m);
    if (m.type === "task.create") {
      onTaskCreate?.(ws, m);
      ws.send(JSON.stringify({ v: PROTOCOL_VERSION, type: "result", id: m.id, ok: true, data: { taskId: TASK_ID, groupId: 3, tabId: 9 } }));
    }
    if (m.type === "cmd") {
      ws.send(JSON.stringify({ v: PROTOCOL_VERSION, type: "result", id: m.id, ok: true, data: { snapshotId: "s1", url: "https://example.com/", tree: [] } }));
    }
  });
  return { ws, paired, welcome, received };
}

test("ARGUS-01: a device whose browser scope was revoked cannot register bots or receive task.create", async (t) => {
  const devices = new DeviceManager();
  const tasks = new TaskManager();
  const server = new ExtensionWsServer({ port: 0, threebotUrl: "x", devices, tasks, allowTestOrigin: true });
  const { port } = await server.listen();
  t.after(async () => { await server.close(); });
  const conn = await connectDevice(server, port, ["browser"]);
  t.after(() => conn.ws.close());
  assert.equal(server.isBotEnabledHere("max"), true);
  devices.revokeScope(conn.paired.deviceId, "browser");
  server.onScopeRevoked(conn.paired.deviceId, "browser");
  assert.equal(server.isBotEnabledHere("max"), false);
  // Even if the extension re-announces bots, the scope gate keeps it unregistered.
  conn.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, type: "device.bots", enabled: ["max"] }));
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(server.isBotEnabledHere("max"), false);
  const stubHands = {
    snapshot: async (gated: { taskId: string; deviceId: string; epoch: number }) => {
      const r = await server.request(gated.deviceId, "cmd", { cmd: { taskId: gated.taskId, epoch: gated.epoch, op: "confirm", args: {} } });
      if (!r.ok) return { ok: false as const, error: r.error };
      return { ok: true as const, payload: { taskId: gated.taskId, snapshotId: "s1", ariaTree: "- button [ref=e1]" } };
    },
    act: async () => ({ ok: true as const, payload: { ok: true } }),
    screenshot: async () => ({ ok: true as const, payload: { host: "example.com" }, imageBase64: "iVBORw0KGgo=", imageMimeType: "image/png" as const }),
    closeTask: async () => {},
  };
  const tools = new ToolExecutor({ tasks, wsServer: server, devices, hands: stubHands });
  const res = await tools.call("max", "mybrowser_open", { url: "https://example.com/" });
  assert.equal(res.ok, false);
  if (!res.ok) assert.equal(res.error.code, "bot_not_enabled");
  assert.equal(conn.received.some((m) => m.type === "task.create"), false);
});

test("ARGUS-01/14: cmds route to the owning device; revoking browser scope cuts control", async (t) => {
  const devices = new DeviceManager();
  const tasks = new TaskManager();
  const server = new ExtensionWsServer({ port: 0, threebotUrl: "x", devices, tasks, allowTestOrigin: true });
  const { port } = await server.listen();
  t.after(async () => { await server.close(); });
  const first = await connectDevice(server, port, ["browser"]);
  const second = await connectDevice(server, port, ["browser"], (ws, m) => {
    void ws; void m;
  });
  const stubHands = {
    snapshot: async (gated: { taskId: string; deviceId: string; epoch: number }) => {
      const r = await server.request(gated.deviceId, "cmd", { cmd: { taskId: gated.taskId, epoch: gated.epoch, op: "confirm", args: {} } });
      if (!r.ok) return { ok: false as const, error: r.error };
      return { ok: true as const, payload: { taskId: gated.taskId, snapshotId: "s1", ariaTree: "- button [ref=e1]" } };
    },
    act: async () => ({ ok: true as const, payload: { ok: true } }),
    screenshot: async () => ({ ok: true as const, payload: { host: "example.com" }, imageBase64: "iVBORw0KGgo=", imageMimeType: "image/png" as const }),
    closeTask: async () => {},
  };
  const tools = new ToolExecutor({ tasks, wsServer: server, devices, hands: stubHands });
  // Task is created on the first device that answers (findDeviceForBot order); force ownership to second:
  const opened = await tools.call("max", "mybrowser_open", { url: "https://example.com/" });
  assert.equal(opened.ok, true);
  if (!opened.ok) return;
  const ownerId = tasks.get(opened.payload.task as string)?.deviceId;
  assert.ok(ownerId);
  const owner = ownerId === first.paired.deviceId ? first : second;
  const other = ownerId === first.paired.deviceId ? second : first;
  const snap = await tools.call("max", "mybrowser_snapshot", { task: opened.payload.task });
  assert.equal(snap.ok, true);
  assert.equal(owner.received.some((m) => m.type === "cmd"), true);
  assert.equal(other.received.some((m) => m.type === "cmd"), false);
  // Revoke browser on the owner: admin side-effect ends tasks, tools refuse with scope_missing.
  devices.revokeScope(owner.paired.deviceId, "browser");
  server.onScopeRevoked(owner.paired.deviceId, "browser");
  assert.equal(tasks.get(opened.payload.task as string)?.state, "ended");
  const after = await tools.call("max", "mybrowser_snapshot", { task: opened.payload.task });
  assert.equal(after.ok, false);
});

test("ARGUS-03: act cmd timeout exceeds the 120 s confirmation window", () => {
  assert.ok(ACT_CMD_TIMEOUT_MS > CONFIRM_TIMEOUT_MS + 15_000);
});

test("ARGUS-06: reconcile prefers the extension human_control, even via stateBeforeOffline", () => {
  const mgr = new TaskManager();
  const task = mgr.createOwn({ deviceId: "d1", botSlug: "max", groupId: 1, tabs: [{ tabId: 1, origin: "https://a.example" }] });
  mgr.markDeviceOffline("d1");
  const active = mgr.reconcileOnReconnect("d1", [
    { taskId: task.taskId, state: "paused_offline", epoch: 1, stateBeforeOffline: "human_control" },
  ]);
  assert.equal(active[0]?.state, "human_control");
});

test("ARGUS-20: pruneEnded bounds ended records and idempotency keys", () => {
  const mgr = new TaskManager();
  for (let i = 0; i < 5; i++) {
    const created = mgr.createShared({
      deviceId: "d1", botSlug: "max", tabId: 100 + i, origin: "https://a.example",
      clientMessageId: `m${i}`,
    });
    assert.equal(created.ok, true);
    if (created.ok) mgr.endTask(created.task.taskId, "stop");
  }
  assert.equal(mgr.pruneEnded(2), 3);
  // Purged keys no longer short-circuit a fresh creation.
  const again = mgr.createShared({
    deviceId: "d1", botSlug: "max", tabId: 100, origin: "https://a.example", clientMessageId: "m0",
  });
  assert.equal(again.ok, true);
  if (again.ok) assert.equal(again.reused, false);
});
