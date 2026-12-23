// v0.9.0 service-worker harness: loads the REAL extension/src/sw/sw.js under a chrome.*
// mock to verify approval attempts (T-10..T-14), embedMode/upstream (T-15), slug
// migration and overlay activity lifecycle (T-19..T-24).
// Usage: node sw-v09-harness.mjs <repo-root> <case>
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import path from "node:path";

// Keep the harness locale deterministic regardless of the host OS language
// (default config.locale is "auto", which otherwise follows navigator.language).
try {
  Object.defineProperty(globalThis, "navigator", { value: { language: "en-US" }, configurable: true });
} catch {
  try { globalThis.navigator.language = "en-US"; } catch { /* ignore */ }
}

const root = process.argv[2];
const which = process.argv[3];
const realNow = Date.now.bind(Date);
let virtualOffset = 0;
Date.now = () => realNow() + virtualOffset;
const realSetTimeout = globalThis.setTimeout.bind(globalThis);
// Accelerate only long timers (>=1s) by also advancing the virtual clock, so 3s legacy
// acting, 60s activity expiry and 10min approval TTL are testable without waiting.
globalThis.setTimeout = (fn, ms = 0, ...args) => {
  if (typeof ms === "number" && (ms === 3000 || (ms >= 50000 && ms !== 120000))) {
    return realSetTimeout(() => {
      virtualOffset += ms;
      fn(...args);
    }, 120);
  }
  return realSetTimeout(fn, ms, ...args);
};
const sleep = (ms) => new Promise((r) => realSetTimeout(r, ms));

const listeners = {};
const ev = (name) => ({ addListener: (fn) => { (listeners[name] ||= []).push(fn); } });
const fire = async (name, ...args) => { for (const fn of listeners[name] || []) await fn(...args); };

const CRED = "tbd1.abcdef0123456789." + "A".repeat(43);
const DEVICE_ID = "abcdef0123456789";
const TASK_ID = "tsk_" + "a".repeat(32);
const storageSession = {};
const storageLocal = { tbConfig: null };
const overlayApi = { sets: [], actions: [], sends: [] };
const APPROVAL_HTML = "http://127.0.0.1:3780/";

function baseConfig(overrides = {}) {
  return {
    bridgeWssUrl: "ws://127.0.0.1:3791/ws",
    threebotUrl: "http://127.0.0.1:3780/",
    deviceId: "dev_1",
    token: "device-token",
    deviceName: "Harness",
    allowAllBots: true,
    enabledBots: [],
    blockedBots: [],
    blockedDomains: [],
    sensitiveDomains: [],
    savedGrants: [],
    theme: "auto",
    threebotCredential: null,
    threebotDeviceId: null,
    threebotCredentialOrigin: null,
    compatAllTabs: false,
    embedMode: "unknown",
    ...overrides,
  };
}

if (which.startsWith("approval_") || which === "upstream_absent" || which === "slug_migration_sw") {
  if (which === "approval_precred" || which === "approval_supersede" || which === "approval_ttl" || which === "approval_origin" || which === "approval_no_secret") {
    storageLocal.tbConfig = baseConfig({
      threebotCredential: CRED,
      threebotDeviceId: DEVICE_ID,
      threebotCredentialOrigin: "http://127.0.0.1:3780",
      embedMode: "present",
    });
  } else if (which === "upstream_absent") {
    storageLocal.tbConfig = baseConfig({ embedMode: "absent" });
  } else if (which === "slug_migration_sw") {
    storageLocal.tbConfig = baseConfig({
      blockedBots: ["Tester", "tester", "../bad"],
      enabledBots: ["Tester", "tester", "max", "MAX"],
      savedGrants: [
        { id: "g1", botSlug: "Tester", action: "evaluate", scope: "origin", origin: "https://a.example", createdAt: 1 },
        { id: "g2", botSlug: "max", action: "evaluate", scope: "origin", origin: "https://a.example", createdAt: 2 },
      ],
    });
  }
}

if (which.startsWith("overlay_") || which === "confirm_locale") {
  const shared = {
    taskId: TASK_ID,
    botSlug: "tester",
    kind: which.endsWith("_shared") ? "shared" : "own",
    state: "standby",
    epoch: 1,
    groupId: null,
    lockedOrigin: which.endsWith("_shared") ? "https://example.com" : null,
    clientMessageId: null,
    endReason: null,
    titleHint: "",
    tabs: [{ tabId: 7, origin: "https://example.com", host: "example.com", titleUntrusted: "Example" }],
    createdAt: 1,
    lastCommandAt: 1,
  };
  storageSession.tbTasks = { [TASK_ID]: shared };
  storageLocal.tbConfig = baseConfig({ embedMode: "present" });
}

