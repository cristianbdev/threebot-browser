import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { TaskManager } from "../bridge/core/tasks.mts";
import { T3ChatAdapter, readBots, type T3ClientLike } from "../bridge/adapters/t3-chat.mts";

function writeBot(root: string, slug: string, data: unknown): void {
  const dir = path.join(root, slug, ".bot");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "bot.json"), typeof data === "string" ? data : JSON.stringify(data));
}

function makeBotsRoot(t: { after: (fn: () => void) => void }): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tb-bots-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeBot(root, "max", {
    name: "Max", label: "Max", color: "purple", shape: "object:blob", material: "flat",
    projectId: "proj-max", mainThreadId: "thread-max-main", primary: true, section: null,
    avatarDefinition: { id: "blob" },
  });
  writeBot(root, "hiddenbot", { name: "Hidden", mainThreadId: "thread-hidden", projectId: "proj-hidden", hidden: true });
  // .botapp decoys must never be read, at root or inside a bot folder.
  fs.mkdirSync(path.join(root, ".botapp"), { recursive: true });
  fs.writeFileSync(path.join(root, ".botapp", "bot.json"), JSON.stringify({ name: "Decoy", mainThreadId: "thread-decoy" }));
  const innerApp = path.join(root, "max", ".botapp");
  fs.mkdirSync(innerApp, { recursive: true });
  fs.writeFileSync(path.join(innerApp, "bot.json"), JSON.stringify({ name: "InnerDecoy", mainThreadId: "thread-inner" }));
  return root;
}

class FakeT3Client implements T3ClientLike {
  dispatched: any[] = [];
  streams: Array<{ tag: string; payload: any; onItem: (f: any) => void; cancelled: boolean }> = [];
  shellThreads: any[] = [{ id: "thread-max-main", projectId: "proj-max" }, { id: "thread-max-other", projectId: "proj-max" }];
  failDispatch = false;

  async call(): Promise<any> { return {}; }
  stream(tag: string, payload: unknown, onItem: (item: any) => void) {
    const entry = { tag, payload, onItem, cancelled: false };
    this.streams.push(entry);
    return {
      done: new Promise<void>(() => {}),
      cancel: () => { entry.cancelled = true; },
    };
  }
  async dispatch(command: object): Promise<any> {
    if (this.failDispatch) throw new Error("socket not open");
    this.dispatched.push(command);
    return {};
  }
  emitShell(): void {
    const entry = this.streams.find((s) => s.tag === "orchestration.subscribeShell");
    entry?.onItem({ kind: "snapshot", snapshot: { threads: this.shellThreads, projects: [] } });
  }
}

function makeAdapter(root: string, client: FakeT3Client, tasks = new TaskManager()) {
  return new T3ChatAdapter({
    botsRoot: root,
    baseUrl: "http://127.0.0.1:3773",
    getToken: () => "tok",
    tasks,
    createSharedTask: async () => ({ ok: true, data: { taskId: "tsk_0123456789abcdef0123456789abcdef", origin: "https://example.com" } }),
    findDeviceForBot: () => "dev_1",
    createClient: async () => client,
  });
}

test("readBots lists non-hidden bots with project/mainThread and ignores .botapp decoys", (t) => {
  const root = makeBotsRoot(t);
  const bots = readBots(root);
  assert.deepEqual(bots.map((b) => b.slug), ["max"]);
  assert.equal(bots[0]?.projectId, "proj-max");
  assert.equal(bots[0]?.mainThreadId, "thread-max-main");
});

test("bots.list requires chat scope", async (t) => {
  const root = makeBotsRoot(t);
  const adapter = makeAdapter(root, new FakeT3Client());
  const denied = await adapter.handleOp("dev_1", ["browser"], "bots.list", {});
  assert.equal(denied.ok, false);
  if (!denied.ok) assert.equal(denied.error.code, "scope_missing");
  const ok = await adapter.handleOp("dev_1", ["chat"], "bots.list", {});
  assert.equal(ok.ok, true);
  if (ok.ok) assert.equal(ok.data.bots[0].slug, "max");
});

test("send forces authorship, appends the trusted share reference, and creates the shared task first", async (t) => {
  const root = makeBotsRoot(t);
  const client = new FakeT3Client();
  const tasks = new TaskManager();
  const adapter = makeAdapter(root, client, tasks);
  const result = await adapter.handleOp("dev_1", ["chat", "browser"], "send", {
    threadId: "thread-max-main",
    clientMessageId: "11111111-2222-3333-4444-555555555555",
    text: "mira esta pestaña",
    share: { tabId: 42, expectedOrigin: "https://example.com" },
    createdBy: "agent",
  });
  assert.equal(result.ok, true);
  assert.equal(client.dispatched.length, 1);
  const cmd = client.dispatched[0];
  assert.equal(cmd.createdBy, "user");
  assert.equal(cmd.creationSource, "web");
  assert.match(cmd.text, /mira esta pestaña/);
  assert.match(cmd.text, /\[mybrowser\] Cristian compartió una pestaña contigo\. task=tsk_0123456789abcdef0123456789abcdef origen=https:\/\/example\.com/);
  assert.equal(/Example|título de página/.test(cmd.text), false);
  const task = tasks.get("tsk_0123456789abcdef0123456789abcdef");
  assert.equal(task?.kind, "shared");
  assert.equal(task?.lockedOrigin, "https://example.com");
});

