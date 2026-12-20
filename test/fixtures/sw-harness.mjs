// Dex regression harness (adapted from Argus sw-harness): loads the REAL sw.js under a
// chrome.* mock, cold and warm. Usage: node sw-harness.mjs <repo-root> <case>
// cases: coldstop | coldorigin | sensitive_type | sensitive_press | sensitive_navigate |
//        lockedorigin_snapshot | lockedorigin_act
// Each case prints REPRODUCED or NOT_REPRODUCED.
import { pathToFileURL } from "node:url";
import path from "node:path";

const root = process.argv[2];
const which = process.argv[3];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const listeners = {};
const ev = (name) => ({ addListener: (fn) => { (listeners[name] ||= []).push(fn); } });
const fire = async (name, ...args) => { for (const fn of listeners[name] || []) await fn(...args); };

const SHARED = {
  taskId: "tsk_" + "a".repeat(32), botSlug: "max", kind: "shared", state: "standby", epoch: 1,
  groupId: null, lockedOrigin: "https://shop.example", clientMessageId: "m1", endReason: null, titleHint: "",
  tabs: [{ tabId: 7, origin: "https://shop.example", host: "shop.example", titleUntrusted: "Shop" }],
  createdAt: 1, lastCommandAt: 1,
};
const storageSession = { tbTasks: { [SHARED.taskId]: { ...SHARED, tabs: SHARED.tabs.map((t) => ({ ...t })) } } };
const storageLocal = {
  tbConfig: {
    bridgeWssUrl: "wss://bridge.invalid/ws", deviceId: "dev_1", token: "t", enabledBots: ["max"],
    blockedDomains: [], sensitiveDomains: which.startsWith("sensitive") ? ["shop.example"] : [],
  },
};
const STORAGE_DELAY = which.startsWith("cold") ? 20 : 0;
let tabUrl = which === "lockedorigin_snapshot" ? "https://bank.example/account" : "https://shop.example/cart";
const cdpCalls = [];
const notifications = [];
const sent = [];

globalThis.chrome = {
  debugger: {
    onDetach: ev("debugger.onDetach"), onEvent: ev("debugger.onEvent"),
    attach: async () => {}, detach: async () => {}, getTargets: async () => [],
    sendCommand: async (_t, method) => {
      cdpCalls.push(method);
      return {};
    },
  },
  storage: {
    local: { get: async () => { await sleep(STORAGE_DELAY); return JSON.parse(JSON.stringify(storageLocal)); }, set: async () => {} },
    session: { get: async () => { await sleep(STORAGE_DELAY); return JSON.parse(JSON.stringify(storageSession)); }, set: async (v) => { Object.assign(storageSession, JSON.parse(JSON.stringify(v))); }, remove: async (k) => { delete storageSession[k]; } },
  },
  tabs: {
    TAB_ID_NONE: -1,
    onCreated: ev("tabs.onCreated"), onUpdated: ev("tabs.onUpdated"), onRemoved: ev("tabs.onRemoved"), onActivated: ev("tabs.onActivated"),
    get: async (id) => ({ id, url: tabUrl, title: "T", status: "complete", windowId: 1 }),
    query: async () => [], create: async () => ({ id: 99 }), group: async () => 1, remove: async () => {},
  },
  tabGroups: { onRemoved: ev("tabGroups.onRemoved"), update: async () => {} },
  windows: { get: async () => ({ type: "normal" }), getLastFocused: async () => ({ id: 1 }) },
  commands: { onCommand: ev("commands.onCommand") },
  alarms: { onAlarm: ev("alarms.onAlarm"), create: () => Promise.resolve() },
  idle: { onStateChanged: ev("idle.onStateChanged") },
  notifications: {
    onButtonClicked: ev("notifications.onButtonClicked"), onClosed: ev("notifications.onClosed"),
    create: (id, opts, cb) => { notifications.push({ id, title: opts?.title }); cb?.(); return Promise.resolve(id); }, clear: () => {},
  },
  runtime: {
    onConnect: ev("runtime.onConnect"), onMessage: ev("runtime.onMessage"), onMessageExternal: ev("runtime.onMessageExternal"),
    onInstalled: ev("runtime.onInstalled"), onStartup: ev("runtime.onStartup"),
    getManifest: () => ({ version: "0.3.0" }), lastError: undefined,
    id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  },
  declarativeNetRequest: { updateSessionRules: async () => {}, getSessionRules: async () => [] },
  action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {}, setTitle: async () => {} },
  sidePanel: { setPanelBehavior: () => {} },
};

class FakeWS {
  static OPEN = 1; static CONNECTING = 0;
  constructor() { this.readyState = 0; this.l = {}; FakeWS.last = this; setTimeout(() => { this.readyState = 1; this.emit("open", {}); }, 1); }
  addEventListener(n, fn) { (this.l[n] ||= []).push(fn); }
  emit(n, e) { for (const fn of this.l[n] || []) fn(e); }
  send(s) { sent.push(JSON.parse(s)); }
  close() { this.readyState = 3; }
  deliver(obj) { this.emit("message", { data: JSON.stringify({ v: 2, ...obj }) }); }
}
globalThis.WebSocket = FakeWS;

