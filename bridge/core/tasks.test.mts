import test from "node:test";
import assert from "node:assert/strict";
import { TaskManager } from "./tasks.mts";
import { TASK_IDLE_DETACH_MS } from "../../shared/browser-protocol.mts";

function makeManager() {
  let now = 1_000_000;
  return {
    mgr: new TaskManager({ now: () => now }),
    advance(ms: number) { now += ms; },
    now: () => now,
  };
}

test("own task: 128-bit id, standby at creation, no expiry ever", () => {
  const { mgr, advance } = makeManager();
  const task = mgr.createOwn({
    deviceId: "dev_1", botSlug: "max", groupId: 7,
    tabs: [{ tabId: 10, origin: "https://example.com", title: "Example" }],
  });
  assert.match(task.taskId, /^tsk_[0-9a-f]{32}$/);
  assert.equal(task.state, "standby");
  assert.equal(task.epoch, 1);
  assert.equal(task.kind, "own");
  // No TTL: far in the future the task is still alive (standby, never expired).
  advance(30 * 24 * 3600 * 1000);
  mgr.sweepIdle();
  assert.equal(mgr.get(task.taskId)?.state, "standby");
  assert.equal(mgr.validateCommand({ taskId: task.taskId, botSlug: "max", epoch: 1 }).ok, true);
});

test("command moves standby -> active; 120s idle detaches back to standby (task survives)", () => {
  const { mgr, advance } = makeManager();
  const task = mgr.createOwn({ deviceId: "dev_1", botSlug: "max", groupId: 1, tabs: [{ tabId: 1, origin: "https://a.example" }] });
  mgr.noteCommand(task.taskId);
  assert.equal(mgr.get(task.taskId)?.state, "active");
  advance(TASK_IDLE_DETACH_MS - 1);
  assert.deepEqual(mgr.sweepIdle(), []);
  assert.equal(mgr.get(task.taskId)?.state, "active");
  advance(2);
  const transitioned = mgr.sweepIdle();
  assert.equal(transitioned.length, 1);
  assert.equal(mgr.get(task.taskId)?.state, "standby");
});

test("epoch fencing: stale epoch -> aborted_by_human; wrong bot -> no_task for that caller", () => {
  const { mgr } = makeManager();
  const task = mgr.createOwn({ deviceId: "dev_1", botSlug: "max", groupId: 1, tabs: [{ tabId: 1, origin: "https://a.example" }] });
  assert.deepEqual(
    mgr.validateCommand({ taskId: task.taskId, botSlug: "max", epoch: 99 }),
    { ok: false, code: "aborted_by_human", message: "Task epoch changed; a Stop or takeover superseded this command." },
  );
  const wrongBot = mgr.validateCommand({ taskId: task.taskId, botSlug: "ada", epoch: 1 });
  assert.equal(wrongBot.ok, false);
  if (!wrongBot.ok) assert.equal(wrongBot.code, "no_task");
  assert.equal(mgr.validateCommand({ taskId: "tsk_00000000000000000000000000000000", botSlug: "max", epoch: 1 }).ok, false);
});

test("take over -> human_in_control + epoch bump; hand back -> standby with newer epoch", () => {
  const { mgr } = makeManager();
  const task = mgr.createOwn({ deviceId: "dev_1", botSlug: "max", groupId: 1, tabs: [{ tabId: 1, origin: "https://a.example" }] });
  mgr.noteCommand(task.taskId);
  const taken = mgr.takeOver(task.taskId);
  assert.equal(taken?.state, "human_control");
  assert.equal(taken?.epoch, 2);
  const blocked = mgr.validateCommand({ taskId: task.taskId, botSlug: "max", epoch: 2 });
  assert.equal(blocked.ok, false);
  if (!blocked.ok) assert.equal(blocked.code, "human_in_control");
  const back = mgr.handBack(task.taskId);
  assert.equal(back?.state, "standby");
  assert.equal(back?.epoch, 3);
  assert.equal(mgr.validateCommand({ taskId: task.taskId, botSlug: "max", epoch: 3 }).ok, true);
  // Old epoch stays fenced after hand-back.
  assert.equal(mgr.validateCommand({ taskId: task.taskId, botSlug: "max", epoch: 2 }).ok, false);
});