let overlayCtxId = 40;
const contextSends = [];

globalThis.chrome = {
  debugger: {
    onDetach: ev("debugger.onDetach"),
    onEvent: ev("debugger.onEvent"),
    attach: async () => {},
    detach: async () => {},
    getTargets: async () => [],
    sendCommand: async (target, method, params) => {
      if (which.startsWith("overlay_") || which === "confirm_locale") {
        if (method === "Runtime.evaluate" && params?.contextId === overlayCtxId) {
          const expr = String(params.expression || "");
          const setMatch = /__tbOverlay\s*&&\s*globalThis\.__tbOverlay\.setState\((\{.*\})\);?$/s.exec(expr);
          const actMatch = /__tbOverlay\s*&&\s*globalThis\.__tbOverlay\.showAction\((\{.*\})\);?$/s.exec(expr);
          if (setMatch) overlayApi.sets.push({ at: Date.now(), payload: JSON.parse(setMatch[1]) });
          else if (actMatch) overlayApi.actions.push({ at: Date.now(), payload: JSON.parse(actMatch[1]) });
        }
        if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "frame-1" } } };
        if (method === "Page.createIsolatedWorld") return { executionContextId: overlayCtxId };
      }
      return {};
    },
  },
  storage: {
    local: {
      get: async (key) => {
        if (key == null) return JSON.parse(JSON.stringify(storageLocal));
        if (typeof key === "string") return { [key]: JSON.parse(JSON.stringify(storageLocal[key])) };
        return {};
      },
      set: async (obj) => { Object.assign(storageLocal, JSON.parse(JSON.stringify(obj))); },
    },
    session: {
      get: async (key) => {
        if (key == null) return JSON.parse(JSON.stringify(storageSession));
        if (typeof key === "string") return key in storageSession ? { [key]: JSON.parse(JSON.stringify(storageSession[key])) } : {};
        return {};
      },
      set: async (obj) => { Object.assign(storageSession, JSON.parse(JSON.stringify(obj))); },
      remove: async (key) => { delete storageSession[key]; },
    },
  },
  tabs: {
    TAB_ID_NONE: -1,
    onCreated: ev("tabs.onCreated"), onUpdated: ev("tabs.onUpdated"), onRemoved: ev("tabs.onRemoved"), onActivated: ev("tabs.onActivated"),
    get: async (id) => ({ id, url: "https://example.com/", title: "Example", status: "complete", windowId: 1 }),
    query: async () => [], create: async () => ({ id: 99 }), group: async () => 1, remove: async () => {},
  },
  tabGroups: { onRemoved: ev("tabGroups.onRemoved"), update: async () => {} },
  windows: { get: async () => ({ type: "normal" }), getLastFocused: async () => ({ id: 1 }) },
  commands: { onCommand: ev("commands.onCommand") },
  alarms: { onAlarm: ev("alarms.onAlarm"), create: () => Promise.resolve() },
  idle: { onStateChanged: ev("idle.onStateChanged") },
  notifications: {
    onButtonClicked: ev("notifications.onButtonClicked"), onClosed: ev("notifications.onClosed"),
    create: async () => "n", clear: async () => {},
  },
  runtime: {
    onConnect: ev("runtime.onConnect"), onMessage: ev("runtime.onMessage"), onMessageExternal: ev("runtime.onMessageExternal"),
    onInstalled: ev("runtime.onInstalled"), onStartup: ev("runtime.onStartup"),
    getManifest: () => ({ version: "0.9.0" }), lastError: undefined,
    id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    getURL: (p) => `chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/${p}`,
  },
  declarativeNetRequest: { updateSessionRules: async () => {}, getSessionRules: async () => [] },
  permissions: { contains: async () => true, onRemoved: ev("permissions.onRemoved") },
  action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {}, setTitle: async () => {} },
  sidePanel: { setPanelBehavior: () => {} },
};

globalThis.fetch = async (url) => {
  if (String(url).includes("/src/overlay/page-overlay.js")) {
    return { ok: true, text: async () => "/* overlay source */" };
  }
  return { ok: false, status: 404, text: async () => "", json: async () => ({}) };
};