await import(pathToFileURL(path.join(root, "extension/src/sw/sw.js")).href + `?${which}`);
const results = () => sent.filter((m) => m.type === "result");
const confirmAsked = () => notifications.some((n) => n.id.startsWith("tb-confirm-"));

if (which === "coldstop") {
  await fire("commands.onCommand", "stop-all");
  await sleep(100);
  const live = Object.values(storageSession.tbTasks).filter((t) => t.state !== "ended");
  console.log(live.length > 0
    ? `REPRODUCED: Stop all on cold SW start ended 0 tasks; ${live.length} task(s) still live`
    : "NOT_REPRODUCED: tasks ended");
} else if (which === "coldorigin") {
  tabUrl = "https://bank.example/";
  await fire("tabs.onUpdated", 7, { url: "https://bank.example/" }, { id: 7, url: "https://bank.example/" });
  await sleep(100);
  const t = storageSession.tbTasks[SHARED.taskId];
  console.log(t.state !== "ended"
    ? `REPRODUCED: shared task still ${t.state} after user navigated to bank.example`
    : `NOT_REPRODUCED: ended with ${t.endReason}`);
} else {
  await sleep(20);
  // Realistic welcome: the bridge knows this task (it reconciled our hello).
  FakeWS.last.deliver({
    type: "welcome", scopes: ["browser"],
    tasks: [{
      taskId: SHARED.taskId, botSlug: "max", kind: "shared", state: "standby", epoch: 1,
      groupId: null, lockedOrigin: "https://shop.example", endReason: null,
      tabs: SHARED.tabs,
    }],
  });
  await sleep(10);
  const cdpResults = () => sent.filter((m) => m.type === "cdp.result");

  if (which === "lockedorigin_snapshot") {
    // B1: in a shared task whose tab moved away from lockedOrigin, confirm/CDP must fail and end the task.
    FakeWS.last.deliver({
      type: "cmd", id: "c1",
      cmd: { taskId: SHARED.taskId, epoch: 1, op: "confirm", args: { tabId: 7, actionLabel: "leer" } },
    });
    await sleep(60);
    const r = results().find((x) => x.id === "c1");
    console.log(r?.ok
      ? `REPRODUCED: tab on ${tabUrl} (locked ${SHARED.lockedOrigin}) allowed`
      : `NOT_REPRODUCED: ${JSON.stringify(r?.error)}`);
  } else if (which === "lockedorigin_act") {
    tabUrl = "https://bank.example/account";
    FakeWS.last.deliver({
      type: "cdp.send", cdpId: "cdp1", taskId: SHARED.taskId, epoch: 1,
      sessionId: "tb-tab-7", method: "Page.navigate", params: { url: "https://bank.example/account" },
    });
    FakeWS.last.deliver({
      type: "cmd", id: "c2",
      cmd: { taskId: SHARED.taskId, epoch: 1, op: "confirm", args: { tabId: 7, actionLabel: "hacer clic" } },
    });
    await sleep(150);
    const cdpR = cdpResults().find((x) => x.cdpId === "cdp1");
    const r = results().find((x) => x.id === "c2");
    const stored = storageSession.tbTasks[SHARED.taskId];
    console.log(cdpR?.ok || r?.ok || stored.state !== "ended"
      ? `REPRODUCED: cdpOk=${cdpR?.ok} cmdOk=${r?.ok} taskState=${stored.state}`
      : `NOT_REPRODUCED: cdpErr=${JSON.stringify(cdpR?.error)} cmdErr=${JSON.stringify(r?.error)} reason=${stored.endReason}`);
  } else if (which === "sensitive_navigate") {
    FakeWS.last.deliver({
      type: "cmd", id: "c2",
      cmd: { taskId: SHARED.taskId, epoch: 1, op: "confirm", args: { tabId: 7, targetUrl: "https://shop.example/checkout", actionLabel: "navegar a shop.example" } },
    });
    await sleep(200);
    console.log(!confirmAsked()
      ? "REPRODUCED: navigate on sensitive domain did not ask for confirmation"
      : `NOT_REPRODUCED: confirmAsked=${confirmAsked()}`);
  } else {
    const label = which === "sensitive_press" ? "pulsar Enter en «Go»" : "escribir en «Amount»";
    FakeWS.last.deliver({
      type: "cmd", id: "c2",
      cmd: { taskId: SHARED.taskId, epoch: 1, op: "confirm", args: { tabId: 7, actionLabel: label } },
    });
    await sleep(200);
    console.log(!confirmAsked()
      ? `REPRODUCED: ${which} on sensitive domain shop.example did not ask for confirmation`
      : `NOT_REPRODUCED: confirmAsked=${confirmAsked()}`);
  }
}
process.exit(0);
