import test from "node:test";
import assert from "node:assert/strict";
import * as protocol from "../shared/browser-protocol.mts";

test("protocol v2: version bumped and phase-0 TTL/origin-gate constants removed", () => {
  assert.equal(protocol.PROTOCOL_VERSION, 2);
  assert.equal("LEASE_IDLE_TTL_MS" in protocol, false);
  assert.equal("LEASE_MAX_TTL_MS" in protocol, false);
  assert.equal(protocol.TASK_IDLE_DETACH_MS, 120_000);
  assert.equal(protocol.CONFIRM_TIMEOUT_MS, 120_000);
  assert.equal(protocol.WAIT_MAX_MS, 15_000);
});

test("envelope validation requires v=2 objects with a type", () => {
  assert.equal(protocol.isValidEnvelope({ v: 2, type: "ping" }), true);
  assert.equal(protocol.isValidEnvelope({ v: 1, type: "ping" }), false);
  assert.equal(protocol.isValidEnvelope({ v: 2 }), false);
  assert.equal(protocol.isValidEnvelope(null), false);
  assert.equal(protocol.isValidEnvelope([1, 2]), false);
});

test("known message types cover tasks, shared creation and confirmations (no chat relay)", () => {
  for (const t of [
    "hello", "welcome", "paired", "device.bots",
    "task.create", "task.createShared", "task.sharedCreated", "task.update",
    "cmd", "result",
    "confirm.request", "confirm.result",
  ]) {
    assert.equal(protocol.isKnownMessageType(t), true, t);
  }
  for (const t of ["chat.req", "chat.res", "chat.frame", "chat.resync", "chat.end", "lease.grant", "eval"]) {
    assert.equal(protocol.isKnownMessageType(t), false, t);
  }
  assert.deepEqual([...protocol.DEVICE_SCOPES], ["browser"]);
  assert.equal("CHAT_TEXT_MAX_BYTES" in protocol, false);
});

test("originOf returns only http(s) origins, without path or query", () => {
  assert.equal(protocol.originOf("https://Example.com:8443/a/b?x=secret#y"), "https://example.com:8443");
  assert.equal(protocol.originOf("http://localhost:3000/x"), "http://localhost:3000");
  assert.equal(protocol.originOf("chrome://settings"), null);
  assert.equal(protocol.originOf("file:///etc/passwd"), null);
  assert.equal(protocol.originOf("not a url"), null);
  assert.equal(protocol.hostOf("https://sub.example.com/a"), "sub.example.com");
  assert.equal(protocol.hostOf("chrome://settings"), null);
});

test("blocked and sensitive domain matching share host-suffix semantics", () => {
  assert.equal(protocol.isBlockedUrl("https://bank.example.com/login", ["bank.example.com"]), true);
  assert.equal(protocol.isSensitiveDomainUrl("https://sub.bank.example.com/", ["bank.example.com"]), true);
  assert.equal(protocol.isSensitiveDomainUrl("https://example.com/", ["bank.example.com"]), false);
  // Empty lists (the S1 defaults) block/match nothing beyond hard schemes.
  assert.equal(protocol.isSensitiveDomainUrl("https://bank.example.com/", []), false);
  assert.equal(protocol.isBlockedUrl("https://bank.example.com/", []), false);
});

test("retryable error classification matches Ada §2.3/§5.2", () => {
  assert.equal(protocol.isRetryableErrorCode("device_offline"), true);
  assert.equal(protocol.isRetryableErrorCode("stale_ref"), true);
  assert.equal(protocol.isRetryableErrorCode("t3_unavailable"), true);
  assert.equal(protocol.isRetryableErrorCode("sensitive_field"), false);
  assert.equal(protocol.isRetryableErrorCode("bot_not_enabled"), false);
  assert.equal(protocol.isRetryableErrorCode("shared_tab_origin_locked"), false);
});