class FakeWS {
  static OPEN = 1;
  static CONNECTING = 0;
  static instances = [];
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.l = {};
    this.sent = [];
    FakeWS.instances.push(this);
    realSetTimeout(() => {
      if (this.readyState !== 0) return;
      this.readyState = 1;
      this.emit("open", {});
    }, 1);
  }
  addEventListener(n, fn) { (this.l[n] ||= []).push(fn); }
  emit(n, e) { for (const fn of this.l[n] || []) fn(e); }
  send(s) { this.sent.push(JSON.parse(s)); }
  close(code = 1000, reason = "") {
    if (this.readyState === 3) return;
    this.readyState = 3;
    realSetTimeout(() => this.emit("close", { code, reason }), 0);
  }
  deliver(obj) { this.emit("message", { data: JSON.stringify({ v: 2, ...obj }) }); }
}
globalThis.WebSocket = FakeWS;

function runtimeMessage(msg, sender = { id: chrome.runtime.id }) {
  return new Promise((resolve) => {
    const fn = (listeners["runtime.onMessage"] || [])[0];
    const timer = realSetTimeout(() => resolve({ __timeout: true }), 3000);
    fn(msg, sender, (res) => { clearTimeout(timer); resolve(res); });
  });
}

function externalMessage(msg, sender) {
  return new Promise((resolve) => {
    const fn = (listeners["runtime.onMessageExternal"] || [])[0];
    const timer = realSetTimeout(() => resolve({ __timeout: true }), 3000);
    fn(msg, sender, (res) => { clearTimeout(timer); resolve(res); });
  });
}

async function waitFor(label, fn, timeoutMs = 3000) {
  const deadline = realNow() + timeoutMs;
  while (realNow() < deadline) {
    const v = await fn();
    if (v) return v;
    await sleep(5);
  }
  throw new Error(`timeout waiting for ${label} ${which.startsWith("overlay_") ? JSON.stringify({ sets: overlayApi.sets, actions: overlayApi.actions, state: await getState().catch(() => null) }) : ""}`);
}

const getState = async () => (await runtimeMessage({ type: "getState" })).state;
const lastSocket = () => FakeWS.instances[FakeWS.instances.length - 1];
const parseNonceFromUrl = (url) => new URL(url).hash.slice(1).split("&").reduce((acc, kv) => {
  const [k, v] = kv.split("=");
  acc[k] = decodeURIComponent(v || "");
  return acc;
}, {});

await import(pathToFileURL(path.join(root, "extension/src/sw/sw.js")).href + `?v09=${which}`);
await sleep(25);

const EXTERNAL_SENDER = { origin: "http://127.0.0.1:3780", url: APPROVAL_HTML };
const validCredentialMessage = (nonce) => ({
  type: "threebot:device-credential", v: 1, nonce, deviceId: DEVICE_ID, credential: CRED,
});