test("extension is authoritative: ended from extension always wins and never resurrects", () => {
  const { mgr } = makeManager();
  const task = mgr.createOwn({ deviceId: "dev_1", botSlug: "max", groupId: 1, tabs: [{ tabId: 1, origin: "https://a.example" }] });
  const ended = mgr.updateFromExtension({ deviceId: "dev_1", taskId: task.taskId, state: "ended", epoch: 5, reason: "infobar_cancel" });
  assert.equal(ended?.state, "ended");
  assert.equal(ended?.endReason, "infobar_cancel");
  // A later non-terminal update cannot resurrect it.
  const again = mgr.updateFromExtension({ deviceId: "dev_1", taskId: task.taskId, state: "active", epoch: 9 });
  assert.equal(again?.state, "ended");
  const v = mgr.validateCommand({ taskId: task.taskId, botSlug: "max", epoch: 9 });
  assert.equal(v.ok, false);
  if (!v.ok) assert.equal(v.code, "task_ended");
});

test("offline pauses; reconnect reconciliation lets extension state win", () => {
  const { mgr } = makeManager();
  const a = mgr.createOwn({ deviceId: "dev_1", botSlug: "max", groupId: 1, tabs: [{ tabId: 1, origin: "https://a.example" }] });
  const b = mgr.createOwn({ deviceId: "dev_1", botSlug: "max", groupId: 2, tabs: [{ tabId: 2, origin: "https://b.example" }] });
  mgr.noteCommand(a.taskId);
  mgr.markDeviceOffline("dev_1");
  assert.equal(mgr.get(a.taskId)?.state, "paused_offline");
  const whileOffline = mgr.validateCommand({ taskId: a.taskId, botSlug: "max", epoch: 1 });
  assert.equal(whileOffline.ok, false);
  if (!whileOffline.ok) assert.equal(whileOffline.code, "device_offline");
  // Extension reports a still alive in standby, b gone (browser restarted while offline).
  const active = mgr.reconcileOnReconnect("dev_1", [{ taskId: a.taskId, state: "standby", epoch: 1 }]);
  assert.deepEqual(active.map((t) => t.taskId), [a.taskId]);
  assert.equal(mgr.get(a.taskId)?.state, "standby");
  assert.equal(mgr.get(b.taskId)?.state, "ended");
  assert.equal(mgr.get(b.taskId)?.endReason, "browser_restart");
});

test("shared task locks origin and is idempotent per clientMessageId", () => {
  const { mgr } = makeManager();
  const first = mgr.createShared({
    deviceId: "dev_1", botSlug: "max", tabId: 42, origin: "https://example.com",
    clientMessageId: "msg-1", title: "Untrusted Title",
  });
  assert.equal(first.reused, false);
  assert.equal(first.task.kind, "shared");
  assert.equal(first.task.lockedOrigin, "https://example.com");
  assert.equal(first.task.groupId, null);
  const retry = mgr.createShared({
    deviceId: "dev_1", botSlug: "max", tabId: 42, origin: "https://example.com", clientMessageId: "msg-1",
  });
  assert.equal(retry.reused, true);
  assert.equal(retry.task.taskId, first.task.taskId);
  // Bot navigation outside the locked origin is refused at the bridge check.
  assert.deepEqual(mgr.checkSharedNavigation(first.task.taskId, "https://other.example"), {
    ok: false, code: "shared_tab_origin_locked", message: "Shared tab is locked to https://example.com; the bot cannot navigate it to another origin.",
  });
  assert.equal(mgr.checkSharedNavigation(first.task.taskId, "https://example.com").ok, true);
});

test("ARGUS-15: a reused clientMessageId/taskId never aliases a different tab, bot or device", () => {
  const { mgr } = makeManager();
  const first = mgr.createShared({
    deviceId: "dev_1", botSlug: "max", tabId: 42, origin: "https://example.com", clientMessageId: "msg-1",
  });
  assert.equal(first.ok, true);
  if (!first.ok) return;
  // Same clientMessageId but a different tab: a new task, not tab 42's task.
  const otherTab = mgr.createShared({
    deviceId: "dev_1", botSlug: "max", tabId: 43, origin: "https://other.example", clientMessageId: "msg-1",
  });
  assert.equal(otherTab.ok, true);
  if (otherTab.ok) assert.notEqual(otherTab.task.taskId, first.task.taskId);
  // Same taskId from another device: refused outright.
  const alias = mgr.createShared({
    deviceId: "dev_2", botSlug: "max", tabId: 42, origin: "https://example.com", taskId: first.task.taskId,
  });
  assert.equal(alias.ok, false);
  // Same taskId, same device, different bot: refused too.
  const aliasBot = mgr.createShared({
    deviceId: "dev_1", botSlug: "ada", tabId: 44, origin: "https://example.com", taskId: first.task.taskId,
  });
  assert.equal(aliasBot.ok, false);
});

