import test from "node:test";
import assert from "node:assert/strict";
import { PROTOCOL_VERSION } from "../shared/browser-protocol.mts";
// @ts-ignore - plain JS service-worker modules, imported for their pure helpers
import { checkUrl, isSensitiveDomain, isSensitiveField, needsConfirmation, colorForBotSlug, parseDomainLines, PROTOCOL_VERSION as SW_PROTOCOL_VERSION } from "../extension/src/sw/policy.js";
// @ts-ignore - plain JS service-worker modules
import { CDP_ALLOWLIST, createCdpEngine, isAllowedCdpMethod } from "../extension/src/sw/cdp-engine.js";

test("SW policy mirrors protocol v2 and the hard scheme denylist", () => {
  assert.equal(SW_PROTOCOL_VERSION, PROTOCOL_VERSION);
  assert.equal(checkUrl("chrome://settings").blocked, true);
  assert.equal(checkUrl("file:///etc/passwd").blocked, true);
  assert.equal(checkUrl("https://bank.example.com/", ["bank.example.com"]).blocked, true);
  assert.equal(checkUrl("https://bank.example.com/", []).blocked, false);
});

test("sensitive domains default to empty and match by host suffix", () => {
  assert.equal(isSensitiveDomain("https://bank.example.com/", []), false);
  assert.equal(isSensitiveDomain("https://sub.bank.example.com/", ["bank.example.com"]), true);
  assert.equal(isSensitiveDomain("https://example.com/", ["bank.example.com"]), false);
});

test("sensitive field detection: password, autocomplete families, name/id patterns", () => {
  assert.equal(isSensitiveField({ type: "password" }), true);
  assert.equal(isSensitiveField({ autocomplete: "current-password" }), true);
  assert.equal(isSensitiveField({ autocomplete: "one-time-code" }), true);
  assert.equal(isSensitiveField({ autocomplete: "cc-number" }), true);
  assert.equal(isSensitiveField({ name: "user_password" }), true);
  assert.equal(isSensitiveField({ id: "otp-input" }), true);
  assert.equal(isSensitiveField({ name: "search", type: "text", autocomplete: "off" }), false);
});

test("consequential heuristic: bot flag, verbs es/en/no, sensitive domain, file input", () => {
  assert.equal(needsConfirmation({ consequential: true }).needed, true);
  assert.equal(needsConfirmation({ accessibleName: "Enviar mensaje" }).needed, true);
  assert.equal(needsConfirmation({ accessibleName: "Send" }).needed, true);
  assert.equal(needsConfirmation({ accessibleName: "Betal nå" }).needed, true);
  assert.equal(needsConfirmation({ accessibleName: "Delete account" }).needed, true);
  assert.equal(needsConfirmation({ accessibleName: "Les mer" }).needed, false);
  assert.equal(needsConfirmation({ sensitiveDomain: true }).needed, true);
  assert.equal(needsConfirmation({ isFileInput: true }).needed, true);
});

test("bot group color is deterministic and from the nine Chrome colors", () => {
  const colors = new Set(["purple", "blue", "cyan", "green", "orange", "pink", "yellow", "red", "grey"]);
  for (const slug of ["max", "ada", "bolt", "dex"]) {
    assert.ok(colors.has(colorForBotSlug(slug)), slug);
    assert.equal(colorForBotSlug(slug), colorForBotSlug(slug));
  }
});

test("domain lines parse pasted lists", () => {
  assert.deepEqual(parseDomainLines("Bank.example.com\nhttps://x.com/a, .y.com"), ["bank.example.com", "x.com", "y.com"]);
});

test("CDP allowlist is frozen, contains the Ada §5.3 set and nothing dangerous", () => {
  assert.equal(Object.isFrozen(CDP_ALLOWLIST), true);
  for (const method of [
    "Accessibility.getFullAXTree", "DOM.describeNode", "DOM.getBoxModel",
    "Input.dispatchMouseEvent", "Input.insertText", "Page.navigate",
    "Page.captureScreenshot", "Target.setAutoAttach",
  ]) {
    assert.equal(isAllowedCdpMethod(method), true, method);
  }
  for (const method of [
    "Runtime.evaluate", "Runtime.callFunctionOn", "Network.enable", "Fetch.enable",
    "Storage.getCookies", "Cookie.getAll", "Browser.close", "Target.createTarget", "Emulation.setDeviceMetricsOverride",
  ]) {
    assert.equal(isAllowedCdpMethod(method), false, method);
  }
});

test("CDP engine refuses forbidden methods without touching the debugger API", async () => {
  const calls: unknown[] = [];
  const engine = createCdpEngine({
    attach: async () => { calls.push("attach"); },
    detach: async () => { calls.push("detach"); return true; },
    sendCommand: async (...args: unknown[]) => { calls.push(args); return { ok: true }; },
  });
  await assert.rejects(() => engine.call(1, "Runtime.evaluate", { expression: "1" }), /not allowed/);
  assert.deepEqual(calls, []);
  const out = await engine.call(1, "Page.getFrameTree", {});
  assert.deepEqual(out, { ok: true });
  assert.equal(calls.length, 1);
});
