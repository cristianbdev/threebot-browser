import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WebSocket } from "../bridge/node_modules/ws/wrapper.mjs";
import { PROTOCOL_VERSION } from "../shared/browser-protocol.mts";
import { DeviceManager } from "../bridge/core/devices.mts";
import { TaskManager } from "../bridge/core/tasks.mts";
import { ToolExecutor } from "../bridge/core/tools.mts";
import { JsonFileStore } from "../bridge/adapters/store-json.mts";
import { ExtensionWsServer } from "../bridge/adapters/ws-server.mts";
import { LoopbackMcpServer } from "../bridge/adapters/mcp-http.mts";
import { InMemoryBotRegistry } from "../bridge/adapters/admin-socket.mts";

const TEST_ORIGIN = "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const TASK_ID = "tsk_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

/** Minimal fake extension speaking protocol v2 over the real WS server. */
class FakeExtension {
  ws: any;
  epoch = 1;

  async connect(port: number, code: string) {
    this.ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Origin: TEST_ORIGIN } });
    const messages: any[] = [];
    const waiters: Array<(m: any) => void> = [];
    this.ws.on("message", (buf: any) => {
      const msg = JSON.parse(buf.toString("utf8"));
      this.onBridgeMessage(msg);
      const waiter = waiters.shift();
      if (waiter) waiter(msg);
      else messages.push(msg);
    });
    const next = () => new Promise<any>((resolve) => {
      const queued = messages.shift();
      if (queued) resolve(queued);
      else waiters.push(resolve);
    });
    await new Promise<void>((resolve) => this.ws.once("open", () => resolve()));
    this.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, type: "pair", code, deviceName: "FakeBrave", extVersion: "0.2.0" }));
    const paired = await next();
    // Pair on a throwaway socket, hello on a fresh one (like the real extension).
    const pairSocket = this.ws;
    this.ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Origin: TEST_ORIGIN } });
    this.ws.on("message", (buf: any) => {
      const msg = JSON.parse(buf.toString("utf8"));
      this.onBridgeMessage(msg);
      const waiter = waiters.shift();
      if (waiter) waiter(msg);
      else messages.push(msg);
    });
    pairSocket.close();
    await new Promise<void>((resolve) => this.ws.once("open", () => resolve()));
    this.ws.send(JSON.stringify({
      v: PROTOCOL_VERSION, type: "hello", protocol: PROTOCOL_VERSION,
      deviceId: paired.deviceId, token: paired.token, extVersion: "0.2.0",
      botsEnabled: ["max"], tasks: [],
    }));
    const welcome = await next();
    assert.equal(welcome.type, "welcome");
  }

  private reply(id: string, data: unknown) {
    this.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, type: "result", id, ok: true, data }));
  }

  private onBridgeMessage(msg: any): void {
    if (msg.type === "task.create") {
      this.reply(msg.id, { taskId: TASK_ID, groupId: 5, tabId: 11, title: "Example" });
      return;
    }
    if (msg.type === "cmd") {
      const cmd = msg.cmd ?? {};
      // The fake extension enforces epoch exactly like the real one (fencing between sub-steps).
      if (cmd.epoch !== this.epoch) {
        this.ws.send(JSON.stringify({
          v: PROTOCOL_VERSION, type: "result", id: msg.id, ok: false,
          error: { code: "aborted_by_human", message: "stale epoch" },
        }));
        return;
      }
      if (cmd.op === "confirm" || cmd.op === "sensitiveCheck" || cmd.op === "close") {
        this.reply(msg.id, { ok: true, sensitive: false });
      } else if (cmd.op === "openTab") {
        this.reply(msg.id, { ok: true, tabId: 12 });
      }
    }
  }

  sendTaskUpdate(state: string, epoch: number) {
    this.epoch = epoch;
    this.ws.send(JSON.stringify({
      v: PROTOCOL_VERSION, type: "task.update",
      task: { taskId: TASK_ID, state, epoch },
    }));
  }

  close() {
    this.ws?.close();
  }
}