test("one tab belongs to at most one live task; ended tasks free the tab", () => {
  const { mgr } = makeManager();
  const a = mgr.createShared({ deviceId: "dev_1", botSlug: "max", tabId: 7, origin: "https://a.example", clientMessageId: "m1" });
  const clash = mgr.createShared({ deviceId: "dev_1", botSlug: "ada", tabId: 7, origin: "https://a.example", clientMessageId: "m2" });
  assert.equal(clash.ok, false);
  mgr.endTask(a.task.taskId, "stop");
  const after = mgr.createShared({ deviceId: "dev_1", botSlug: "ada", tabId: 7, origin: "https://a.example", clientMessageId: "m2" });
  assert.equal(after.ok, true);
});

test("statusForBot never exposes handles and counts live tasks per bot", () => {
  const { mgr } = makeManager();
  mgr.createOwn({ deviceId: "dev_1", botSlug: "max", groupId: 1, tabs: [{ tabId: 1, origin: "https://a.example" }] });
  mgr.createShared({ deviceId: "dev_1", botSlug: "max", tabId: 2, origin: "https://b.example", clientMessageId: "mx" });
  mgr.createOwn({ deviceId: "dev_1", botSlug: "ada", groupId: 3, tabs: [{ tabId: 3, origin: "https://c.example" }] });
  const status = mgr.statusForBot("max", { enabledHere: true, deviceOnline: true });
  assert.deepEqual(status, { device: "online", enabledHere: true, activeTasks: 2, note: "2 tareas vivas (grupos propios y pestañas compartidas). Los handles de tarea no se exponen." });
  assert.equal(JSON.stringify(status).includes("tsk_"), false);
  assert.deepEqual(mgr.statusForBot("ghost", { enabledHere: false, deviceOnline: false }), {
    device: "offline", enabledHere: false, activeTasks: 0,
    note: "Este bot no está habilitado en este navegador o el dispositivo está apagado.",
  });
});

test("endAllForBot and revokeAllForDevice terminate with epoch bumps", () => {
  const { mgr } = makeManager();
  const a = mgr.createOwn({ deviceId: "dev_1", botSlug: "max", groupId: 1, tabs: [{ tabId: 1, origin: "https://a.example" }] });
  const b = mgr.createOwn({ deviceId: "dev_2", botSlug: "max", groupId: 2, tabs: [{ tabId: 9, origin: "https://b.example" }] });
  mgr.endAllForBot("max");
  assert.equal(mgr.get(a.taskId)?.endReason, "bot_disabled");
  assert.equal(mgr.get(b.taskId)?.endReason, "bot_disabled");
  const c = mgr.createOwn({ deviceId: "dev_1", botSlug: "ada", groupId: 3, tabs: [{ tabId: 3, origin: "https://c.example" }] });
  mgr.revokeAllForDevice("dev_1");
  assert.equal(mgr.get(c.taskId)?.state, "ended");
  assert.equal(mgr.get(c.taskId)?.endReason, "device_revoked");
  assert.equal(mgr.get(c.taskId)?.epoch, 2);
});

test("v0.5: human_control survives offline+reconnect and handBack requires a fresh snapshot", () => {
  const { mgr } = makeManager();
  const task = mgr.createOwn({ deviceId: "dev_1", botSlug: "max", groupId: 1, tabs: [{ tabId: 1, origin: "https://a.example" }] });
  mgr.updateFromExtension({ deviceId: "dev_1", taskId: task.taskId, state: "human_control", epoch: 2 });
  assert.equal(mgr.get(task.taskId)?.state, "human_control");
  // Losing connection must never overwrite human_control with paused_offline.
  mgr.markDeviceOffline("dev_1");
  assert.equal(mgr.get(task.taskId)?.state, "human_control");
  // Reconnect preserves human_control and higher epoch.
  mgr.reconcileOnReconnect("dev_1", [{ taskId: task.taskId, state: "human_control", epoch: 2 }]);
  assert.equal(mgr.get(task.taskId)?.state, "human_control");
  // Handing back bumps epoch and sets snapshotRequiredEpoch so the bot must re-observe.
  mgr.updateFromExtension({ deviceId: "dev_1", taskId: task.taskId, state: "standby", epoch: 3 });
  assert.equal(mgr.get(task.taskId)?.state, "standby");
  assert.equal(mgr.get(task.taskId)?.snapshotRequiredEpoch, 3);
  mgr.clearSnapshotRequired(task.taskId, 3);
  assert.equal(mgr.get(task.taskId)?.snapshotRequiredEpoch, undefined);
});
