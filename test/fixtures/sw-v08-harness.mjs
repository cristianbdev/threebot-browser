// v0.8.0 service-worker harness: loads the REAL extension/src/sw/sw.js under a chrome.*
// mock to test ADA-08 (threebotUrl fixed at pairing/welcome) and requestBotMcpConfig
// (no persistence, no logs, gesture + feature gates, never via onMessageExternal).
// Usage: node sw-v08-harness.mjs <repo-root> <case>
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import path from "node:path";

const root = process.argv[2];
const which = process.argv[3];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SECRET = "Bearer tbb1.tester." + "a1b2c3d4".repeat(8);

const listeners = {};
const ev = (name) => ({ addListener: (fn) => { (listeners[name] ||= []).push(fn); } });
const fire = async (name, ...args) => { for (const fn of listeners[name] || []) await fn(...args); };

const storageLocal = {
  tbConfig: {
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
    compatAllTabs: false,
  },
};
const storageSession = {};
const storageWrites = [];
let dnrUpdates = 0;

globalThis.chrome = {
  debugger: {
    onDetach: ev("debugger.onDetach"), onEvent: ev("debugger.onEvent"),
    attach: async () => {}, detach: async () => {}, getTargets: async () => [], sendCommand: async () => ({}),
  },
  storage: {
    local: {
      get: async (key) => {
        if (key == null) return JSON.parse(JSON.stringify(storageLocal));
        if (typeof key === "string") return { [key]: JSON.parse(JSON.stringify(storageLocal[key])) };
        return {};
      },
      set: async (obj) => {
        storageWrites.push(JSON.parse(JSON.stringify(obj)));
        Object.assign(storageLocal, JSON.parse(JSON.stringify(obj)));
      },
    },
    session: {
      get: async (key) => {
        if (key == null) return JSON.parse(JSON.stringify(storageSession));
        if (typeof key === "string") return { [key]: key in storageSession ? JSON.parse(JSON.stringify(storageSession[key])) : undefined };
        return {};
      },
      set: async (obj) => { Object.assign(storageSession, JSON.parse(JSON.stringify(obj))); },
      remove: async (k) => { delete storageSession[k]; },
    },
  },
  tabs: {
    TAB_ID_NONE: -1,
    onCreated: ev("tabs.onCreated"), onUpdated: ev("tabs.onUpdated"), onRemoved: ev("tabs.onRemoved"), onActivated: ev("tabs.onActivated"),
    get: async (id) => ({ id, url: "https://example.test/", title: "T", status: "complete", windowId: 1 }),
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
    getManifest: () => ({ version: "0.8.0" }), lastError: undefined,
    id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  },
  declarativeNetRequest: {
    updateSessionRules: async () => { dnrUpdates += 1; },
    getSessionRules: async () => [],
  },
  permissions: {
    contains: async () => true,
    onRemoved: ev("permissions.onRemoved"),
  },
  action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {}, setTitle: async () => {} },
  sidePanel: { setPanelBehavior: () => {} },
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
    setTimeout(() => {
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
    setTimeout(() => this.emit("close", { code, reason }), 0);
  }
  deliver(obj) { this.emit("message", { data: JSON.stringify({ v: 2, ...obj }) }); }
}
globalThis.WebSocket = FakeWS;

function runtimeMessage(msg, sender = { id: chrome.runtime.id }) {
  return new Promise((resolve) => {
    const fn = (listeners["runtime.onMessage"] || [])[0];
    const timer = setTimeout(() => resolve({ __timeout: true }), 4000);
    fn(msg, sender, (res) => { clearTimeout(timer); resolve(res); });
  });
}

function externalMessage(msg, sender) {
  return new Promise((resolve) => {
    const fn = (listeners["runtime.onMessageExternal"] || [])[0];
    const timer = setTimeout(() => resolve({ __timeout: true }), 4000);
    fn(msg, sender, (res) => { clearTimeout(timer); resolve(res); });
  });
}

async function waitFor(label, fn, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await fn();
    if (v) return v;
    await sleep(5);
  }
  throw new Error(`timeout waiting for ${label}`);
}

const getState = async () => (await runtimeMessage({ type: "getState" })).state;
const lastSocket = () => FakeWS.instances[FakeWS.instances.length - 1];

await import(pathToFileURL(path.join(root, "extension/src/sw/sw.js")).href + `?v08=${which}`);
await sleep(20);

