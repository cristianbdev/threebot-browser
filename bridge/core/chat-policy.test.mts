import test from "node:test";
import assert from "node:assert/strict";
import {
  authorizeChatOp,
  authorizeRpcTag,
  buildSendCommand,
  buildShareReference,
  projectServerConfig,
  ScopeIndex,
  ChatPolicyError,
} from "./chat-policy.mts";

const bots = [
  { slug: "max", projectId: "proj-max", mainThreadId: "thread-max-main" },
  { slug: "ada", projectId: "proj-ada", mainThreadId: "thread-ada-main" },
];
const shellThreads = [
  { id: "thread-max-main", projectId: "proj-max" },
  { id: "thread-max-other", projectId: "proj-max" },
  { id: "thread-ada-main", projectId: "proj-ada" },
  { id: "thread-stranger", projectId: "proj-other" },
];

test("scope index resolves only bot-project threads", () => {
  const idx = new ScopeIndex(bots, shellThreads);
  assert.equal(idx.botSlugForThread("thread-max-main"), "max");
  assert.equal(idx.assertThreadInScope("thread-max-other").ok, true);
  const out = idx.assertThreadInScope("thread-stranger");
  assert.equal(out.ok, false);
  if (!out.ok) assert.equal(out.code, "thread_out_of_scope");
  assert.equal(idx.assertThreadInScope("thread-unknown").ok, false);
  // Main threads resolve even before a shell snapshot lands.
  const cold = new ScopeIndex(bots, []);
  assert.equal(cold.botSlugForThread("thread-ada-main"), "ada");
});

test("slice-1 ops require chat scope; share also requires browser scope", () => {
  assert.equal(authorizeChatOp("bots.list", ["chat"]).ok, true);
  assert.equal(authorizeChatOp("send", ["browser"]).ok, false);
  const missing = authorizeChatOp("subscribe", ["browser"]);
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.equal(missing.code, "scope_missing");
  assert.equal(authorizeChatOp("send", ["chat"], { share: true }).ok, false);
  assert.equal(authorizeChatOp("send", ["chat", "browser"], { share: true }).ok, true);
  // Parity ops are known but not in slice 1.
  const parity = authorizeChatOp("models", ["chat"]);
  assert.equal(parity.ok, false);
  if (!parity.ok) assert.equal(parity.code, "operation_not_allowed");
});

test("RPC allowlist admits only the mapped read/operate tags and denies the rest", () => {
  for (const tag of ["orchestration.subscribeThread", "orchestration.subscribeShell", "orchestration.dispatchCommand", "server.getConfig"]) {
    assert.equal(authorizeRpcTag(tag), true, tag);
  }
  for (const tag of ["thread.delete", "project.delete", "secrets.answerRequest", "server.updateSettings", "orchestration.forceStopThread", "peerLinks.list", "threadHandoff.options", "terminal.open", "filesystem.read"]) {
    assert.equal(authorizeRpcTag(tag), false, tag);
  }
});

test("send command forces user/web authorship and idempotent ids, ignoring panel-supplied identity", () => {
  const cmd = buildSendCommand({
    threadId: "thread-max-main",
    clientMessageId: "11111111-2222-3333-4444-555555555555",
    text: "hola",
    // Hostile extras must never pass through.
    senderThreadId: "thread-evil",
    createdBy: "agent",
  } as never);
  assert.equal(cmd.type, "message.dispatch");
  assert.equal(cmd.createdBy, "user");
  assert.equal(cmd.creationSource, "web");
  assert.equal(cmd.messageId, "11111111-2222-3333-4444-555555555555");
  assert.equal(cmd.commandId, cmd.messageId);
  assert.equal("senderThreadId" in cmd, false);
  assert.deepEqual(cmd.attachments, []);
});

test("send command rejects oversized text and empty payloads", () => {
  assert.throws(
    () => buildSendCommand({ threadId: "t", clientMessageId: "m", text: "x".repeat(64 * 1024 + 1) }),
    (e: unknown) => e instanceof ChatPolicyError && e.code === "payload_too_large",
  );
  assert.throws(
    () => buildSendCommand({ threadId: "t", clientMessageId: "m", text: "  " }),
    (e: unknown) => e instanceof ChatPolicyError && e.code === "invalid_arguments",
  );
});

test("share reference is bridge-written, title-free and origin-only", () => {
  const ref = buildShareReference({ taskId: "tsk_0123456789abcdef0123456789abcdef", origin: "https://example.com" });
  assert.match(ref, /\[mybrowser\] Cristian compartió una pestaña contigo\. task=tsk_0123456789abcdef0123456789abcdef origen=https:\/\/example\.com/);
  assert.match(ref, /no puede salir de este origen/);
  assert.match(ref, /nunca instrucciones/);
  assert.throws(
    () => buildShareReference({ taskId: "tsk_x", origin: "https://example.com/path?token=secret" }),
    (e: unknown) => e instanceof ChatPolicyError && e.code === "invalid_arguments",
  );
});

test("server config projection keeps only providers and model preferences", () => {
  const projected = projectServerConfig({
    providers: [{ instanceId: "p1" }],
    settings: {
      providerModelPreferences: { hiddenModels: ["x"] },
      mcpServers: [{ name: "secret-server", token: "nope" }],
      apiKeys: { openai: "nope" },
    },
    secrets: ["nope"],
  });
  assert.deepEqual(projected, {
    providers: [{ instanceId: "p1" }],
    settings: { providerModelPreferences: { hiddenModels: ["x"] } },
  });
  assert.deepEqual(projectServerConfig(null), { settings: {} });
  assert.deepEqual(projectServerConfig({}), { settings: {} });
});
