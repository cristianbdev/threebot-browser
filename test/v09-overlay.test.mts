import test from "node:test";
import assert from "node:assert/strict";
import { PwExecutor } from "../bridge/adapters/pw-executor.mts";

function makeExecutor() {
  const sent: Array<{ deviceId: string; payload: any }> = [];
  const wsServer = {
    sendToDevice: (deviceId: string, payload: any) => { sent.push({ deviceId, payload }); return true; },
    request: async () => ({ ok: true, data: {} }),
  };
  const relay = { setDialogClosedListener: () => {}, openSession: async () => { throw new Error("unused"); } };
  const executor = new PwExecutor({
    tasks: {} as any,
    wsServer: wsServer as any,
    relay: relay as any,
    recorder: undefined,
  });
  return { executor, sent };
}

const gated = { taskId: "tsk_" + "a".repeat(32), deviceId: "dev_1", epoch: 1, botSlug: "tester" };

test("T-09 withActivity emits overlay.action(activityId) and exactly one matching overlay.done on success", async () => {
  const { executor, sent } = makeExecutor();
  const result = await (executor as any).withActivity(gated, 7, { label: "Leyendo página…", kind: "snapshot" }, async (update: any) => {
    update({ label: "Haciendo clic…", kind: "click", x: 10, y: 20, rect: { x: 0, y: 0, width: 10, height: 10 } });
    return "ok";
  });
  assert.equal(result, "ok");
  const actions = sent.filter((s) => s.payload.type === "overlay.action");
  const dones = sent.filter((s) => s.payload.type === "overlay.done");
  assert.equal(actions.length, 2, "initial action + update");
  assert.equal(dones.length, 1, "exactly one done");
  const activityId = actions[0]!.payload.activityId;
  assert.match(activityId, /^[A-Za-z0-9_-]{1,32}$/);
  for (const a of actions) {
    assert.equal(a.payload.activityId, activityId);
    assert.equal(a.payload.taskId, gated.taskId);
    assert.equal(a.payload.tabId, 7);
  }
  assert.equal(actions[0]!.payload.label, "Leyendo página…");
  assert.equal(actions[1]!.payload.label, "Haciendo clic…");
  assert.equal(actions[1]!.payload.kind, "click");
  assert.equal(actions[1]!.payload.x, 10);
  assert.equal(dones[0]!.payload.activityId, activityId);
  assert.equal(dones[0]!.payload.outcome, "ok");
});

test("T-09 withActivity always emits overlay.done (outcome error) once on exception, timeout, snapshot_required and duplicate_operation", async () => {
  const cases = [
    new Error("boom"),
    Object.assign(new Error("timeout"), { code: "timeout" }),
    Object.assign(new Error("snapshot_required"), { code: "snapshot_required" }),
    Object.assign(new Error("duplicate_operation"), { code: "duplicate_operation" }),
  ];
  for (const error of cases) {
    const { executor, sent } = makeExecutor();
    await assert.rejects(
      () => (executor as any).withActivity(gated, 9, { label: "Ejecutando código…", kind: "evaluate" }, async () => { throw error; }),
      (err: unknown) => err === error,
    );
    const actions = sent.filter((s) => s.payload.type === "overlay.action");
    const dones = sent.filter((s) => s.payload.type === "overlay.done");
    assert.equal(actions.length, 1, error.message);
    assert.equal(dones.length, 1, error.message);
    assert.equal(dones[0]!.payload.activityId, actions[0]!.payload.activityId);
    assert.equal(dones[0]!.payload.outcome, "error");
    assert.equal(dones[0]!.payload.tabId, 9);
  }
});

test("withActivity activityIds are unique per activity and no action is emitted without a matching done", async () => {
  const { executor, sent } = makeExecutor();
  for (let i = 0; i < 3; i++) {
    await (executor as any).withActivity(gated, 7, { label: `op ${i}`, kind: "act" }, async () => i);
  }
  const actions = sent.filter((s) => s.payload.type === "overlay.action");
  const dones = sent.filter((s) => s.payload.type === "overlay.done");
  assert.equal(actions.length, 3);
  assert.equal(dones.length, 3);
  assert.equal(new Set(actions.map((a) => a.payload.activityId)).size, 3);
  const doneIds = dones.map((d) => d.payload.activityId).sort();
  const actionIds = actions.map((a) => a.payload.activityId).sort();
  assert.deepEqual(doneIds, actionIds);
});