test("vertical slice e2e: mybrowser_open -> snapshot -> act -> screenshot -> close, with epoch fencing", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-e2e-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const store = new JsonFileStore(tmpDir);
  const devices = new DeviceManager({ onChange: () => store.saveDevices(devices.listDevices()) });
  const tasks = new TaskManager();
  const bots = new InMemoryBotRegistry([], (list) => store.saveBots(list));
  const wsServer = new ExtensionWsServer({ port: 0, threebotUrl: "https://example.ts.net:10005/", devices, tasks, store });
  const stubHands = {
    snapshot: async (gated: { taskId: string; deviceId: string; epoch: number }) => {
      const r = await wsServer.request(gated.deviceId, "cmd", { cmd: { taskId: gated.taskId, epoch: gated.epoch, op: "confirm", args: {} } });
      if (!r.ok) return { ok: false as const, error: r.error };
      return {
        ok: true as const,
        payload: {
          taskId: gated.taskId, snapshotId: "snap1", url: "https://example.com/",
          title: "Example", untrusted: true, ariaTree: '- link "Example" [ref=e1]', pendingDialog: null,
        },
      };
    },
    act: async (gated: { taskId: string; deviceId: string; epoch: number }, args: Record<string, unknown>) => {
      const r = await wsServer.request(gated.deviceId, "cmd", { cmd: { taskId: gated.taskId, epoch: gated.epoch, op: "confirm", args } });
      if (!r.ok) return { ok: false as const, error: r.error };
      return { ok: true as const, payload: { ok: true, url: "https://example.com/next", navigated: args.action === "navigate" } };
    },
    screenshot: async (gated: { taskId: string; deviceId: string; epoch: number }) => {
      const r = await wsServer.request(gated.deviceId, "cmd", { cmd: { taskId: gated.taskId, epoch: gated.epoch, op: "sensitiveCheck", args: { url: "https://example.com/" } } });
      if (!r.ok) return { ok: false as const, error: r.error };
      return { ok: true as const, payload: { taskId: gated.taskId, host: "example.com", format: "png", bytes: 8, fullPage: false }, imageBase64: "iVBORw0KGgo=", imageMimeType: "image/png" as const };
    },
    closeTask: async () => {},
  };
  const tools = new ToolExecutor({ tasks, wsServer, store, hands: stubHands });
  const mcpServer = new LoopbackMcpServer({ port: 0, bots, tools, store });
  const { port: wsPort } = await wsServer.listen();
  const { port: mcpPort } = await mcpServer.listen();
  t.after(async () => { await wsServer.close(); await mcpServer.close(); });

  const { code } = devices.createPairingCode(undefined, ["browser"]);
  const ext = new FakeExtension();
  await ext.connect(wsPort, code);
  t.after(() => ext.close());

  const { token } = bots.enable("max");
  const callTool = async (name: string, args: Record<string, unknown>) => {
    const res = await fetch(`http://127.0.0.1:${mcpPort}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    assert.equal(res.status, 200);
    const json = await res.json();
    return json.result;
  };
  const parsePayload = (result: any) => JSON.parse(result.content[0].text);

  // Status hides handles; open creates the task.
  let payload = parsePayload(await callTool("mybrowser_status", {}));
  assert.equal(payload.enabledHere, true);
  assert.equal(payload.activeTasks, 0);

  payload = parsePayload(await callTool("mybrowser_open", { url: "https://example.com/" }));
  assert.equal(payload.task, TASK_ID);
  assert.equal(payload.tab, 11);

  payload = parsePayload(await callTool("mybrowser_status", {}));
  assert.equal(payload.activeTasks, 1);
  assert.equal(JSON.stringify(payload).includes(TASK_ID), false);

  // Snapshot + act.
  payload = parsePayload(await callTool("mybrowser_snapshot", { task: TASK_ID }));
  assert.equal(payload.snapshotId, "snap1");
  assert.match(payload.ariaTree, /\[ref=e1\]/);
  assert.match(payload.notice, /no confiable/);

  payload = parsePayload(await callTool("mybrowser_act", { task: TASK_ID, action: "click", ref: "e1", snapshotId: "snap1" }));
  assert.equal(payload.ok, true);

  // Screenshot returns an MCP image part.
  const shot = await callTool("mybrowser_screenshot", { task: TASK_ID });
  assert.equal(shot.content.some((c: any) => c.type === "image" && c.mimeType === "image/png"), true);

  // User takes over in the extension: bridge fences with human_in_control (epoch bumped to 2).
  ext.sendTaskUpdate("human_control", 2);
  await new Promise((r) => setTimeout(r, 30));
  let result = await callTool("mybrowser_act", { task: TASK_ID, action: "click", ref: "e1", snapshotId: "snap1" });
  assert.equal(result.isError, true);
  assert.equal(parsePayload(result).code, "human_in_control");

  // Hand back: epoch 3, actions flow again (the fake ext tracks the new epoch).
  ext.sendTaskUpdate("standby", 3);
  await new Promise((r) => setTimeout(r, 30));
  payload = parsePayload(await callTool("mybrowser_act", { task: TASK_ID, action: "navigate", url: "https://example.com/next" }));
  assert.equal(payload.ok, true);

  // Close ends the task; further commands get task_ended.
  payload = parsePayload(await callTool("mybrowser_close", { task: TASK_ID }));
  assert.equal(payload.ok, true);
  payload = parsePayload(await callTool("mybrowser_status", {}));
  assert.equal(payload.activeTasks, 0);
  result = await callTool("mybrowser_snapshot", { task: TASK_ID });
  assert.equal(result.isError, true);
  assert.equal(parsePayload(result).code, "task_ended");
});