if (which === "welcome_change") {
  const sock = FakeWS.instances.find((s) => s.url.includes("3791")) || lastSocket();
  await waitFor("hello socket open", () => sock.readyState === 1 && sock.sent.some((m) => m.type === "hello"));
  sock.deliver({
    type: "welcome", scopes: ["browser"], features: ["bot.mcpConfig", "pair.expectedThreebot"],
    threebotUrl: "https://other.example/", tasks: [],
  });
  await sleep(10);
  let state = await getState();
  assert.deepEqual(state.welcomeFeatures, ["bot.mcpConfig", "pair.expectedThreebot"]);
  assert.equal(state.threebotUrl, "http://127.0.0.1:3780/", "welcome must not overwrite threebotUrl (ADA-08)");
  assert.equal(state.threebotUrlChanged, true);
  assert.equal(state.threebotUrlSuggestion, "https://other.example/");
  assert.equal(storageLocal.tbConfig.threebotUrl, "http://127.0.0.1:3780/");

  const rejected = await runtimeMessage({ type: "resolveThreebotUrlChange", accept: false });
  assert.equal(rejected.ok, true);
  state = await getState();
  assert.equal(state.threebotUrlChanged, false);
  assert.equal(state.threebotUrlSuggestion, null);
  assert.equal(state.threebotUrl, "http://127.0.0.1:3780/");

  // Invalid welcome URL is ignored outright (no flag, no overwrite).
  sock.deliver({ type: "welcome", scopes: ["browser"], features: [], threebotUrl: "javascript:alert(1)", tasks: [] });
  await sleep(10);
  state = await getState();
  assert.equal(state.threebotUrl, "http://127.0.0.1:3780/");
  assert.equal(state.threebotUrlChanged, false);

  // Different URL again, then explicit accept updates config, storage and DNR.
  sock.deliver({ type: "welcome", scopes: ["browser"], features: ["bot.mcpConfig"], threebotUrl: "https://other.example/", tasks: [] });
  await sleep(10);
  const beforeDnr = dnrUpdates;
  const accepted = await runtimeMessage({ type: "resolveThreebotUrlChange", accept: true });
  assert.equal(accepted.ok, true);
  state = await getState();
  assert.equal(state.threebotUrl, "https://other.example/");
  assert.equal(state.threebotUrlChanged, false);
  assert.equal(storageLocal.tbConfig.threebotUrl, "https://other.example/");
  assert.ok(dnrUpdates > beforeDnr, "accepting must reinstall the DNR rule");
  console.log("SWV08_OK welcome_change", JSON.stringify({ dnrUpdates }));
} else if (which.startsWith("pair_")) {
  const req = runtimeMessage({
    type: "pair",
    bridgeWssUrl: "wss://bridge.example/ws",
    code: "ABCDEFGHJK",
    deviceName: "Harness",
    expectedThreebotOrigin: "https://expected.example",
  });
  const pairSock = await waitFor("pair socket", () => FakeWS.instances.find((s) => s.readyState === 1 && s.sent.some((m) => m.type === "pair")));
  const pairMsg = pairSock.sent.find((m) => m.type === "pair");
  assert.equal(pairMsg.expectedThreebotOrigin, "https://expected.example");
  assert.equal(pairMsg.code, "ABCDEFGHJK");
  if (which === "pair_mismatch_origin") {
    pairSock.deliver({ type: "paired", deviceId: "dev_new", token: "tok_new", scopes: ["browser"], threebotUrl: "https://other.example/" });
  } else if (which === "pair_invalid_url") {
    pairSock.deliver({ type: "paired", deviceId: "dev_new", token: "tok_new", scopes: ["browser"], threebotUrl: "javascript:alert(1)" });
  } else if (which === "pair_4409") {
    pairSock.close(4409, "threebot_mismatch");
  } else if (which === "pair_success") {
    pairSock.deliver({ type: "paired", deviceId: "dev_new", token: "tok_new", scopes: ["browser"], threebotUrl: "https://expected.example" });
  } else {
    throw new Error(`unknown case ${which}`);
  }
  const res = await req;
  const state = await getState();
  if (which === "pair_success") {
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(state.threebotUrl, "https://expected.example/");
    assert.equal(state.deviceId, "dev_new");
    assert.equal(storageLocal.tbConfig.threebotUrl, "https://expected.example/");
    assert.equal(storageLocal.tbConfig.deviceId, "dev_new");
  } else {
    assert.equal(res.ok, false);
    if (which === "pair_4409") assert.match(String(res.error), /no coincide/i);
    assert.equal(state.deviceId, "dev_1", "failed pairing must not persist device");
    assert.equal(state.threebotUrl, "http://127.0.0.1:3780/", "failed pairing must not persist threebotUrl");
    assert.equal(storageLocal.tbConfig.deviceId, "dev_1");
  }
  console.log("SWV08_OK", which, JSON.stringify({ ok: res.ok, error: res.error || null, threebotUrl: state.threebotUrl }));
} else if (which === "mcp_config") {
  const sock = FakeWS.instances.find((s) => s.url.includes("3791")) || lastSocket();
  await waitFor("hello socket open", () => sock.readyState === 1 && sock.sent.some((m) => m.type === "hello"));
  sock.deliver({
    type: "welcome", scopes: ["browser"], features: ["bot.mcpConfig", "pair.expectedThreebot"],
    threebotUrl: "http://127.0.0.1:3780/", tasks: [],
  });
  await sleep(10);
  const req = runtimeMessage({ type: "requestBotMcpConfig", botSlug: "tester", gesture: true });
  const sentMcp = await waitFor("bot.mcpConfig forwarded", () => sock.sent.find((m) => m.type === "bot.mcpConfig"));
  assert.equal(sentMcp.botSlug, "tester");
  sock.deliver({
    type: "bot.mcpConfig", id: sentMcp.id, ok: true, botSlug: "tester",
    serverName: "mybrowser", transport: "http", mcpUrl: "http://127.0.0.1:3792/mcp", mcpUrlScope: "bridge-host",
    headerName: "Authorization", headerValue: SECRET,
  });
  const res = await req;
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.headerValue, SECRET);
  // Never persisted, logged, broadcast or in public state.
  const localJson = JSON.stringify(storageLocal);
  const sessionJson = JSON.stringify(storageSession);
  const stateJson = JSON.stringify(await getState());
  for (const [label, text] of [["storage.local", localJson], ["storage.session", sessionJson], ["getPublicState", stateJson]]) {
    assert.equal(text.includes("tbb1."), false, `${label} must not contain tbb1.`);
    assert.equal(text.includes(SECRET), false, `${label} must not contain the secret`);
  }
  // Missing gesture is rejected and sends no WS request.
  const before = sock.sent.filter((m) => m.type === "bot.mcpConfig").length;
  const noGesture = await runtimeMessage({ type: "requestBotMcpConfig", botSlug: "tester" });
  assert.equal(noGesture.ok, false);
  assert.equal(noGesture.error.code, "invalid_arguments");
  assert.equal(sock.sent.filter((m) => m.type === "bot.mcpConfig").length, before);
  // External messages can never trigger it (only threebot:device-credential is accepted).
  const ext1 = await externalMessage({ type: "requestBotMcpConfig", botSlug: "tester", gesture: true }, { origin: "http://127.0.0.1:3780", url: "http://127.0.0.1:3780/" });
  assert.equal(ext1.ok, false);
  const ext2 = await externalMessage({ type: "bot.mcpConfig", id: "x", botSlug: "tester" }, { origin: "http://127.0.0.1:3780", url: "http://127.0.0.1:3780/" });
  assert.equal(ext2.ok, false);
  assert.equal(ext2.error, "bad_message");
  assert.equal(sock.sent.filter((m) => m.type === "bot.mcpConfig").length, before);
  console.log("SWV08_OK mcp_config", JSON.stringify({ sentBefore: before }));
} else if (which === "mcp_feature_missing") {
  const sock = FakeWS.instances.find((s) => s.url.includes("3791")) || lastSocket();
  await waitFor("hello socket open", () => sock.readyState === 1 && sock.sent.some((m) => m.type === "hello"));
  sock.deliver({ type: "welcome", scopes: ["browser"], threebotUrl: "http://127.0.0.1:3780/", tasks: [] });
  await sleep(10);
  const res = await runtimeMessage({ type: "requestBotMcpConfig", botSlug: "tester", gesture: true });
  assert.equal(res.ok, false);
  assert.equal(res.error.code, "operation_not_allowed");
  assert.equal(sock.sent.some((m) => m.type === "bot.mcpConfig"), false);
  console.log("SWV08_OK mcp_feature_missing");
} else {
  throw new Error(`unknown case ${which}`);
}
process.exit(0);