test("origin_changed from the extension blocks dispatch entirely", async (t) => {
  const root = makeBotsRoot(t);
  const client = new FakeT3Client();
  const adapter = new T3ChatAdapter({
    botsRoot: root,
    baseUrl: "http://127.0.0.1:3773",
    getToken: () => "tok",
    tasks: new TaskManager(),
    createSharedTask: async () => ({
      ok: false,
      error: { code: "origin_changed" as const, retryable: false, message: "origin changed", currentOrigin: "https://other.example" },
    }),
    findDeviceForBot: () => "dev_1",
    createClient: async () => client,
  });
  const result = await adapter.handleOp("dev_1", ["chat", "browser"], "send", {
    threadId: "thread-max-main", clientMessageId: "m1", text: "hola",
    share: { tabId: 1, expectedOrigin: "https://example.com" },
  });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.error.code, "origin_changed");
    assert.equal(result.error.currentOrigin, "https://other.example");
  }
  assert.equal(client.dispatched.length, 0);
});

test("threads outside bot projects are out of scope and never dispatched", async (t) => {
  const root = makeBotsRoot(t);
  const client = new FakeT3Client();
  const adapter = makeAdapter(root, client);
  // Prime the shell index through a stranger thread subscribe attempt, then send.
  const sendPromise = adapter.handleOp("dev_1", ["chat"], "send", {
    threadId: "thread-stranger", clientMessageId: "m1", text: "hola",
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  client.emitShell();
  const result = await sendPromise;
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.code, "thread_out_of_scope");
  assert.equal(client.dispatched.length, 0);
});

test("subscribe forwards raw frames and unsubscribe cancels the stream", async (t) => {
  const root = makeBotsRoot(t);
  const client = new FakeT3Client();
  const adapter = makeAdapter(root, client);
  const frames: any[] = [];
  const result = await adapter.handleOp("dev_1", ["chat"], "subscribe", { threadId: "thread-max-main" }, (p) => frames.push(p));
  assert.equal(result.ok, true);
  if (!result.ok) return;
  const subId = result.data.subId as string;
  const stream = client.streams.find((s) => s.tag === "orchestration.subscribeThread");
  assert.ok(stream);
  assert.equal(stream?.payload.requestCompletionMarker, true);
  stream?.onItem({ kind: "snapshot", sequence: 7 });
  assert.deepEqual(frames, [{ type: "chat.frame", subId, frame: { kind: "snapshot", sequence: 7 } }]);
  const unsub = await adapter.handleOp("dev_1", ["chat"], "unsubscribe", { subId });
  assert.equal(unsub.ok, true);
  assert.equal(stream?.cancelled, true);
});

test("dispatch failure after share creation ends the bridge task (definitive rejection)", async (t) => {
  const root = makeBotsRoot(t);
  const client = new FakeT3Client();
  client.failDispatch = true;
  const tasks = new TaskManager();
  const adapter = makeAdapter(root, client, tasks);
  const result = await adapter.handleOp("dev_1", ["chat", "browser"], "send", {
    threadId: "thread-max-main", clientMessageId: "m9", text: "hola",
    share: { tabId: 3, expectedOrigin: "https://example.com" },
  });
  assert.equal(result.ok, false);
  // "socket not open" is ambiguous (ARGUS-07): the task must survive for idempotent retry.
  assert.equal(tasks.get("tsk_0123456789abcdef0123456789abcdef")?.state, "standby");
});

test("definitive dispatch rejection cleans up share task via hook with pre-end epoch", async (t) => {
  const root = makeBotsRoot(t);
  const tasks = new TaskManager();
  const hookEpochs: number[] = [];
  const adapter = new T3ChatAdapter({
    botsRoot: root,
    baseUrl: "http://127.0.0.1:1",
    getToken: () => "x",
    tasks,
    createClient: async () => ({
      call: async () => ({}),
      stream: () => ({ done: new Promise(() => {}), cancel() {} }),
      dispatch: async () => { throw new Error("T3 rejected: boom"); },
    }),
    createSharedTask: async () => ({ ok: true, data: { taskId: "tsk_0123456789abcdef0123456789abcdef", origin: "https://example.com", tabId: 3 } }),
    findDeviceForBot: () => "dev_1",
    onTaskDispatchFailed: (_d, _t, epochBeforeEnd) => { hookEpochs.push(epochBeforeEnd); },
  });
  const result = await adapter.handleOp("dev_1", ["chat", "browser"], "send", {
    threadId: "thread-max-main", clientMessageId: "m10", text: "hola",
    share: { tabId: 3, expectedOrigin: "https://example.com" },
  });
  assert.equal(result.ok, false);
  assert.deepEqual(hookEpochs, [1]);
  assert.equal(tasks.get("tsk_0123456789abcdef0123456789abcdef")?.state, "ended");
  assert.equal(tasks.get("tsk_0123456789abcdef0123456789abcdef")?.endReason, "dispatch_failed");
});

test("ARGUS-08: oversized share text never creates a task", async (t) => {
  const root = makeBotsRoot(t);
  let created = 0;
  const adapter = new T3ChatAdapter({
    botsRoot: root,
    baseUrl: "http://127.0.0.1:1",
    getToken: () => "x",
    tasks: new TaskManager(),
    createClient: async () => ({ call: async () => ({}), stream: () => ({ done: new Promise(() => {}), cancel() {} }), dispatch: async () => ({}) }),
    createSharedTask: async () => { created++; return { ok: true, data: { taskId: "tsk_0123456789abcdef0123456789abcdef", origin: "https://example.com", tabId: 3 } }; },
    findDeviceForBot: () => "dev_1",
  });
  const result = await adapter.handleOp("dev_1", ["chat", "browser"], "send", {
    threadId: "thread-max-main", clientMessageId: "m11", text: "x".repeat(70 * 1024),
    share: { tabId: 3, expectedOrigin: "https://example.com" },
  });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.code, "payload_too_large");
  assert.equal(created, 0);
});
