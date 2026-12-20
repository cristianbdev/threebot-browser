import test from "node:test";
import assert from "node:assert/strict";
import { PROTOCOL_VERSION } from "../shared/browser-protocol.mts";
// @ts-ignore - plain JS service-worker modules, imported for their pure helpers
import { checkUrl, isSensitiveDomain, isSensitiveField, needsConfirmation, colorForBotSlug, parseDomainLines, PROTOCOL_VERSION as SW_PROTOCOL_VERSION } from "../extension/src/sw/policy.js";
// @ts-ignore - plain JS service-worker modules
import {
  classifyCdpCommand,
  isDeniedCdpMethod,
  isNoReattachReason,
  parseDebuggerError,
  virtualSessionForTab,
} from "../extension/src/sw/cdp-policy.js";
// @ts-ignore - plain JS service-worker modules
import { createCdpEngine } from "../extension/src/sw/cdp-engine.js";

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

test("B1 CDP policy denies browser-level/cookie/target-discovery methods everywhere and scopes sessions", () => {
  for (const method of [
    "Storage.getCookies", "Storage.setCookies", "Storage.clearCookies",
    "Network.getAllCookies", "Network.getCookies", "Network.setCookie", "Network.clearBrowserCookies",
    "Browser.grantPermissions", "Browser.close", "Browser.crash",
    "Target.createBrowserContext", "Target.attachToTarget", "Target.getTargets", "Target.setDiscoverTargets",
    "Fetch.enable", "Fetch.continueRequest",
  ]) {
    assert.equal(isDeniedCdpMethod(method), true, method);
    assert.equal(classifyCdpCommand({ method, sessionId: virtualSessionForTab(1), tabIds: [1] }).action, "deny", method);
    assert.equal(classifyCdpCommand({ method, tabIds: [1] }).action, "deny", `root ${method}`);
  }
  // Root commands are strictly synthetic; unknown root commands are denied (closes Playwright Ext v0.4.0 leak).
  assert.equal(classifyCdpCommand({ method: "Browser.getVersion" }).action, "synthetic");
  assert.equal(classifyCdpCommand({ method: "Runtime.evaluate" }).action, "deny");
  assert.equal(classifyCdpCommand({ method: "Page.getFrameTree" }).action, "deny");
  // Owned session allows Playwright internal commands; unowned session is denied.
  assert.equal(classifyCdpCommand({ method: "Runtime.evaluate", sessionId: virtualSessionForTab(1), tabIds: [1] }).action, "allow");
  assert.equal(classifyCdpCommand({ method: "Runtime.evaluate", sessionId: virtualSessionForTab(2), tabIds: [1] }).action, "deny");
  // Shared task locks Page.navigate to lockedOrigin and blocks Target.createTarget.
  assert.equal(
    classifyCdpCommand({
      method: "Page.navigate", params: { url: "https://evil.example/" },
      sessionId: virtualSessionForTab(1), tabIds: [1], taskKind: "shared", lockedOrigin: "https://app.example",
    }).action,
    "deny",
  );
  assert.equal(
    classifyCdpCommand({ method: "Target.createTarget", params: { url: "https://app.example/" }, taskKind: "shared", tabIds: [1] }).action,
    "deny",
  );
  // Session allowlist (ARGUS-07): Network.setExtraHTTPHeaders, Debugger.enable etc. are denied;
  // Target.getTargetInfo on own tab returns synthetic sessionTargetInfo (ARGUS-08).
  assert.equal(classifyCdpCommand({ method: "Network.setExtraHTTPHeaders", sessionId: virtualSessionForTab(1), tabIds: [1] }).action, "deny");
  assert.equal(classifyCdpCommand({ method: "Network.getResponseBody", sessionId: virtualSessionForTab(1), tabIds: [1] }).action, "deny");
  assert.equal(classifyCdpCommand({ method: "Debugger.enable", sessionId: virtualSessionForTab(1), tabIds: [1] }).action, "deny");
  assert.equal(classifyCdpCommand({ method: "Page.captureSnapshot", sessionId: virtualSessionForTab(1), tabIds: [1] }).action, "deny");
  assert.equal(classifyCdpCommand({ method: "Page.getResourceContent", sessionId: virtualSessionForTab(1), tabIds: [1] }).action, "deny");
  assert.equal(classifyCdpCommand({ method: "Target.getTargetInfo", sessionId: virtualSessionForTab(1), tabIds: [1] }).action, "synthetic");
  assert.equal(classifyCdpCommand({ method: "Target.getTargetInfo", params: { targetId: "999" }, sessionId: virtualSessionForTab(1), tabIds: [1] }).action, "deny");
  // BringToFront / activateTarget are no-ops so automation does not steal focus.
  assert.equal(classifyCdpCommand({ method: "Page.bringToFront", sessionId: virtualSessionForTab(1), tabIds: [1] }).action, "noop");
  assert.equal(isNoReattachReason("canceled_by_user"), true);
  assert.equal(isNoReattachReason("target_closed"), false);
  assert.deepEqual(parseDebuggerError(new Error('{"code":-32000,"message":"No node found"}')), { code: -32000, message: "No node found" });
});

test("CDP engine refuses denied methods without touching the debugger API", async () => {
  const calls: unknown[] = [];
  const engine = createCdpEngine({
    attach: async () => { calls.push("attach"); },
    detach: async () => { calls.push("detach"); return true; },
    sendCommand: async (...args: unknown[]) => { calls.push(args); return { ok: true }; },
  });
  await assert.rejects(() => engine.send({ tabId: 1 }, "Storage.getCookies", {}), /denied|not allowed/i);
  assert.deepEqual(calls, []);
  const out = await engine.send({ tabId: 1 }, "Page.getFrameTree", {});
  assert.deepEqual(out, { ok: true });
  assert.equal(calls.length, 1);
});