if (which === "approval_precred") {
  const res = await runtimeMessage({ type: "beginThreebotPairing" });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(typeof res.attemptId, "string");
  assert.match(res.verificationCode, /^[A-HJ-NP-Z2-9]{4}$/);
  assert.match(res.approvalUrl, /^http:\/\/127\.0\.0\.1:3780\/\?pair-browser=1#ext=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa&n=/);
  const params = parseNonceFromUrl(res.approvalUrl);
  assert.equal(params.c, res.verificationCode);
  let state = await getState();
  assert.equal(state.dnrReady, true, "dnrReady exposed in public state after DNR rule install");
  assert.equal(state.locale, "auto", "default locale preference is auto");
  assert.equal(state.threebotPaired, true, "pre-existing credential");
  assert.equal(state.threebotApproval?.attemptId, res.attemptId);
  assert.equal(state.threebotApproval?.status, "pending");
  assert.equal("nonce" in state.threebotApproval, false);
  const approved = await externalMessage(validCredentialMessage(params.n), EXTERNAL_SENDER);
  assert.equal(approved.ok, true, JSON.stringify(approved));
  state = await getState();
  assert.equal(state.threebotApproval?.attemptId, res.attemptId);
  assert.equal(state.threebotApproval?.status, "approved");
  assert.equal(state.threebotApproval?.reason, null);
  assert.equal(typeof state.threebotApproval?.endedAt, "number");
  assert.equal(state.threebotApproval?.verificationCode, res.verificationCode);
  const upd = await runtimeMessage({ type: "updateSettings", locale: "es" });
  assert.equal(upd.ok, true);
  assert.equal((await getState()).locale, "es");
  const updBack = await runtimeMessage({ type: "updateSettings", locale: "auto" });
  assert.equal(updBack.ok, true);
  assert.equal((await getState()).locale, "auto");
  const synced = await runtimeMessage({ type: "syncLocale", locale: "ja-JP" });
  assert.equal(synced.ok, true);
  assert.equal(synced.locale, "ja");
  console.log("SWV09_OK", which);
} else if (which === "approval_supersede") {
  const first = await runtimeMessage({ type: "beginThreebotPairing" });
  const n1 = parseNonceFromUrl(first.approvalUrl).n;
  const second = await runtimeMessage({ type: "beginThreebotPairing" });
  assert.equal(second.ok, true);
  assert.notEqual(second.attemptId, first.attemptId);
  const n2 = parseNonceFromUrl(second.approvalUrl).n;
  let state = await getState();
  assert.equal(state.threebotApproval?.attemptId, second.attemptId);
  assert.equal(state.threebotApproval?.status, "pending");
  // Old nonce is dead; bad_nonce must not alter the active second attempt.
  const oldRes = await externalMessage(validCredentialMessage(n1), EXTERNAL_SENDER);
  assert.equal(oldRes.ok, false);
  assert.equal(oldRes.error, "bad_nonce");
  state = await getState();
  assert.equal(state.threebotApproval?.attemptId, second.attemptId);
  assert.equal(state.threebotApproval?.status, "pending");
  const badSender = await externalMessage(validCredentialMessage(n2), { origin: "https://evil.example", url: "https://evil.example/" });
  assert.equal(badSender.error, "bad_sender");
  const badMessage = await externalMessage({ type: "nope", v: 1 }, EXTERNAL_SENDER);
  assert.equal(badMessage.error, "bad_message");
  const badCred = await externalMessage({ ...validCredentialMessage(n2), credential: "tbd1." + DEVICE_ID + ".short" }, EXTERNAL_SENDER);
  assert.equal(badCred.error, "bad_credential");
  state = await getState();
  assert.equal(state.threebotApproval?.status, "pending");
  const ok = await externalMessage(validCredentialMessage(n2), EXTERNAL_SENDER);
  assert.equal(ok.ok, true);
  state = await getState();
  assert.equal(state.threebotApproval?.status, "approved");
  console.log("SWV09_OK", which);
} else if (which === "approval_ttl") {
  const res = await runtimeMessage({ type: "beginThreebotPairing" });
  const n1 = parseNonceFromUrl(res.approvalUrl).n;
  let state = await getState();
  assert.equal(state.threebotApproval?.status, "pending");
  const expired = await waitFor("approval expired", async () => {
    const s = await getState();
    return s.threebotApproval?.status === "expired" ? s : null;
  }, 2000);
  assert.equal(expired.threebotApproval.reason, "ttl");
  assert.equal(typeof expired.threebotApproval.endedAt, "number");
  assert.equal(JSON.stringify(storageSession.tbThreebotApproval).includes(n1), false, "nonce cleared on expiry");
  const late = await externalMessage(validCredentialMessage(n1), EXTERNAL_SENDER);
  assert.equal(late.ok, false);
  assert.equal(late.error, "bad_nonce");
  state = await getState();
  assert.equal(state.threebotApproval?.status, "expired");
  console.log("SWV09_OK", which);
} else if (which === "approval_origin") {
  const res = await runtimeMessage({ type: "beginThreebotPairing" });
  const n1 = parseNonceFromUrl(res.approvalUrl).n;
  const upd = await runtimeMessage({ type: "updateSettings", threebotUrl: "https://new.example/" });
  assert.equal(upd.ok, true);
  let state = await getState();
  assert.equal(state.threebotApproval?.status, "cancelled");
  assert.equal(state.threebotApproval?.reason, "origin_changed");
  assert.equal(state.threebotUrl, "https://new.example/");
  const oldSender = await externalMessage(validCredentialMessage(n1), EXTERNAL_SENDER);
  assert.equal(oldSender.ok, false);
  assert.equal(oldSender.error, "bad_sender");
  const newSender = await externalMessage(validCredentialMessage(n1), { origin: "https://new.example", url: "https://new.example/" });
  assert.equal(newSender.ok, false);
  assert.equal(newSender.error, "bad_nonce");
  state = await getState();
  assert.equal(state.threebotApproval?.status, "cancelled");
  console.log("SWV09_OK", which);
} else if (which === "approval_no_secret") {
  const res = await runtimeMessage({ type: "beginThreebotPairing" });
  const params = parseNonceFromUrl(res.approvalUrl);
  assert.ok(params.n);
  const state = await getState();
  const publicJson = JSON.stringify(state);
  const localJson = JSON.stringify(storageLocal);
  const eventsJson = JSON.stringify(state.recentEvents);
  for (const [label, text] of [["getPublicState", publicJson], ["storage.local", localJson], ["recentEvents", eventsJson]]) {
    assert.equal(text.includes(params.n), false, `${label} must not contain the nonce`);
  }
  assert.equal(Object.prototype.hasOwnProperty.call(state.threebotApproval, "nonce"), false);
  assert.equal(state.threebotApproval.status, "pending");
  console.log("SWV09_OK", which);
} else if (which === "upstream_absent") {
  const state = await getState();
  assert.equal(state.paired, true);
  assert.equal(state.threebotPaired, false);
  assert.equal(state.embedMode, "absent");
  assert.equal(state.setupComplete, true);
  assert.equal(state.threebotApproval, null);
  const begin = await runtimeMessage({ type: "beginThreebotPairing" });
  assert.equal(begin.ok, false);
  assert.equal(begin.error, "embed_absent");
  console.log("SWV09_OK", which);
} else if (which === "slug_migration_sw") {
  const state = await getState();
  assert.deepEqual(state.blockedBots, ["tester"]);
  assert.deepEqual(state.enabledBots, ["max"]);
  assert.deepEqual(state.savedGrants.map((g) => g.botSlug), ["max"]);
  const local = JSON.parse(JSON.stringify(storageLocal.tbConfig));
  assert.deepEqual(local.blockedBots, ["tester"]);
  assert.deepEqual(local.enabledBots, ["max"]);
  // blocked wins over enabled on device policy.
  const blockedSlug = await runtimeMessage({ type: "enableBot", botSlug: "Tester" });
  assert.equal(blockedSlug.ok, false, "enableBot rejects uppercase identity");
  const disable = await runtimeMessage({ type: "disableBot", botSlug: "Tester" });
  assert.equal(disable.ok, true);
  assert.equal(disable.blockedBots.includes("tester"), true);
  console.log("SWV09_OK", which);
} else if (which.startsWith("overlay_") || which === "confirm_locale") {
  const sock = lastSocket();
  await waitFor("ws open", () => sock.readyState === 1 && sock.sent.some((m) => m.type === "hello"));
  // Attach the task tab through the real synthetic root CDP command.
  sock.deliver({ type: "cdp.send", cdpId: "att", taskId: TASK_ID, epoch: 1, method: "Target.setAutoAttach", params: { flatten: true } });
  await waitFor("tab attached + initial overlay state", () => overlayApi.sets.length > 0 || overlayApi.sends.length > 0, 3000);
  const flush = () => sleep(30);
  const clearEvents = () => { overlayApi.sets.length = 0; overlayApi.actions.length = 0; };
  const waitForSet = async (predicate, timeoutMs = 3000) => waitFor("setState", () => overlayApi.sets.find(predicate) ?? null, timeoutMs);

  if (which === "confirm_locale") {
    const sync = await runtimeMessage({ type: "syncLocale", locale: "es-MX" });
    assert.equal(sync.ok, true);
    sock.deliver({
      type: "cmd", id: "cf-1",
      cmd: { taskId: TASK_ID, epoch: 1, op: "confirm", args: { tabId: 7, actionLabel: "run script (isolated world, 12 B, sha256:abcdef0123)", consequential: true } },
    });
    const conf1 = await waitFor("pending confirmation localized es", async () => (await getState()).pendingConfirmations?.[0] ?? null, 3000);
    assert.equal(conf1.actionLabel, "ejecutar script (mundo aislado, 12 B, sha256:abcdef0123)");
    await runtimeMessage({ type: "confirmResult", id: conf1.id, decision: "denied", approved: false });
    sock.deliver({
      type: "cmd", id: "cf-2",
      cmd: { taskId: TASK_ID, epoch: 1, op: "confirm", args: { tabId: 7, actionLabel: 'click on "Normal Button"', consequential: true } },
    });
    const conf2 = await waitFor("pending confirmation click localized es", async () => {
      const list = (await getState()).pendingConfirmations || [];
      return list.find((c) => c.id !== conf1.id && c.actionLabel === "hacer clic en «Normal Button»") ?? null;
    }, 3000);
    await runtimeMessage({ type: "confirmResult", id: conf2.id, decision: "denied", approved: false });
    await runtimeMessage({ type: "updateSettings", locale: "en" });
    sock.deliver({
      type: "cmd", id: "cf-3",
      cmd: { taskId: TASK_ID, epoch: 1, op: "confirm", args: { tabId: 7, actionLabel: 'type into "Rich Editor"', consequential: true } },
    });
    const conf3 = await waitFor("pending confirmation localized en", async () => (await getState()).pendingConfirmations?.[0] ?? null, 3000);
    assert.equal(conf3.actionLabel, 'type into "Rich Editor"');
    await runtimeMessage({ type: "confirmResult", id: conf3.id, decision: "denied", approved: false });
    console.log("SWV09_OK", which);
  } else if (which === "overlay_normal") {
    clearEvents();
    sock.deliver({ type: "overlay.action", taskId: TASK_ID, tabId: 7, activityId: "a1", label: "Leyendo página…", kind: "snapshot" });
    const acting = await waitFor("acting state", async () => (await getState()).tasks[0]?.acting === true && overlayApi.sets.find((e) => e.payload.mode === "acting" && e.payload.actionLabel === "Reading page…"), 1000);
    assert.ok(acting);
    await flush();
    const doneAt = Date.now();
    sock.deliver({ type: "overlay.done", taskId: TASK_ID, tabId: 7, activityId: "a1", outcome: "ok" });
    const standby = await waitFor("standby after settle", () => overlayApi.sets.find((e) => e.payload.mode === "standby" && e.at >= doneAt), 4000);
    const elapsed = standby.at - doneAt;
    assert.ok(elapsed >= 2300 && elapsed <= 2650, `settle must be ~2400ms, got ${elapsed}`);
    const state = await getState();
    assert.equal(state.tasks[0]?.acting, false);
    assert.equal(standby.payload.labels?.done, "✓ Done");
    assert.equal(standby.payload.labels?.sharedWith, "Shared with {bot}");
    const sync = await runtimeMessage({ type: "syncLocale", locale: "es-MX" });
    assert.equal(sync.locale, "es");
    await waitForSet((e) => e.payload.labels?.done === "✓ Listo" && e.payload.labels?.standby === "En espera", 2000);
    sock.deliver({ type: "overlay.action", taskId: TASK_ID, tabId: 7, activityId: "a-es", label: "Reading page…", kind: "snapshot" });
    await waitForSet((e) => e.payload.mode === "acting" && e.payload.actionLabel === "Leyendo página…", 2000);
    console.log("SWV09_OK", which, elapsed);
  } else if (which === "overlay_burst") {
    clearEvents();
    sock.deliver({ type: "overlay.action", taskId: TASK_ID, tabId: 7, activityId: "a1", label: "Uno", kind: "snapshot" });
    await waitForSet((e) => e.payload.mode === "acting");
    await flush();
    sock.deliver({ type: "overlay.done", taskId: TASK_ID, tabId: 7, activityId: "a1", outcome: "ok" });
    await sleep(300);
    sock.deliver({ type: "overlay.action", taskId: TASK_ID, tabId: 7, activityId: "a2", label: "Dos", kind: "snapshot" });
    await sleep(300);
    sock.deliver({ type: "overlay.done", taskId: TASK_ID, tabId: 7, activityId: "a2", outcome: "ok" });
    await waitForSet((e) => e.payload.mode === "standby", 4000);
    const stayedActing = (await getState()).tasks[0]?.acting === true;
    await waitFor("final standby", async () => (await getState()).tasks[0]?.acting === false, 4000);
    const modes = overlayApi.sets.map((e) => e.payload.mode);
    assert.equal(modes.includes("standby"), true, JSON.stringify(modes));
    assert.equal(modes.filter((m) => m === "standby").length, 1, `no intermediate standby in burst: ${JSON.stringify(modes)}`);
    // ensure acting did not drop between done a1 and action a2 (300ms < 700ms settle)
    const firstStandbyIndex = modes.indexOf("standby");
    const lastActingIndex = modes.lastIndexOf("acting");
    assert.ok(lastActingIndex < firstStandbyIndex, `no standby before final acting: ${JSON.stringify(overlayApi.sets)}`);
    void stayedActing;
    console.log("SWV09_OK", which);
  } else if (which === "overlay_lost_done") {
    clearEvents();
    sock.deliver({ type: "overlay.action", taskId: TASK_ID, tabId: 7, activityId: "lost", label: "Leyendo página…", kind: "snapshot" });
    await waitForSet((e) => e.payload.mode === "acting");
    const standby = await waitForSet((e) => e.payload.mode === "standby", 1500);
    assert.ok(standby);
    assert.equal((await getState()).tasks[0]?.acting, false);
    // Watchdog tick also purges and never crashes.
    await fire("alarms.onAlarm", { name: "threebot-browser-watchdog" });
    console.log("SWV09_OK", which);
  } else if (which === "overlay_human") {
    clearEvents();
    sock.deliver({ type: "overlay.action", taskId: TASK_ID, tabId: 7, activityId: "a1", label: "Uno", kind: "snapshot" });
    await waitForSet((e) => e.payload.mode === "acting");
    const take = await runtimeMessage({ type: "takeOver", taskId: TASK_ID });
    assert.equal(take.ok, true);
    await waitForSet((e) => e.payload.mode === "human_control");
    const before = overlayApi.sets.length;
    sock.deliver({ type: "overlay.action", taskId: TASK_ID, tabId: 7, activityId: "a2", label: "Dos", kind: "snapshot" });
    await sleep(80);
    assert.equal(overlayApi.sets.length, before, "action during human_control ignored");
    assert.equal((await getState()).tasks[0]?.state, "human_control");
    await runtimeMessage({ type: "handBack", taskId: TASK_ID });
    await waitForSet((e) => e.payload.mode === "standby");
    sock.deliver({ type: "overlay.done", taskId: TASK_ID, tabId: 7, activityId: "a2", outcome: "ok" });
    await sleep(120);
    assert.equal((await getState()).tasks[0]?.acting, false, "late done after handBack must not start acting");
    assert.equal(overlayApi.sets.some((e) => e.payload.mode === "acting"), true, "only the pre-takeover acting");
    const last = overlayApi.sets[overlayApi.sets.length - 1];
    assert.notEqual(last.payload.mode, "acting");
    console.log("SWV09_OK", which);
  } else if (which === "overlay_legacy") {
    clearEvents();
    sock.deliver({ type: "overlay.action", taskId: TASK_ID, tabId: 7, label: "Viejo", kind: "snapshot" });
    await waitForSet((e) => e.payload.mode === "acting" && e.payload.actionLabel === "Reading page…");
    const actingNow = (await getState()).tasks[0]?.acting;
    assert.equal(actingNow, true);
    await waitForSet((e) => e.payload.mode === "standby", 1500);
    assert.equal((await getState()).tasks[0]?.acting, false);
    console.log("SWV09_OK", which);
  } else if (which === "overlay_order") {
    clearEvents();
    sock.deliver({ type: "overlay.action", taskId: TASK_ID, tabId: 7, activityId: "a1", label: "Uno", kind: "snapshot" });
    await waitForSet((e) => e.payload.mode === "acting");
    await waitFor("showAction recorded", () => overlayApi.actions.some((a) => a.payload.label === "Reading page…"), 1000);
    const doneAt = Date.now();
    sock.deliver({ type: "overlay.done", taskId: TASK_ID, tabId: 7, activityId: "a1", outcome: "ok" });
    await waitForSet((e) => e.payload.mode === "standby" && e.at >= doneAt, 4000);
    const actionIdx = overlayApi.actions.findIndex((a) => a.payload.label === "Reading page…");
    const standbyIdx = overlayApi.sets.findIndex((e) => e.payload.mode === "standby" && e.at >= doneAt);
    assert.ok(actionIdx >= 0, "showAction recorded");
    assert.ok(standbyIdx >= 0, "standby recorded");
    assert.ok(overlayApi.actions[actionIdx].at <= overlayApi.sets[standbyIdx].at, "queued standby never runs before earlier showAction");
    console.log("SWV09_OK", which);
  } else {
    throw new Error(`unknown overlay case ${which}`);
  }
} else {
  throw new Error(`unknown case ${which}`);
}
process.exit(0);
