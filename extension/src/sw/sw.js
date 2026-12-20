// Service Worker — local authority for bot enablement, tasks and chrome.debugger control.
// Tasks live in chrome.storage.session (fail closed on browser restart); enablement in
// chrome.storage.local. CDP only happens through cdp-engine.js's frozen allowlist.
import { createCdpEngine } from "./cdp-engine.js";
import {
  PROTOCOL_VERSION,
  checkUrl,
  colorForBotSlug,
  groupTitleForBot,
  hostOf,
  isSensitiveDomain,
  isSensitiveField,
  needsConfirmation,
  originOf,
  sanitizeUntrustedTitle,
  stripUrlForSummary,
} from "./policy.js";

const DEFAULT_BRIDGE_WSS = "wss://cristianbdev-hp.tail3c914c.ts.net:10007/ws";
const DEFAULT_THREEBOT_URL = "https://cristianbdev-hp.tail3c914c.ts.net:10005/";
const CLIENT_KEEPALIVE_MS = 20_000;
const WATCHDOG_ALARM = "threebot-browser-watchdog";
const TASK_IDLE_DETACH_MS = 120_000;
const CONFIRM_TIMEOUT_MS = 120_000;
const WAIT_MAX_MS = 15_000;
const ICON_URL = "icons/icon128.png";
const RETRYABLE = new Set(["device_offline", "stale_ref", "t3_unavailable", "timeout", "rate_limited", "debugger_unavailable"]);

const cdp = createCdpEngine(chrome.debugger);

class CmdError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    this.extra = extra;
  }
  toWire() {
    return { code: this.code, retryable: RETRYABLE.has(this.code), message: this.message, ...this.extra };
  }
}

let config = {
  bridgeWssUrl: DEFAULT_BRIDGE_WSS,
  threebotUrl: DEFAULT_THREEBOT_URL,
  deviceId: null,
  token: null,
  deviceName: "Brave-Lenovo",
  enabledBots: [],
  blockedDomains: [],
  sensitiveDomains: [],
  theme: "auto",
  // Embed v3 device credential (Threebot approval). Held only here + storage.local;
  // never exposed to the panel or page JS — DNR injects it from the SW.
  threebotCredential: null,
  threebotDeviceId: null,
  // D5 opt-in: only when the user explicitly enables it in panel settings.
  compatAllTabs: false,
};

/** taskId -> task record (persisted in storage.session) */
let tasks = {};
let attachedTabs = new Map(); // tabId -> { timer }
let snapshotsByTab = new Map(); // tabId -> [{snapshotId, refs: Map, url}]
let snapshotCounter = 0;
let pendingDialogs = new Map(); // tabId -> {type, message}
let loadWaiters = new Map(); // tabId -> Set<resolve>
let recentTabs = new Map(); // tabId -> {openerTabId, windowId, at}
let expectedNavigations = new Map(); // tabId -> {origin, until}
let confirms = new Map(); // id -> pending confirmation
let taskQueues = new Map(); // taskId -> Promise chain
let lastActAt = new Map(); // taskId -> timestamp

let ws = null;
let wsState = "idle_disconnected";
let wsError = null;
let lastHelloAt = 0;
let wsScopes = [];
let wsReconnectAttempt = 0;
let wsReconnectTimer = null;
let wsKeepaliveTimer = null;

const panelPorts = new Set();
const pendingWsRequests = new Map(); // bridge ack id -> {resolve}
// D5 panel surface: "sidePanel" (tabIds [TAB_ID_NONE]) or "tab" (panel tab registered).
let panelTabId = null;
let panelSurface = null;
// Tab-surface panels: the last tab activated that is not the panel itself. When the
// user clicks inside the panel iframe, the panel tab becomes active — "active tab"
// for sharing must remain the tab they were on before focusing the panel.
let lastNonPanelActiveTabId = null;
let pendingPairNonce = null;
let mcpSeenAt = {}; // bridge signal: bot slug -> last authenticated MCP call (epoch ms)
const recentEvents = [];

function logEvent(kind, message, meta = {}) {
  const entry = { ts: new Date().toISOString(), kind, message, ...meta };
  recentEvents.unshift(entry);
  if (recentEvents.length > 30) recentEvents.pop();
  broadcastState();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function newTaskId() {
  const uuid = crypto.randomUUID().replace(/-/g, "");
  return `tsk_${uuid}`;
}

function activeTasks() {
  return Object.values(tasks).filter((t) => t.state !== "ended");
}

function taskByTab(tabId) {
  return activeTasks().find((t) => t.tabs.some((tb) => tb.tabId === tabId)) || null;
}

function botEnabled(slug) {
  return config.enabledBots.includes(slug);
}

// ---------------------------------------------------------------- storage

async function saveConfig() {
  await chrome.storage.local.set({ tbConfig: config });
}

/** ARGUS-20: forget the oldest ended tasks so storage.session stays bounded. */
function pruneEndedTasks(maxEnded = 50) {
  const ended = Object.values(tasks)
    .filter((t) => t.state === "ended")
    .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  for (const task of ended.slice(0, Math.max(0, ended.length - maxEnded))) {
    delete tasks[task.taskId];
  }
}

async function saveTasks() {
  pruneEndedTasks();
  try {
    await chrome.storage.session.set({ tbTasks: tasks });
  } catch {
    // storage.session unavailable: tasks still live in memory for this run.
  }
  await updateBadge();
}

async function loadState() {
  const [loc, sess] = await Promise.all([
    chrome.storage.local.get("tbConfig"),
    chrome.storage.session.get("tbTasks").catch(() => ({})),
  ]);
  if (loc.tbConfig) config = { ...config, ...loc.tbConfig };
  if (sess && sess.tbTasks) tasks = sess.tbTasks;
  // Tasks only exist inside this browser session; any record rehydrated here is live.
  await cleanupOrphanDebuggers();
  await updateBadge();
}

// ARGUS-04: every handler awaits this before touching tasks/config, so a cold
// SW never acts on empty state (Stop all, origin_changed, notifications...).
const ready = loadState().catch(() => {});

async function cleanupOrphanDebuggers() {
  try {
    const targets = await chrome.debugger.getTargets();
    const allowed = new Set();
    for (const t of activeTasks()) for (const tb of t.tabs) allowed.add(tb.tabId);
    for (const tgt of targets) {
      if (tgt.attached && typeof tgt.tabId === "number" && !allowed.has(tgt.tabId)) {
        await safeDetach(tgt.tabId);
      }
    }
  } catch { /* ignore */ }
}

async function updateBadge() {
  const live = activeTasks();
  let text = "";
  let color = "#475569";
  if (live.some((t) => t.state === "active")) { text = String(Math.min(9, live.length)); color = "#b45309"; }
  else if (live.length > 0) { text = String(Math.min(9, live.length)); color = "#2563eb"; }
  if (wsState === "revoked" || wsState === "incompatible") { text = "!"; color = "#dc2626"; }
  try {
    await chrome.action.setBadgeText({ text });
    if (text) await chrome.action.setBadgeBackgroundColor({ color });
    await chrome.action.setTitle({
      title: live.length ? `Threebot Browser · ${live.length} tarea(s)` : "Threebot Browser · Sin tareas",
    });
  } catch { /* ignore */ }
}

// ---------------------------------------------------------------- panel state

function getPublicState() {
  return {
    paired: Boolean(config.deviceId && config.token),
    deviceId: config.deviceId,
    deviceName: config.deviceName,
    bridgeWssUrl: config.bridgeWssUrl,
    threebotUrl: config.threebotUrl,
    enabledBots: [...config.enabledBots],
    blockedDomains: [...config.blockedDomains],
    sensitiveDomains: [...config.sensitiveDomains],
    theme: config.theme,
    scopes: [...wsScopes],
    threebotPaired: Boolean(config.threebotCredential),
    threebotDeviceId: config.threebotDeviceId || null,
    compatAllTabs: Boolean(config.compatAllTabs),
    panelTabId,
    panelSurface,
    mcpSeenAt: { ...mcpSeenAt },
    wsState,
    wsError,
    tasks: activeTasks(),
    attachedTabIds: [...attachedTabs.keys()],
    pendingConfirmations: [...confirms.values()].map((c) => ({
      id: c.id, botSlug: c.botSlug, actionLabel: c.actionLabel, host: c.host, expiresAt: c.expiresAt,
    })),
    recentEvents: recentEvents.slice(0, 12),
  };
}

function broadcastState() {
  const payload = { type: "state", state: getPublicState() };
  for (const port of panelPorts) {
    try { port.postMessage(payload); } catch { panelPorts.delete(port); }
  }
}

function broadcastToPanels(payload) {
  for (const port of panelPorts) {
    try { port.postMessage(payload); } catch { panelPorts.delete(port); }
  }
}

// ---------------------------------------------------------------- task lifecycle

function sendTaskUpdate(task) {
  wsSend({
    type: "task.update",
    task: {
      taskId: task.taskId, botSlug: task.botSlug, kind: task.kind, state: task.state,
      epoch: task.epoch, groupId: task.groupId, lockedOrigin: task.lockedOrigin,
      endReason: task.endReason, tabs: task.tabs,
    },
  });
}

async function updateGroupTitle(task) {
  if (task.kind !== "own" || task.groupId == null) return;
  try {
    const title = task.state === "ended"
      ? `${task.botSlug} · ✓`
      : groupTitleForBot(task.botSlug, task.titleHint || "");
    await chrome.tabGroups.update(task.groupId, { title, color: colorForBotSlug(task.botSlug) });
  } catch { /* group closed */ }
}

async function endTaskLocal(taskId, reason = "stop", notifyBridge = true) {
  const task = tasks[taskId];
  if (!task || task.state === "ended") return null;
  // ARGUS-03: a pending confirmation for a dying task is denied, never executed later.
  cancelConfirmationsForTask(taskId, "denied");
  task.state = "ended";
  task.endReason = reason;
  task.epoch += 1;
  for (const tb of task.tabs) await safeDetach(tb.tabId);
  snapshotsByTab.forEach((_v, tabId) => {
    if (task.tabs.some((tb) => tb.tabId === tabId)) snapshotsByTab.delete(tabId);
  });
  await updateGroupTitle(task);
  await saveTasks();
  if (notifyBridge) sendTaskUpdate(task);
  broadcastState();
  return task;
}

async function stopAllLocal(reason = "stop_all") {
  const live = activeTasks();
  for (const task of live) await endTaskLocal(task.taskId, reason, true);
  await cleanupOrphanDebuggers();
  logEvent("stop", `Todas las tareas del navegador detenidas (${reason}, offline-safe)`, { count: live.length });
  return { ok: true, count: live.length };
}

async function setTaskControl(taskId, target) {
  const task = tasks[taskId];
  if (!task || task.state === "ended") throw new CmdError("no_task", "Sin tarea activa.");
  task.epoch += 1;
  if (target === "human_control") {
    task.state = "human_control";
    task.stateBeforeOffline = undefined;
    for (const tb of task.tabs) await safeDetach(tb.tabId);
  } else {
    task.state = "standby";
    task.lastCommandAt = Date.now();
  }
  await saveTasks();
  sendTaskUpdate(task);
  broadcastState();
  logEvent("control", target === "human_control" ? `Tomaste el control de la tarea de ${task.botSlug}` : `Control devuelto a ${task.botSlug}`);
  return { ok: true, epoch: task.epoch, state: task.state };
}

async function notifyTaskStarted(task) {
  const host = task.tabs[0]?.host || task.lockedOrigin || "";
  try {
    await chrome.notifications.create(`tb-task-${task.taskId}`, {
      type: "basic",
      iconUrl: ICON_URL,
      title: `${task.botSlug} empezó a usar tu navegador`,
      message: host ? `${task.kind === "shared" ? "Pestaña compartida" : "Grupo propio"} · ${host}` : "Nueva tarea",
      buttons: [{ title: "Detener tarea" }],
    });
  } catch { /* notifications permission may be absent; panel remains the channel */ }
}

// ---------------------------------------------------------------- Embed v3: DNR device rule (D5)

const DNR_RULE_IDS = [1, 2];
const DNR_RESOURCE_TYPES = ["xmlhttprequest", "websocket", "image", "media", "other", "sub_frame", "font", "stylesheet", "script", "ping"];

function originOfUrl(raw) {
  try { return new URL(raw).origin; } catch { return null; }
}

function sanitizeMcpSeenAt(raw) {
  const out = {};
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw)) {
      if (typeof k === "string" && typeof v === "number" && Number.isFinite(v)) out[k] = v;
    }
  }
  return out;
}

/**
 * (Re)install the session DNR rule that injects `X-Threebot-Device`. Session rules die
 * with the browser, so this runs on startup/install, on wake (ready), when the credential
 * arrives, and whenever the panel surface or compat setting changes. D5 scoping:
 *  - compatAllTabs (explicit user opt-in): no tabIds restriction at all;
 *  - panel running as a tab (panelTabId registered): [TAB_ID_NONE, panelTabId];
 *  - otherwise (real Side Panel): [TAB_ID_NONE] only.
 * initiatorDomains + requestDomains + urlFilter always apply.
 */
async function installThreebotDnrRule() {
  try {
    if (!config.threebotCredential) {
      await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: DNR_RULE_IDS });
      return { ready: false, reason: "no_credential" };
    }
    let url;
    try { url = new URL(config.threebotUrl); } catch { return { ready: false, reason: "bad_threebot_url" }; }
    const host = url.hostname;
    if (!host || (url.protocol !== "https:" && url.protocol !== "http:")) return { ready: false, reason: "bad_threebot_url" };
    const portPart = url.port ? `:${url.port}` : "";
    const httpFilter = `|${url.protocol}//${host}${portPart}/`;
    const wsFilter = `|${url.protocol === "https:" ? "wss" : "ws"}://${host}${portPart}/`;
    const tabIds = config.compatAllTabs
      ? undefined
      : panelTabId != null ? [chrome.tabs.TAB_ID_NONE, panelTabId] : [chrome.tabs.TAB_ID_NONE];
    const conditionBase = {
      requestDomains: [host],
      initiatorDomains: [host],
      resourceTypes: DNR_RESOURCE_TYPES,
      ...(tabIds ? { tabIds } : {}),
    };
    const mkAction = () => ({
      type: "modifyHeaders",
      requestHeaders: [{ header: "x-threebot-device", operation: "set", value: config.threebotCredential }],
    });
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: DNR_RULE_IDS,
      addRules: [
        { id: 1, priority: 1, action: mkAction(), condition: { ...conditionBase, urlFilter: httpFilter } },
        { id: 2, priority: 1, action: mkAction(), condition: { ...conditionBase, urlFilter: wsFilter } },
      ],
    });
    return { ready: true };
  } catch (err) {
    logEvent("embed", `DNR rule install failed: ${err?.message || err}`);
    return { ready: false, reason: String(err?.message || err) };
  }
}

/** ARGUS-02: on wake, restore the persisted panel tab only if it still exists and
 * still shows this extension's page; otherwise drop it (rule falls back to [-1]). */
async function restorePanelTab() {
  try {
    const stored = await chrome.storage.session.get("tbPanelTabId").catch(() => ({}));
    const id = stored.tbPanelTabId;
    if (typeof id !== "number") return;
    const tab = await chrome.tabs.get(id).catch(() => null);
    const ownPrefix = `chrome-extension://${chrome.runtime.id}/`;
    if (tab && typeof tab.url === "string" && tab.url.startsWith(ownPrefix)) {
      panelTabId = id;
      panelSurface = "tab";
    } else {
      await chrome.storage.session.remove("tbPanelTabId").catch(() => {});
    }
  } catch { /* storage unavailable: [-1] fallback applies */ }
}

function wsRequestBridge(type, payload, timeoutMs = 8000) {
  return new Promise((resolve) => {
    const id = `extreq_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    const timer = setTimeout(() => { pendingWsRequests.delete(id); resolve(null); }, timeoutMs);
    pendingWsRequests.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); } });
    if (!wsSend({ type, id, ...payload })) {
      clearTimeout(timer);
      pendingWsRequests.delete(id);
      resolve(null);
    }
  });
}

/**
 * Share request forwarded by the panel page (which checked the real user activation
 * in the iframe->panel hop). The SW re-validates everything it can: gesture attestation
 * from the panel, bot enabled here, the tab is still the active tab of the panel's
 * window, and the origin still matches. Creates the task locally (reusing the audited
 * shared-task path), reports it to the bridge, and only answers ok after the ack.
 */
async function shareTabFromPanel(req) {
  const id = String(req?.id || "");
  const fail = (error, extra = {}) => ({ ok: false, id, error, ...extra });
  if (!req || req.gesture !== true) return fail("no_gesture");
  const bot = String(req.bot || "");
  if (!botEnabled(bot)) return fail("bot_not_enabled");
  const active = await getPanelActiveTab().catch(() => null);
  if (!active || active.tabId !== req.tabId) return fail("tab_changed");
  if (active.blocked) return fail("url_blocked");
  if (req.expectedOrigin && active.origin !== req.expectedOrigin) {
    return fail("origin_changed", active.origin ? { currentOrigin: active.origin } : {});
  }
  let created;
  try {
    created = await handleTaskCreateShared({ bot, tabId: req.tabId, expectedOrigin: req.expectedOrigin, clientMessageId: req.clientMessageId });
  } catch (err) {
    const code = err instanceof CmdError ? err.code : "invalid_arguments";
    const mapped = code === "tab_not_in_task" ? "tab_busy" : code;
    const extra = err instanceof CmdError && err.extra?.currentOrigin ? { currentOrigin: err.extra.currentOrigin } : {};
    return fail(mapped, extra);
  }
  const ack = await wsRequestBridge("task.sharedCreated", {
    taskId: created.taskId, bot, tabId: req.tabId,
    origin: created.origin || active.origin || "",
    clientMessageId: req.clientMessageId || null,
  }, 5000);
  if (!ack?.ok) {
    await endTaskLocal(created.taskId, "dispatch_failed", true).catch(() => {});
    return fail("bridge_offline");
  }
  return { ok: true, id, taskId: created.taskId, origin: created.origin || active.origin || "" };
}

async function forgetThreebotDevice() {
  config.threebotCredential = null;
  config.threebotDeviceId = null;
  await saveConfig();
  const dnr = await installThreebotDnrRule();
  broadcastState();
  return { ok: true, dnrReady: dnr.ready };
}

// ---------------------------------------------------------------- debugger attach / idle detach

async function safeDetach(tabId) {
  const entry = attachedTabs.get(tabId);
  if (entry?.timer) clearTimeout(entry.timer);
  attachedTabs.delete(tabId);
  await cdp.detach(tabId);
}

async function ensureAttached(task, tabId) {
  if (attachedTabs.has(tabId)) {
    noteActivity(tabId);
    return;
  }
  try {
    await cdp.attach(tabId);
  } catch (err) {
    const msg = String(err?.message || err);
    if (/Another debugger|already attached/i.test(msg)) {
      throw new CmdError("debugger_unavailable", "Esta pestaña está en uso por DevTools u otro depurador. Ciérralo y reintenta.");
    }
    throw new CmdError("debugger_unavailable", `No se pudo adjuntar el depurador: ${msg}`);
  }
  attachedTabs.set(tabId, { timer: null });
  try { await cdp.call(tabId, "Page.enable", {}); } catch { /* best effort */ }
  try { await cdp.call(tabId, "Page.setLifecycleEventsEnabled", { enabled: true }); } catch { /* best effort */ }
  noteActivity(tabId);
}

function noteActivity(tabId) {
  const entry = attachedTabs.get(tabId);
  if (!entry) return;
  if (entry.timer) clearTimeout(entry.timer);
  entry.timer = setTimeout(async () => {
    await safeDetach(tabId);
    const task = taskByTab(tabId);
    if (task && task.state === "active") {
      task.state = "standby";
      await saveTasks();
      sendTaskUpdate(task);
      await updateGroupTitle(task);
      broadcastState();
    }
  }, TASK_IDLE_DETACH_MS);
  entry.timer.unref?.();
}

async function noteCommand(task) {
  task.lastCommandAt = Date.now();
  if (task.state === "standby") task.state = "active";
  await saveTasks();
}

// ---------------------------------------------------------------- epoch + gating

function assertEpoch(task, epoch) {
  if (typeof epoch === "number" && epoch !== task.epoch) {
    throw new CmdError("aborted_by_human", "La época de la tarea cambió (Stop o toma de control); comando descartado.");
  }
}

function gateTask(taskId, epoch, botSlug) {
  const task = tasks[taskId];
  if (!task) throw new CmdError("no_task", "Tarea desconocida.");
  if (botSlug && task.botSlug !== botSlug) throw new CmdError("no_task", "Tarea desconocida para este bot.");
  if (task.state === "ended") throw new CmdError("task_ended", "La tarea terminó.");
  assertEpoch(task, epoch);
  if (task.state === "human_control") throw new CmdError("human_in_control", "Tienes el control de esta tarea.");
  if (task.state === "paused_offline") throw new CmdError("device_offline", "Sin conexión; tarea en pausa.");
  if (!botEnabled(task.botSlug)) throw new CmdError("bot_not_enabled", `${task.botSlug} ya no está habilitado en este navegador.`);
  return task;
}

function enqueue(taskId, fn) {
  const prev = taskQueues.get(taskId) || Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  taskQueues.set(taskId, run.catch(() => {}));
  return run;
}

async function throttle(taskId) {
  const last = lastActAt.get(taskId) || 0;
  const wait = Math.max(0, 200 - (Date.now() - last));
  if (wait > 0) await sleep(wait);
  lastActAt.set(taskId, Date.now());
}

// ---------------------------------------------------------------- confirmations (fail closed)

async function requestConfirmation({ task, actionLabel, host }) {
  const id = `conf_${crypto.randomUUID().replace(/-/g, "")}`;
  return new Promise((resolve) => {
    const entry = {
      id,
      taskId: task.taskId,
      botSlug: task.botSlug,
      actionLabel,
      host,
      expiresAt: Date.now() + CONFIRM_TIMEOUT_MS,
      resolved: false,
      resolve: (decision) => {
        if (entry.resolved) return;
        entry.resolved = true;
        clearTimeout(entry.timer);
        confirms.delete(id);
        try { chrome.notifications.clear(`tb-confirm-${id}`); } catch { /* ignore */ }
        broadcastState();
        resolve(decision);
      },
      timer: null,
    };
    entry.timer = setTimeout(() => entry.resolve("timeout"), CONFIRM_TIMEOUT_MS);
    entry.timer.unref?.();
    confirms.set(id, entry);
    broadcastToPanels({ type: "confirm.request", confirmation: getPublicState().pendingConfirmations.find((c) => c.id === id) });
    broadcastState();
    if (panelPorts.size === 0) {
      // Panel closed: ask via OS notification. Any failure here still ends in deny/timeout.
      try {
        chrome.notifications.create(`tb-confirm-${id}`, {
          type: "basic",
          iconUrl: ICON_URL,
          title: `${task.botSlug} quiere ${actionLabel}`,
          message: `${host} · caduca en 2 min`,
          buttons: [{ title: "Permitir esta acción" }, { title: "Denegar" }],
        }, () => { void chrome.runtime.lastError; });
      } catch { /* fail closed at timeout */ }
    }
  });
}

function resolveConfirmation(id, decision) {
  const entry = confirms.get(id);
  if (!entry) return false;
  entry.resolve(decision);
  return true;
}

/** ARGUS-03: resolving with "denied" makes the waiting cmd fail closed, exactly once. */
function cancelConfirmationsForTask(taskId, decision = "denied") {
  for (const entry of [...confirms.values()]) {
    if (entry.taskId === taskId) entry.resolve(decision);
  }
}

function cancelAllConfirmations(decision = "denied") {
  for (const entry of [...confirms.values()]) entry.resolve(decision);
}

// ---------------------------------------------------------------- CDP operations

async function axTree(tabId) {
  const res = await cdp.call(tabId, "Accessibility.getFullAXTree", {});
  return Array.isArray(res?.nodes) ? res.nodes : [];
}

function flattenAx(nodes) {
  const byId = new Map(nodes.map((n) => [n.nodeId, n]));
  const childIds = new Set();
  for (const n of nodes) for (const c of n.childIds || []) childIds.add(c);
  const out = [];
  const visit = (node, depth) => {
    out.push({ node, depth });
    for (const childId of node.childIds || []) {
      const child = byId.get(childId);
      if (child) visit(child, depth + 1);
    }
  };
  for (const n of nodes) {
    if (!childIds.has(n.nodeId)) visit(n, 0);
  }
  // Detached cycles (should not happen): append leftovers flat.
  const seen = new Set(out.map((o) => o.node.nodeId));
  for (const n of nodes) if (!seen.has(n.nodeId)) out.push({ node: n, depth: 0 });
  return out;
}

async function describeAttributes(tabId, backendDOMNodeId) {
  try {
    const desc = await cdp.call(tabId, "DOM.describeNode", { backendNodeId: backendDOMNodeId });
    const attrs = desc?.node?.attributes || [];
    const map = {};
    for (let i = 0; i + 1 < attrs.length; i += 2) map[attrs[i]] = attrs[i + 1];
    return { ...map, _tag: desc?.node?.nodeName || "" };
  } catch {
    return null;
  }
}

/**
 * ARGUS-05: a shared tab is pinned to (tabId, lockedOrigin). If the page has moved
 * (by the user or anyone else), end the task and refuse — before every operation
 * and again between sub-steps, not only in navigate/screenshot.
 */
async function assertSharedLocked(task, tabId) {
  if (task.kind !== "shared" || !task.lockedOrigin) return;
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  const origin = tab ? originOf(tab.url || "") : null;
  if (!tab || origin !== task.lockedOrigin) {
    await endTaskLocal(task.taskId, "origin_changed", true);
    throw new CmdError(
      "origin_changed",
      "La pestaña compartida salió de su origen fijado; la tarea terminó.",
      origin ? { currentOrigin: origin } : {},
    );
  }
}

async function buildSnapshot(task, tabId) {
  await assertSharedLocked(task, tabId);
  await ensureAttached(task, tabId);
  const nodes = await axTree(tabId);
  const flat = flattenAx(nodes);
  const refs = new Map();
  const tree = [];
  let counter = 0;
  let described = 0;
  for (const { node, depth } of flat) {
    const role = node.role?.value || "";
    const name = String(node.name?.value || "").replace(/[\r\n\t]+/g, " ").trim().slice(0, 160);
    if (!role && !name) continue;
    counter += 1;
    const ref = `e${counter}`;
    const isTextField = role === "textbox" || role === "searchbox" || role === "combobox";
    const rawValueForAttrs = node.value?.value;
    const hasValue = rawValueForAttrs !== undefined && rawValueForAttrs !== null && rawValueForAttrs !== "";
    // ARGUS-16: evaluate sensitivity on EVERY valued node (incl. spinbutton OTP/CVC
    // fields); over the describe budget, redact by default (fail closed on read).
    const needsAttrs = isTextField || (hasValue && typeof node.backendDOMNodeId === "number");
    let sensitive = false;
    let refAttrs = null;
    if (needsAttrs && typeof node.backendDOMNodeId === "number") {
      if (described < 250) {
        described += 1;
        refAttrs = await describeAttributes(tabId, node.backendDOMNodeId);
        sensitive = refAttrs
          ? isSensitiveField({ type: refAttrs.type, autocomplete: refAttrs.autocomplete, name: refAttrs.name, id: refAttrs.id })
          : true;
      } else {
        sensitive = true;
      }
    }
    refs.set(ref, { backendDOMNodeId: node.backendDOMNodeId, frameId: node.frameId, role, name, sensitive, attrs: refAttrs });
    const rawValue = node.value?.value;
    const entry = { ref, role, name, depth };
    if (rawValue !== undefined && rawValue !== null && rawValue !== "") {
      entry.value = refs.get(ref).sensitive ? "[redactado]" : String(rawValue).slice(0, 500);
    }
    tree.push(entry);
  }
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  const url = tab?.url ? stripUrlForSummary(tab.url) : "";
  snapshotCounter += 1;
  const snapshotId = `snap_${Date.now().toString(36)}_${snapshotCounter}`;
  const list = snapshotsByTab.get(tabId) || [];
  list.push({ snapshotId, refs, url, at: Date.now() });
  while (list.length > 3) list.shift();
  snapshotsByTab.set(tabId, list);
  const dialog = pendingDialogs.get(tabId) || null;
  return {
    snapshotId,
    url,
    title_untrusted: sanitizeUntrustedTitle(tab?.title || ""),
    tree,
    ...(dialog ? { dialog } : {}),
    notice: "frames: main + same-process iframes (cross-origin OOPIF llega en S9).",
  };
}

function findRef(tabId, ref, snapshotId) {
  const list = snapshotsByTab.get(tabId) || [];
  const ordered = snapshotId ? [...list].reverse().find((s) => s.snapshotId === snapshotId) : list[list.length - 1];
  const candidates = ordered ? [ordered] : [];
  if (snapshotId && !ordered) return null;
  for (const snap of candidates) {
    const hit = snap.refs.get(ref);
    if (hit) return hit;
  }
  // A ref from an older snapshot of the same tab is stale, never silently rebound.
  return null;
}

async function freshAttrs(tabId, refInfo) {
  const attrs = await describeAttributes(tabId, refInfo.backendDOMNodeId);
  return attrs;
}

function sensitiveOf(refInfo, attrs) {
  if (refInfo.sensitive) return true;
  if (!attrs) return false;
  return isSensitiveField({ type: attrs.type, autocomplete: attrs.autocomplete, name: attrs.name, id: attrs.id });
}

async function waitForLoad(tabId, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastUrl = null;
  let stableCount = 0;
  while (Date.now() < deadline) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) throw new CmdError("tab_not_in_task", "La pestaña ya no existe.");
    if (tab.status === "complete") {
      if (tab.url === lastUrl) {
        stableCount += 1;
        if (stableCount >= 2) return;
      } else {
        lastUrl = tab.url;
        stableCount = 0;
      }
    }
    await sleep(250);
  }
  throw new CmdError("timeout", "La página no terminó de cargar a tiempo.");
}

async function collectNewTabs(task, tabId, since) {
  const fresh = [];
  for (const [newTabId, info] of recentTabs) {
    if (info.openerTabId !== tabId || info.at < since) continue;
    const tab = await chrome.tabs.get(newTabId).catch(() => null);
    if (!tab) continue;
    const win = await chrome.windows.get(tab.windowId).catch(() => null);
    fresh.push({ tabId: newTabId, windowId: tab.windowId, windowType: win?.type || "normal", url: stripUrlForSummary(tab.url || "") });
  }
  const grouped = [];
  let popupOutside = false;
  for (const entry of fresh) {
    if (entry.windowType === "normal" && task.kind === "own" && task.groupId != null) {
      try {
        await chrome.tabs.group({ groupId: task.groupId, tabIds: [entry.tabId] });
        if (!task.tabs.some((tb) => tb.tabId === entry.tabId)) {
          const tab = await chrome.tabs.get(entry.tabId);
          task.tabs.push({
            tabId: entry.tabId,
            origin: originOf(tab.url || "") || "",
            host: hostOf(tab.url || "") || "",
            titleUntrusted: sanitizeUntrustedTitle(tab.title || ""),
          });
        }
        grouped.push(entry);
      } catch { /* racing close */ }
    } else if (entry.windowType !== "normal") {
      popupOutside = true;
    }
  }
  if (grouped.length > 0) await saveTasks();
  return { newTabs: grouped, ...(popupOutside ? { popup_outside_group: true } : {}) };
}

async function doConfirmIfNeeded(task, tab, { actionLabel, accessibleName = "", consequential = false, isFileInput = false, epoch }) {
  const tabUrl = tab?.url || "";
  const sensitive = isSensitiveDomain(tabUrl, config.sensitiveDomains);
  const verdict = needsConfirmation({ accessibleName, consequential, sensitiveDomain: sensitive, isFileInput });
  if (!verdict.needed) return;
  const host = hostOf(tabUrl) || stripUrlForSummary(tabUrl) || "esta pestaña";
  assertEpoch(task, epoch);
  const decision = await requestConfirmation({ task, actionLabel, host });
  assertEpoch(task, epoch);
  if (decision === "timeout") throw new CmdError("confirmation_timeout", "La confirmación caducó (120 s); la acción no se realizó.");
  if (decision !== "allowed") throw new CmdError("confirmation_denied", "El usuario denegó esta acción.");
}

const KEY_DEFS = {
  Enter: { key: "Enter", code: "Enter", vk: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", vk: 9 },
  Escape: { key: "Escape", code: "Escape", vk: 27 },
  Backspace: { key: "Backspace", code: "Backspace", vk: 8 },
  Delete: { key: "Delete", code: "Delete", vk: 46 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", vk: 40 },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", vk: 38 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", vk: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", vk: 39 },
  Home: { key: "Home", code: "Home", vk: 36 },
  End: { key: "End", code: "End", vk: 35 },
  PageDown: { key: "PageDown", code: "PageDown", vk: 34 },
  PageUp: { key: "PageUp", code: "PageUp", vk: 33 },
  " ": { key: " ", code: "Space", vk: 32, text: " " },
};

async function runAct(task, tabId, cmdArgs, epoch) {
  const action = cmdArgs.action;
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) throw new CmdError("tab_not_in_task", "La pestaña ya no existe.");
  const urlCheck = checkUrl(tab.url || "", config.blockedDomains);
  if (urlCheck.blocked) throw new CmdError("url_blocked", "Esta URL está bloqueada.");
  const since = Date.now();

  if (action === "wait") {
    const timeoutMs = Math.min(WAIT_MAX_MS, typeof cmdArgs.timeoutMs === "number" ? cmdArgs.timeoutMs : WAIT_MAX_MS);
    const until = cmdArgs.until;
    if (typeof until === "string" && until.startsWith("text:")) {
      const needle = until.slice("text:".length);
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        assertEpoch(task, epoch);
        const nodes = await axTree(tabId).catch(() => []);
        const found = nodes.some((n) => String(n.name?.value || "").includes(needle) || String(n.value?.value || "").includes(needle));
        if (found) return { ok: true, url: stripUrlForSummary(tab.url || ""), waited: "text" };
        await sleep(250);
      }
      throw new CmdError("timeout", `El texto no apareció en ${timeoutMs} ms.`);
    }
    if (until === "load" || until === undefined) {
      await waitForLoad(tabId, timeoutMs);
      return { ok: true, url: stripUrlForSummary(tab.url || ""), waited: "load" };
    }
    const ms = typeof until === "number" ? until : Number(until);
    if (Number.isFinite(ms)) {
      await sleep(Math.min(WAIT_MAX_MS, Math.max(0, ms)));
      return { ok: true, url: stripUrlForSummary(tab.url || ""), waited: "ms" };
    }
    throw new CmdError("invalid_arguments", "wait.until debe ser \"load\", \"text:<cadena>\" o milisegundos.");
  }

  if (action === "navigate") {
    const target = typeof cmdArgs.value === "string" ? cmdArgs.value : "";
    const targetCheck = checkUrl(target, config.blockedDomains);
    if (targetCheck.blocked) throw new CmdError("url_blocked", "URL destino bloqueada.");
    if (task.kind === "shared" && task.lockedOrigin && targetCheck.origin !== task.lockedOrigin) {
      throw new CmdError("shared_tab_origin_locked", `La pestaña compartida está fijada a ${task.lockedOrigin}.`);
    }
    // ARGUS-02: navigating into a sensitive domain is a mutating action too.
    await doConfirmIfNeeded(task, { url: target }, {
      actionLabel: `navegar a ${targetCheck.host || "otra página"}`,
      accessibleName: "",
      consequential: cmdArgs.consequential === true,
      epoch,
    });
    assertEpoch(task, epoch);
    expectedNavigations.set(tabId, { origin: targetCheck.origin, until: Date.now() + 15_000 });
    await ensureAttached(task, tabId);
    assertEpoch(task, epoch);
    await cdp.call(tabId, "Page.navigate", { url: target });
    await waitForLoad(tabId, Math.min(WAIT_MAX_MS, typeof cmdArgs.timeoutMs === "number" ? cmdArgs.timeoutMs : WAIT_MAX_MS)).catch(() => {});
    await assertSharedLocked(task, tabId);
    const after = await chrome.tabs.get(tabId).catch(() => null);
    const popups = await collectNewTabs(task, tabId, since);
    return { ok: true, url: stripUrlForSummary(after?.url || target), navigated: true, ...popups };
  }

  // click / type / press need a ref.
  const ref = cmdArgs.ref;
  const refInfo = findRef(tabId, ref, cmdArgs.snapshotId);
  if (!refInfo) throw new CmdError("stale_ref", "La referencia ya no existe; pide un nuevo snapshot.");
  const attrs = await freshAttrs(tabId, refInfo).catch(() => null);
  if (!attrs && refInfo.backendDOMNodeId == null) throw new CmdError("stale_ref", "El nodo ya no existe; pide un nuevo snapshot.");
  const sensitive = sensitiveOf(refInfo, attrs);
  const isFile = String(attrs?.type || "").toLowerCase() === "file";

  if (action === "type") {
    if (sensitive) throw new CmdError("sensitive_field", "Ese campo es sensible; el bot no puede escribir en él.");
    // ARGUS-02: every mutating action on a sensitive domain confirms first.
    await doConfirmIfNeeded(task, tab, {
      actionLabel: `escribir en «${refInfo.name || "un campo"}»`,
      accessibleName: refInfo.name,
      consequential: cmdArgs.consequential === true,
      epoch,
    });
    await assertSharedLocked(task, tabId);
    await ensureAttached(task, tabId);
    assertEpoch(task, epoch);
    await cdp.call(tabId, "DOM.focus", { backendNodeId: refInfo.backendDOMNodeId });
    assertEpoch(task, epoch);
    await cdp.call(tabId, "Input.insertText", { text: String(cmdArgs.value ?? "") });
    return { ok: true, url: stripUrlForSummary(tab.url || "") };
  }

  if (action === "click") {
    await throttle(task.taskId);
    await doConfirmIfNeeded(task, tab, {
      actionLabel: `hacer clic en «${refInfo.name || "un elemento"}»`,
      accessibleName: refInfo.name,
      consequential: cmdArgs.consequential === true,
      isFileInput: isFile,
      epoch,
    });
    await assertSharedLocked(task, tabId);
    await ensureAttached(task, tabId);
    assertEpoch(task, epoch);
    await cdp.call(tabId, "DOM.scrollIntoViewIfNeeded", { backendNodeId: refInfo.backendDOMNodeId });
    assertEpoch(task, epoch);
    const box = await cdp.call(tabId, "DOM.getBoxModel", { backendNodeId: refInfo.backendDOMNodeId }).catch(() => null);
    const quad = box?.content || box?.border;
    if (!quad || quad.length < 8) throw new CmdError("stale_ref", "El nodo ya no tiene caja visible; pide un nuevo snapshot.");
    const cx = (quad[0] + quad[2] + quad[4] + quad[6]) / 4;
    const cy = (quad[1] + quad[3] + quad[5] + quad[7]) / 4;
    assertEpoch(task, epoch);
    await cdp.call(tabId, "Input.dispatchMouseEvent", { type: "mousePressed", x: cx, y: cy, button: "left", clickCount: 1 });
    assertEpoch(task, epoch);
    await cdp.call(tabId, "Input.dispatchMouseEvent", { type: "mouseReleased", x: cx, y: cy, button: "left", clickCount: 1 });
    await sleep(250);
    const after = await chrome.tabs.get(tabId).catch(() => null);
    const popups = await collectNewTabs(task, tabId, since);
    return { ok: true, url: stripUrlForSummary(after?.url || tab.url || ""), navigated: (after?.url || "") !== (tab.url || ""), ...popups };
  }

  if (action === "press") {
    const keyName = String(cmdArgs.key || "");
    const def = KEY_DEFS[keyName] || (keyName.length === 1 ? { key: keyName, code: `Key${keyName.toUpperCase()}`, vk: keyName.charCodeAt(0), text: keyName } : null);
    if (!def) throw new CmdError("invalid_arguments", `Tecla no soportada en esta rebanada: ${keyName}`);
    await throttle(task.taskId);
    // Enter in a form that carries sensitive fields counts as consequential (Ada §3.5c).
    let formHasSensitive = false;
    if (keyName === "Enter") {
      const list = snapshotsByTab.get(tabId) || [];
      const latest = list[list.length - 1];
      if (latest) for (const info of latest.refs.values()) if (info.sensitive) { formHasSensitive = true; break; }
    }
    // ARGUS-02: sensitive domains confirm EVERY mutating action, Enter included.
    await doConfirmIfNeeded(task, tab, {
      actionLabel: formHasSensitive
        ? "enviar un formulario con campos sensibles (Enter)"
        : `pulsar ${keyName} en «${refInfo.name || "un elemento"}»`,
      accessibleName: refInfo.name,
      consequential: cmdArgs.consequential === true || formHasSensitive,
      epoch,
    });
    await assertSharedLocked(task, tabId);
    await ensureAttached(task, tabId);
    assertEpoch(task, epoch);
    // ARGUS-19: keys go to the ref we confirmed about, so focus it first.
    try {
      await cdp.call(tabId, "DOM.focus", { backendNodeId: refInfo.backendDOMNodeId });
    } catch {
      throw new CmdError("stale_ref", "El nodo ya no existe; pide un nuevo snapshot.");
    }
    assertEpoch(task, epoch);
    const base = { key: def.key, code: def.code, windowsVirtualKeyCode: def.vk, nativeVirtualKeyCode: def.vk, modifiers: 0 };
    await cdp.call(tabId, "Input.dispatchKeyEvent", { ...base, type: "keyDown", ...(def.text ? { text: def.text, unmodifiedText: def.text } : {}) });
    assertEpoch(task, epoch);
    await cdp.call(tabId, "Input.dispatchKeyEvent", { ...base, type: "keyUp" });
    return { ok: true, url: stripUrlForSummary(tab.url || "") };
  }

  throw new CmdError("operation_not_allowed", `Acción no disponible en esta rebanada: ${action}`);
}

function resolveTaskTab(task, cmdArgs) {
  const wanted = typeof cmdArgs.tabId === "number" ? cmdArgs.tabId : task.tabs[0]?.tabId;
  if (typeof wanted !== "number") throw new CmdError("tab_not_in_task", "La tarea no tiene pestañas abiertas.");
  if (!task.tabs.some((tb) => tb.tabId === wanted)) {
    throw new CmdError("tab_not_in_task", "Esa pestaña no pertenece a esta tarea.");
  }
  return wanted;
}

async function handleCmd(msg) {
  const cmd = msg.cmd || {};
  const taskId = cmd.taskId;
  const epoch = typeof cmd.epoch === "number" ? cmd.epoch : undefined;
  const task = tasks[taskId];
  if (!task) throw new CmdError("no_task", "Tarea desconocida.");
  const gated = gateTask(taskId, epoch, task.botSlug);
  const op = cmd.op;
  const args = cmd.args || {};
  return enqueue(task.taskId, async () => {
    assertEpoch(gated, epoch);
    // ARGUS-05: shared-tab lock checked before EVERY tab operation (close exempt:
    // releasing a moved tab must stay possible).
    if (op === "snapshot" || op === "act" || op === "screenshot") {
      await assertSharedLocked(gated, resolveTaskTab(gated, args));
      assertEpoch(gated, epoch);
    }
    let data;
    if (op === "snapshot") {
      const tabId = resolveTaskTab(gated, args);
      data = await buildSnapshot(gated, tabId);
    } else if (op === "act") {
      const tabId = resolveTaskTab(gated, args);
      data = await runAct(gated, tabId, args, epoch);
    } else if (op === "screenshot") {
      const tabId = resolveTaskTab(gated, args);
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!tab) throw new CmdError("tab_not_in_task", "La pestaña ya no existe.");
      if (isSensitiveDomain(tab.url || "", config.sensitiveDomains)) {
        throw new CmdError("sensitive_domain", "Captura denegada en un dominio sensible.");
      }
      await assertSharedLocked(gated, tabId);
      await ensureAttached(gated, tabId);
      assertEpoch(gated, epoch);
      const shot = await cdp.call(tabId, "Page.captureScreenshot", {
        format: "png",
        captureBeyondViewport: args.fullPage === true,
      });
      data = { pngBase64: shot?.data || "", host: hostOf(tab.url || "") || "" };
      if (!data.pngBase64) throw new CmdError("debugger_unavailable", "La captura volvió vacía.");
    } else if (op === "openTab") {
      if (gated.kind === "shared") throw new CmdError("shared_tab_origin_locked", "Una pestaña compartida no abre pestañas nuevas; usa tu grupo propio.");
      const target = typeof args.url === "string" ? args.url : "";
      const check = checkUrl(target, config.blockedDomains);
      if (check.blocked) throw new CmdError("url_blocked", "URL bloqueada.");
      const tab = await chrome.tabs.create({ url: target, windowId: (await chrome.tabs.get(gated.tabs[0].tabId)).windowId, active: false });
      if (gated.groupId != null) {
        try { await chrome.tabs.group({ groupId: gated.groupId, tabIds: [tab.id] }); } catch { /* group closed */ }
      }
      gated.tabs.push({
        tabId: tab.id,
        origin: check.origin || "",
        host: check.host || "",
        titleUntrusted: sanitizeUntrustedTitle(tab.title || ""),
      });
      await saveTasks();
      sendTaskUpdate(gated);
      data = { ok: true, tabId: tab.id, url: target };
    } else if (op === "close") {
      if (typeof args.tabId === "number") {
        const tabId = args.tabId;
        if (!gated.tabs.some((tb) => tb.tabId === tabId)) throw new CmdError("tab_not_in_task", "Esa pestaña no pertenece a esta tarea.");
        if (gated.kind === "shared") {
          // Never close the user's personal tab: releasing ends the task.
          await endTaskLocal(gated.taskId, "bot_closed", true);
          data = { ok: true, released: true };
        } else {
          await safeDetach(tabId);
          await chrome.tabs.remove(tabId).catch(() => {});
          gated.tabs = gated.tabs.filter((tb) => tb.tabId !== tabId);
          if (gated.tabs.length === 0) {
            await endTaskLocal(gated.taskId, "bot_closed", true);
          } else {
            await saveTasks();
            sendTaskUpdate(gated);
          }
          data = { ok: true, closedTabId: tabId };
        }
      } else {
        await endTaskLocal(gated.taskId, "bot_closed", true);
        data = { ok: true, ended: true };
      }
    } else {
      throw new CmdError("operation_not_allowed", `Operación no disponible en esta rebanada: ${op}`);
    }
    await noteCommand(gated);
    noteActivity(resolveTaskTabSafe(gated));
    return data;
  });
}

function resolveTaskTabSafe(task) {
  return task.tabs[0]?.tabId;
}

// ---------------------------------------------------------------- task.create handlers

async function handleTaskCreate(msg) {
  const bot = String(msg.bot || "");
  const url = typeof msg.url === "string" ? msg.url : "";
  if (!botEnabled(bot)) throw new CmdError("bot_not_enabled", `${bot} no está habilitado en este navegador.`);
  const check = checkUrl(url, config.blockedDomains);
  if (check.blocked) throw new CmdError("url_blocked", "URL bloqueada.");
  let windowId;
  try {
    const win = await chrome.windows.getLastFocused({ windowTypes: ["normal"] });
    windowId = win.id;
  } catch {
    const win = await chrome.windows.getLastFocused();
    windowId = win.id;
  }
  const tab = await chrome.tabs.create({ url, windowId, active: true });
  const groupId = await chrome.tabs.group({ tabIds: [tab.id] });
  const titleHint = typeof msg.title === "string" && msg.title ? msg.title : check.host || "";
  const task = {
    taskId: newTaskId(),
    botSlug: bot,
    kind: "own",
    state: "standby",
    epoch: 1,
    groupId,
    lockedOrigin: null,
    clientMessageId: null,
    endReason: null,
    titleHint: sanitizeUntrustedTitle(titleHint),
    tabs: [{
      tabId: tab.id,
      origin: check.origin || "",
      host: check.host || "",
      titleUntrusted: sanitizeUntrustedTitle(tab.title || ""),
    }],
    createdAt: Date.now(),
    lastCommandAt: Date.now(),
  };
  tasks[task.taskId] = task;
  await updateGroupTitle(task);
  await saveTasks();
  await notifyTaskStarted(task);
  broadcastState();
  logEvent("task", `${bot} creó un grupo propio (${check.host || check.origin})`);
  return { taskId: task.taskId, groupId, tabId: tab.id, title: task.tabs[0].titleUntrusted };
}

async function handleTaskCreateShared(msg) {
  const bot = String(msg.bot || "");
  const tabId = msg.tabId;
  const expectedOrigin = typeof msg.expectedOrigin === "string" ? msg.expectedOrigin : "";
  const clientMessageId = typeof msg.clientMessageId === "string" ? msg.clientMessageId : null;
  if (!botEnabled(bot)) throw new CmdError("bot_not_enabled", `${bot} no está habilitado en este navegador.`);
  if (typeof tabId !== "number") throw new CmdError("invalid_arguments", "tabId requerido.");
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) throw new CmdError("tab_not_in_task", "La pestaña ya no existe.");
  const check = checkUrl(tab.url || "", config.blockedDomains);
  if (check.blocked) throw new CmdError("url_blocked", "La pestaña está en una URL bloqueada.");
  const currentOrigin = check.origin;
  if (expectedOrigin && currentOrigin !== expectedOrigin) {
    throw new CmdError("origin_changed", "La pestaña cambió de origen.", { currentOrigin });
  }
  // Idempotent retry: same clientMessageId reuses the live task ONLY for the same
  // tab and origin (ARGUS-04). A reused identity from another tab must never hand
  // back that tab's task — the web side mints a fresh id per chip now, so a mismatch
  // here is a clean tab_changed error, not a silent wrong-tab share.
  if (clientMessageId) {
    const existing = activeTasks().find((t) => t.clientMessageId === clientMessageId && t.deviceId === undefined);
    if (existing) {
      const sameTab = existing.tabs[0]?.tabId === tabId;
      const sameOrigin = existing.lockedOrigin === currentOrigin && (!expectedOrigin || existing.lockedOrigin === expectedOrigin);
      if (!sameTab || !sameOrigin) {
        throw new CmdError("tab_changed", "Esa identidad de compartición pertenece a otra pestaña.", { currentOrigin: currentOrigin || undefined });
      }
      return { taskId: existing.taskId, origin: existing.lockedOrigin, tabId, reused: true };
    }
  }
  const clash = taskByTab(tabId);
  if (clash) throw new CmdError("tab_not_in_task", "Esa pestaña ya pertenece a otra tarea viva.");
  const task = {
    taskId: newTaskId(),
    botSlug: bot,
    kind: "shared",
    state: "standby",
    epoch: 1,
    groupId: null,
    lockedOrigin: currentOrigin,
    clientMessageId,
    endReason: null,
    titleHint: "",
    tabs: [{
      tabId,
      origin: currentOrigin || "",
      host: check.host || "",
      titleUntrusted: sanitizeUntrustedTitle(tab.title || ""),
    }],
    createdAt: Date.now(),
    lastCommandAt: Date.now(),
  };
  tasks[task.taskId] = task;
  await saveTasks();
  await notifyTaskStarted(task);
  broadcastState();
  logEvent("task", `${bot} recibió una pestaña compartida (${check.host || currentOrigin})`);
  return { taskId: task.taskId, origin: currentOrigin, tabId };
}

// ---------------------------------------------------------------- WebSocket to bridge

function wsSend(msg) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ v: PROTOCOL_VERSION, ...msg }));
    return true;
  }
  return false;
}

function shouldKeepWsConnected() {
  return Boolean(config.deviceId && config.token) &&
    (config.enabledBots.length > 0 || panelPorts.size > 0 || activeTasks().length > 0);
}

function disconnectWsPolicy() {
  cancelAllConfirmations("denied");
  clearWsTimers();
  if (ws) {
    const old = ws;
    ws = null;
    try { old.close(1000, "idle_policy"); } catch { /* ignore */ }
  }
  wsState = "idle_disconnected";
  wsError = null;
  updateBadge();
  broadcastState();
}

function clearWsTimers() {
  if (wsKeepaliveTimer) { clearInterval(wsKeepaliveTimer); wsKeepaliveTimer = null; }
  if (wsReconnectTimer) { clearTimeout(wsReconnectTimer); wsReconnectTimer = null; }
}

async function replyResult(id, producer) {
  try {
    const data = await producer();
    wsSend({ type: "result", id, ok: true, data });
  } catch (err) {
    const wire = err instanceof CmdError ? err.toWire() : { code: "invalid_arguments", retryable: false, message: String(err?.message || err) };
    wsSend({ type: "result", id, ok: false, error: wire });
  }
}

function ensureWsConnection(force = false) {
  if (!config.deviceId || !config.token) return;
  if (!force && !shouldKeepWsConnected()) {
    if (ws) disconnectWsPolicy();
    return;
  }
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  clearWsTimers();
  wsState = wsReconnectAttempt > 0 ? "reconnecting" : "connecting";
  wsError = null;
  broadcastState();

  let sock;
  try {
    sock = new WebSocket(config.bridgeWssUrl);
  } catch (err) {
    wsState = "error";
    wsError = String(err?.message || err);
    broadcastState();
    return;
  }
  ws = sock;

  sock.addEventListener("open", () => {
    if (ws !== sock) return;
    wsReconnectAttempt = 0;
    lastHelloAt = Date.now();
    wsSend({
      type: "hello",
      protocol: PROTOCOL_VERSION,
      deviceId: config.deviceId,
      token: config.token,
      extVersion: chrome.runtime.getManifest().version,
      botsEnabled: [...config.enabledBots],
      // ARGUS-06: local states are re-sent on reconnect, incl. pre-offline human control.
      tasks: activeTasks().map((t) => ({
        taskId: t.taskId, state: t.state, epoch: t.epoch,
        ...(t.stateBeforeOffline ? { stateBeforeOffline: t.stateBeforeOffline } : {}),
      })),
    });
    wsKeepaliveTimer = setInterval(() => wsSend({ type: "ping", t: Date.now() }), CLIENT_KEEPALIVE_MS);
  });

  sock.addEventListener("message", async (ev) => {
    if (ws !== sock) return;
    let msg;
    try { msg = JSON.parse(String(ev.data)); } catch { return; }
    await ready;
    if (msg.type === "task.sharedCreated" && msg.id && pendingWsRequests.has(msg.id)) {
      const pending = pendingWsRequests.get(msg.id);
      pendingWsRequests.delete(msg.id);
      pending.resolve(msg);
    } else if (msg.type === "device.bots") {
      // Bridge push (mcpSeenAt signal); our own device.bots sends keep working untouched.
      if (msg.mcpSeenAt) mcpSeenAt = sanitizeMcpSeenAt(msg.mcpSeenAt);
      broadcastState();
    } else if (msg.type === "welcome") {
      wsState = "connected";
      wsError = null;
      wsScopes = Array.isArray(msg.scopes) ? msg.scopes : [];
      if (msg.mcpSeenAt) mcpSeenAt = sanitizeMcpSeenAt(msg.mcpSeenAt);
      if (typeof msg.threebotUrl === "string") {
        config.threebotUrl = msg.threebotUrl;
        await saveConfig();
      }
      const bridgeTasks = Array.isArray(msg.tasks) ? msg.tasks : [];
      const bridgeById = new Map(bridgeTasks.filter((t) => t && typeof t.taskId === "string").map((t) => [t.taskId, t]));
      for (const task of activeTasks()) {
        if (task.state === "paused_offline") {
          // ARGUS-06: local human control survives reconnect, whatever the bridge says.
          if (task.stateBeforeOffline === "human_control") {
            task.state = "human_control";
          } else {
            const remote = bridgeById.get(task.taskId);
            task.state = remote?.state && remote.state !== "paused_offline"
              ? remote.state
              : (task.stateBeforeOffline || "standby");
          }
          task.stateBeforeOffline = undefined;
        }
      }
      await saveTasks();
      // ARGUS-12: live tasks the bridge does not know after (re)connect are
      // zombies of a bridge restart: end them locally instead of lying in the UI.
      // Tasks created after our hello are exempt (they cannot be in this welcome).
      for (const task of [...activeTasks()]) {
        if ((task.createdAt || 0) > lastHelloAt) continue;
        if (!bridgeById.has(task.taskId)) {
          await endTaskLocal(task.taskId, "browser_restart", false);
        }
      }
      logEvent("ws", "Conectado al bridge");
      broadcastState();
    } else if (msg.type === "ping") {
      wsSend({ type: "pong", t: msg.t });
    } else if (msg.type === "cmd") {
      await replyResult(msg.id, () => handleCmd(msg));
    } else if (msg.type === "task.create") {
      await replyResult(msg.id, () => handleTaskCreate(msg));
    } else if (msg.type === "task.createShared") {
      await replyResult(msg.id, () => handleTaskCreateShared(msg));
    } else if (msg.type === "task.update" && msg.task) {
      // Bridge mirror (e.g. idle sweep): adopt newer epoch/state locally —
      // but NEVER a transition out of human_control (ARGUS-06), nor a resurrection.
      // ARGUS-21 defense-in-depth: if bridge sends state:"ended", terminate locally too.
      const local = tasks[msg.task.taskId];
      if (local && local.state !== "ended" && msg.task.state === "ended") {
        const known = ["bot_closed", "dispatch_failed", "stop", "stop_all", "bot_disabled", "device_revoked"];
        const reason = known.includes(msg.task.endReason) ? msg.task.endReason : "bot_closed";
        await endTaskLocal(msg.task.taskId, reason, false);
      } else if (local && local.state !== "ended" && typeof msg.task.epoch === "number" && msg.task.epoch >= local.epoch) {
        const humanHeld = local.state === "human_control" || local.stateBeforeOffline === "human_control";
        if (!(humanHeld && msg.task.state && msg.task.state !== "human_control")) {
          local.epoch = msg.task.epoch;
          if (msg.task.state && msg.task.state !== "ended") local.state = msg.task.state;
          await saveTasks();
          broadcastState();
        }
      }
    } else if (msg.type === "task.end" && typeof msg.taskId === "string") {
      // ARGUS-07: bridge-instructed cleanup (e.g. dispatch_failed), ungated by epoch.
      const known = ["bot_closed", "dispatch_failed", "stop", "stop_all", "bot_disabled", "device_revoked"];
      const reason = known.includes(msg.reason) ? msg.reason : "bot_closed";
      await endTaskLocal(msg.taskId, reason, false);
    }
  });

  sock.addEventListener("close", async (ev) => {
    if (ws !== sock) return;
    // ARGUS-03: no confirmation may execute after the bridge loses the command.
    cancelAllConfirmations("denied");
    clearWsTimers();
    ws = null;
    if (ev.code === 4403) {
      wsState = "revoked";
      wsError = "Dispositivo revocado. Vuelve a vincular.";
      logEvent("error", wsError);
      updateBadge();
      broadcastState();
      return;
    }
    if (ev.code === 4426) {
      wsState = "incompatible";
      wsError = "Versiones incompatibles entre extensión y bridge.";
      logEvent("error", wsError);
      updateBadge();
      broadcastState();
      return;
    }
    let pausedAny = false;
    for (const task of activeTasks()) {
      if (task.state === "standby" || task.state === "active" || task.state === "human_control") {
        task.stateBeforeOffline = task.state;
        task.state = "paused_offline";
        pausedAny = true;
      }
    }
    if (pausedAny) await saveTasks();
    if (!shouldKeepWsConnected()) {
      wsState = "idle_disconnected";
      updateBadge();
      broadcastState();
      return;
    }
    wsReconnectAttempt += 1;
    wsState = "reconnecting";
    const base = Math.min(30_000, 1000 * Math.pow(2, Math.min(5, wsReconnectAttempt - 1)));
    const delay = Math.round(base * (0.8 + Math.random() * 0.4));
    wsError = `Reconectando en ${Math.ceil(delay / 1000)} s…`;
    updateBadge();
    broadcastState();
    wsReconnectTimer = setTimeout(() => ensureWsConnection(), delay);
  });

  sock.addEventListener("error", () => { /* close handles reconnect */ });
}

async function pairWithBridge({ bridgeWssUrl, code, deviceName }) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (res) => { if (!settled) { settled = true; resolve(res); } };
    let sock;
    try {
      sock = new WebSocket(bridgeWssUrl);
    } catch (err) {
      finish({ ok: false, error: `URL inválida: ${err?.message || err}` });
      return;
    }
    const timer = setTimeout(() => {
      try { sock.close(); } catch { /* ignore */ }
      finish({ ok: false, error: "No se puede conectar al bridge (timeout)." });
    }, 8000);
    sock.addEventListener("open", () => {
      sock.send(JSON.stringify({
        v: PROTOCOL_VERSION, type: "pair", code,
        deviceName: deviceName || "Brave-Lenovo",
        extVersion: chrome.runtime.getManifest().version,
      }));
    });
    sock.addEventListener("message", async (ev) => {
      let msg;
      try { msg = JSON.parse(String(ev.data)); } catch { return; }
      if (msg.type === "paired" && msg.deviceId && msg.token) {
        clearTimeout(timer);
        config.bridgeWssUrl = bridgeWssUrl;
        config.deviceId = msg.deviceId;
        config.token = msg.token;
        config.deviceName = deviceName || "Brave-Lenovo";
        wsScopes = Array.isArray(msg.scopes) ? msg.scopes : [];
        if (msg.threebotUrl) config.threebotUrl = msg.threebotUrl;
        await saveConfig();
        try { sock.close(1000, "paired"); } catch { /* ignore */ }
        logEvent("pair", `Dispositivo conectado (${msg.deviceId})`);
        ensureWsConnection(true);
        finish({ ok: true, deviceId: msg.deviceId, scopes: wsScopes, threebotUrl: config.threebotUrl });
      }
    });
    sock.addEventListener("close", (ev) => {
      clearTimeout(timer);
      if (settled) return;
      let errMsg = "No se pudo emparejar con el bridge.";
      if (ev.code === 4429) errMsg = "Código quemado tras demasiados intentos. Genera otro en el HP.";
      else if (ev.code === 4401) errMsg = ev.reason === "expired" ? "Código caducado. Genera otro en el HP." : "Código inválido o ya usado.";
      else if (ev.code === 4403) errMsg = "Esta extensión no está autorizada para este bridge.";
      finish({ ok: false, error: errMsg });
    });
    sock.addEventListener("error", () => {
      clearTimeout(timer);
      finish({ ok: false, error: "No se puede conectar al bridge. Revisa Tailscale y el puerto :10007." });
    });
  });
}

function sendDeviceBots() {
  wsSend({ type: "device.bots", enabled: [...config.enabledBots] });
}

// ---------------------------------------------------------------- panel messages

/** The active tab of the panel's window (last focused normal window). When the
 * panel itself is that active tab (tab surface), fall back to the last tab the
 * user had active before focusing the panel. */
async function getPanelActiveTab() {
  let tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
  if (!tabs?.length) {
    try {
      const win = await chrome.windows.getLastFocused({ windowTypes: ["normal"] });
      tabs = await chrome.tabs.query({ active: true, windowId: win.id });
    } catch { /* ignore */ }
  }
  let tab = tabs?.[0];
  if (tab && panelTabId != null && tab.id === panelTabId && lastNonPanelActiveTabId != null && lastNonPanelActiveTabId !== panelTabId) {
    const alt = await chrome.tabs.get(lastNonPanelActiveTabId).catch(() => null);
    if (alt) tab = alt;
  }
  if (!tab || typeof tab.id !== "number") return null;
  const check = checkUrl(tab.url || "", config.blockedDomains);
  return {
    tabId: tab.id,
    url: tab.url || "",
    origin: check.origin || originOf(tab.url || "") || "",
    host: check.host || hostOf(tab.url || "") || "",
    titleUntrusted: sanitizeUntrustedTitle(tab.title || ""),
    faviconUrl: tab.favIconUrl || "",
    blocked: check.blocked,
    sensitive: isSensitiveDomain(tab.url || "", config.sensitiveDomains),
  };
}

async function handlePanelMessage(msg) {
  switch (msg?.type) {
    case "getState":
      return { ok: true, state: getPublicState() };
    case "pair":
      return pairWithBridge(msg);
    case "forgetPairing": {
      await stopAllLocal("device_revoked");
      config.deviceId = null;
      config.token = null;
      config.enabledBots = [];
      await saveConfig();
      disconnectWsPolicy();
      logEvent("pair", "Vinculación local olvidada.");
      return { ok: true };
    }
    case "enableBot": {
      const slug = String(msg.botSlug || "");
      if (!slug) return { ok: false, error: "botSlug requerido" };
      if (!config.enabledBots.includes(slug)) config.enabledBots.push(slug);
      await saveConfig();
      sendDeviceBots();
      ensureWsConnection(true);
      logEvent("bots", `${slug} habilitado en este navegador`);
      return { ok: true, enabledBots: [...config.enabledBots] };
    }
    case "disableBot": {
      const slug = String(msg.botSlug || "");
      config.enabledBots = config.enabledBots.filter((s) => s !== slug);
      await saveConfig();
      for (const task of activeTasks().filter((t) => t.botSlug === slug)) {
        await endTaskLocal(task.taskId, "bot_disabled", true);
      }
      sendDeviceBots();
      logEvent("bots", `${slug} deshabilitado en este navegador`);
      return { ok: true, enabledBots: [...config.enabledBots] };
    }
    case "updateSettings": {
      if (typeof msg.theme === "string") config.theme = msg.theme;
      if (Array.isArray(msg.blockedDomains)) config.blockedDomains = msg.blockedDomains.filter((d) => typeof d === "string").slice(0, 200);
      if (Array.isArray(msg.sensitiveDomains)) config.sensitiveDomains = msg.sensitiveDomains.filter((d) => typeof d === "string").slice(0, 200);
      if (typeof msg.bridgeWssUrl === "string" && (msg.bridgeWssUrl.startsWith("wss://") || msg.bridgeWssUrl.startsWith("ws://"))) {
        const changed = msg.bridgeWssUrl !== config.bridgeWssUrl;
        config.bridgeWssUrl = msg.bridgeWssUrl;
        if (changed) { disconnectWsPolicy(); }
      }
      let dnrAffected = false;
      if (typeof msg.threebotUrl === "string" && /^https?:\/\//.test(msg.threebotUrl) && msg.threebotUrl !== config.threebotUrl) {
        config.threebotUrl = msg.threebotUrl;
        dnrAffected = true;
      }
      if (typeof msg.compatAllTabs === "boolean" && msg.compatAllTabs !== config.compatAllTabs) {
        config.compatAllTabs = msg.compatAllTabs;
        dnrAffected = true;
      }
      await saveConfig();
      if (dnrAffected) await installThreebotDnrRule();
      broadcastState();
      return { ok: true };
    }
    case "confirmResult": {
      const ok = resolveConfirmation(String(msg.id || ""), msg.approved === true ? "allowed" : "denied");
      return { ok };
    }
    case "stopTask": {
      const taskId = String(msg.taskId || "");
      const done = await endTaskLocal(taskId, "stop", true);
      logEvent("stop", done ? `Tarea de ${done.botSlug} detenida` : "Tarea no encontrada");
      return { ok: Boolean(done) };
    }
    case "stopAll":
      return stopAllLocal("stop_all");
    case "takeOver":
      return setTaskControl(String(msg.taskId || ""), "human_control");
    case "handBack":
      return setTaskControl(String(msg.taskId || ""), "standby");
    case "getActiveTab": {
      const active = await getPanelActiveTab();
      if (!active) return { ok: false, error: "Sin pestaña activa" };
      return { ok: true, ...active };
    }
    case "shareTab":
      return shareTabFromPanel(msg.request || msg);
    case "shareCancel": {
      const done = await endTaskLocal(String(msg.taskId || ""), "dispatch_failed", true);
      return { ok: Boolean(done) };
    }
    case "registerPanelSurface": {
      panelSurface = msg.surface === "tab" ? "tab" : "sidePanel";
      panelTabId = null;
      if (panelSurface === "tab" && typeof msg.tabId === "number") {
        const tab = await chrome.tabs.get(msg.tabId).catch(() => null);
        const ownPrefix = `chrome-extension://${chrome.runtime.id}/`;
        if (tab && typeof tab.url === "string" && tab.url.startsWith(ownPrefix)) panelTabId = msg.tabId;
      }
      // ARGUS-02: persist across SW restarts (validated again on wake).
      try {
        if (panelTabId != null) await chrome.storage.session.set({ tbPanelTabId: panelTabId });
        else await chrome.storage.session.remove("tbPanelTabId");
      } catch { /* session storage unavailable: memory copy still applies */ }
      const dnr = await installThreebotDnrRule();
      broadcastState();
      return { ok: true, panelSurface, panelTabId, dnrReady: dnr.ready };
    }
    case "beginThreebotPairing": {
      pendingPairNonce = typeof msg.nonce === "string" ? msg.nonce : "";
      try { await chrome.storage.session.set({ tbPendingPairNonce: pendingPairNonce }); } catch { /* memory copy still applies */ }
      return { ok: true };
    }
    case "forgetThreebotDevice":
      return forgetThreebotDevice();
    case "getEmbedStatus": {
      const dnr = await installThreebotDnrRule();
      let rules = [];
      try {
        rules = (await chrome.declarativeNetRequest.getSessionRules()).map((r) => ({
          id: r.id,
          tabIds: r.condition && "tabIds" in r.condition ? r.condition.tabIds : null,
        }));
      } catch { /* older Chromium */ }
      return {
        ok: true, dnrReady: dnr.ready, dnrReason: dnr.reason || null, rules,
        threebotPaired: Boolean(config.threebotCredential),
        panelTabId, panelSurface, compatAllTabs: Boolean(config.compatAllTabs), mcpSeenAt: { ...mcpSeenAt },
      };
    }
    default:
      return { ok: false, error: "unknown_message" };
  }
}

// ---------------------------------------------------------------- listeners

chrome.debugger.onDetach.addListener(async (source, reason) => {
  await ready;
  if (typeof source.tabId !== "number") return;
  attachedTabs.delete(source.tabId);
  if (reason === "canceled_by_user") {
    const task = taskByTab(source.tabId);
    if (task && task.state !== "ended") {
      await endTaskLocal(task.taskId, "infobar_cancel", true);
      logEvent("control", `Cancelaste la depuración: tarea de ${task.botSlug} terminada.`);
    }
  }
});

chrome.debugger.onEvent.addListener(async (source, method, params) => {
  await ready;
  if (typeof source.tabId !== "number") return;
  const tabId = source.tabId;
  if (method === "Page.javascriptDialogOpening") {
    pendingDialogs.set(tabId, {
      type: String(params?.type || "alert"),
      message: String(params?.message || "").replace(/[\r\n\t]+/g, " ").slice(0, 500),
    });
  } else if (method === "Page.lifecycleEvent" && params?.name === "load") {
    const waiters = loadWaiters.get(tabId);
    if (waiters) for (const resolve of waiters) resolve();
  }
});

chrome.tabs.onActivated.addListener(({ tabId }) => {
  if (tabId !== panelTabId) lastNonPanelActiveTabId = tabId;
});

chrome.tabs.onCreated.addListener((tab) => {
  if (typeof tab.id === "number") {
    recentTabs.set(tab.id, { openerTabId: tab.openerTabId ?? null, windowId: tab.windowId, at: Date.now() });
  }
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  await ready;
  // ARGUS-02: if the panel's own tab navigates away from the extension page, its
  // exact-tab DNR allowance must die with the navigation — otherwise that normal
  // tab (initiatorDomains matches) would authenticate by device without a cookie.
  if (tabId === panelTabId && changeInfo.url) {
    const ownPrefix = `chrome-extension://${chrome.runtime.id}/`;
    if (!changeInfo.url.startsWith(ownPrefix)) {
      panelTabId = null;
      try { await chrome.storage.session.remove("tbPanelTabId"); } catch { /* ignore */ }
      await installThreebotDnrRule();
      broadcastState();
      logEvent("embed", "La pestaña del panel navegó fuera de la extensión: permiso D5 retirado.");
    }
  }
  const task = taskByTab(tabId);
  if (!task) return;

  if (changeInfo.groupId !== undefined && task.kind === "own" && task.groupId != null && changeInfo.groupId !== task.groupId) {
    await safeDetach(tabId);
    task.tabs = task.tabs.filter((tb) => tb.tabId !== tabId);
    task.epoch += 1;
    if (task.tabs.length === 0) {
      await endTaskLocal(task.taskId, "tab_left_group", true);
      logEvent("isolation", `Pestaña fuera del grupo: tarea de ${task.botSlug} terminada.`);
    } else {
      await saveTasks();
      sendTaskUpdate(task);
      logEvent("isolation", `Pestaña retirada del grupo de ${task.botSlug}.`);
    }
    return;
  }

  if (changeInfo.url) {
    const check = checkUrl(changeInfo.url, config.blockedDomains);
    if (check.blocked) {
      await endTaskLocal(task.taskId, "origin_changed", true);
      logEvent("policy", `Navegación a URL bloqueada: tarea de ${task.botSlug} terminada.`);
      return;
    }
    if (task.kind === "shared" && task.lockedOrigin && check.origin !== task.lockedOrigin) {
      const expected = expectedNavigations.get(tabId);
      const botInitiated = expected && expected.origin === check.origin && expected.until > Date.now();
      if (!botInitiated) {
        await endTaskLocal(task.taskId, "origin_changed", true);
        logEvent("task", `La pestaña compartida cambió de origen: acceso de ${task.botSlug} terminado.`);
        return;
      }
      expectedNavigations.delete(tabId);
    }
    const entry = task.tabs.find((tb) => tb.tabId === tabId);
    if (entry) {
      entry.origin = check.origin || entry.origin;
      entry.host = check.host || entry.host;
      await saveTasks();
      sendTaskUpdate(task);
    }
  }
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  await ready;
  if (tabId === panelTabId) {
    // D5: the panel tab is gone; retract its exact-tab DNR allowance.
    panelTabId = null;
    try { await chrome.storage.session.remove("tbPanelTabId"); } catch { /* ignore */ }
    await installThreebotDnrRule();
    broadcastState();
  }
  attachedTabs.delete(tabId);
  snapshotsByTab.delete(tabId);
  recentTabs.delete(tabId);
  const task = taskByTab(tabId);
  if (!task) return;
  if (task.kind === "shared") {
    await endTaskLocal(task.taskId, "tab_closed", true);
    logEvent("task", `Pestaña compartida cerrada: tarea de ${task.botSlug} terminada.`);
    return;
  }
  task.tabs = task.tabs.filter((tb) => tb.tabId !== tabId);
  task.epoch += 1;
  if (task.tabs.length === 0) {
    await endTaskLocal(task.taskId, "tab_closed", true);
  } else {
    await saveTasks();
    sendTaskUpdate(task);
  }
});

chrome.tabGroups.onRemoved.addListener(async (group) => {
  await ready;
  for (const task of activeTasks().filter((t) => t.kind === "own" && t.groupId === group.id)) {
    await endTaskLocal(task.taskId, "group_closed", true);
    logEvent("task", `Grupo de ${task.botSlug} cerrado por el usuario.`);
  }
});

chrome.commands.onCommand.addListener(async (command) => {
  await ready;
  if (command === "stop-all") await stopAllLocal("stop_all");
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  await ready;
  if (alarm.name === WATCHDOG_ALARM && shouldKeepWsConnected()) ensureWsConnection();
});

chrome.idle.onStateChanged.addListener(async (newState) => {
  await ready;
  if (newState === "active" && shouldKeepWsConnected()) ensureWsConnection();
});

chrome.notifications.onButtonClicked.addListener(async (notificationId, buttonIndex) => {
  await ready;
  if (notificationId.startsWith("tb-confirm-")) {
    resolveConfirmation(notificationId.slice("tb-confirm-".length), buttonIndex === 0 ? "allowed" : "denied");
  } else if (notificationId.startsWith("tb-task-") && buttonIndex === 0) {
    const taskId = notificationId.slice("tb-task-".length);
    await endTaskLocal(taskId, "stop", true);
    logEvent("stop", `Tarea detenida desde la notificación.`);
  }
});

chrome.notifications.onClosed.addListener(async (notificationId, byUser) => {
  await ready;
  if (byUser && notificationId.startsWith("tb-confirm-")) {
    resolveConfirmation(notificationId.slice("tb-confirm-".length), "denied");
  }
});

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "panel") return;
  panelPorts.add(port);
  void ready.then(() => {
    ensureWsConnection();
    try { port.postMessage({ type: "state", state: getPublicState() }); } catch { /* ignore */ }
  });
  port.onMessage.addListener((msg) => {
    void ready.then(async () => {
      try {
        const res = await handlePanelMessage(msg);
        try { port.postMessage({ type: "panel.res", ...(res || {}) }); } catch { /* ignore */ }
      } catch (err) {
        try { port.postMessage({ type: "panel.res", ok: false, error: String(err?.message || err) }); } catch { /* ignore */ }
      }
    });
  });
  port.onDisconnect.addListener(() => {
    panelPorts.delete(port);
    if (!shouldKeepWsConnected()) disconnectWsPolicy();
  });
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  ready
    .then(() => handlePanelMessage(msg))
    .then(sendResponse)
    .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }));
  return true;
});

// Embed v3 credential delivery from the Threebot approval tab (externally_connectable).
chrome.runtime.onMessageExternal.addListener((msg, sender, sendResponse) => {
  void (async () => {
    await ready;
    const expectedOrigin = originOfUrl(config.threebotUrl);
    const senderOrigin = sender.origin || originOfUrl(sender.url || "");
    if (!expectedOrigin || senderOrigin !== expectedOrigin) {
      sendResponse({ ok: false, error: "bad_sender" });
      return;
    }
    if (!msg || msg.type !== "threebot:device-credential" || msg.v !== 1) {
      sendResponse({ ok: false, error: "bad_message" });
      return;
    }
    const stored = await chrome.storage.session.get("tbPendingPairNonce").catch(() => ({}));
    const expectedNonce = pendingPairNonce || stored.tbPendingPairNonce || null;
    if (!expectedNonce || msg.nonce !== expectedNonce) {
      sendResponse({ ok: false, error: "bad_nonce" });
      return;
    }
    const credential = typeof msg.credential === "string" ? msg.credential : "";
    const match = /^tbd1\.([0-9a-f]{16})\.[A-Za-z0-9_-]{43}$/.exec(credential);
    if (!match || match[1] !== msg.deviceId) {
      sendResponse({ ok: false, error: "bad_credential" });
      return;
    }
    config.threebotCredential = credential;
    config.threebotDeviceId = msg.deviceId;
    pendingPairNonce = null;
    try { await chrome.storage.session.remove("tbPendingPairNonce"); } catch { /* ignore */ }
    await saveConfig();
    const dnr = await installThreebotDnrRule();
    broadcastState();
    logEvent("embed", dnr.ready ? "Credencial de Threebot instalada (regla DNR lista)." : `Credencial guardada, pero la regla DNR no se instaló (${dnr.reason}).`);
    sendResponse({ ok: true, dnrReady: dnr.ready });
  })();
  return true;
});

function ensureWatchdogAlarm() {
  try {
    const created = chrome.alarms.create(WATCHDOG_ALARM, { periodInMinutes: 0.5 });
    if (created && typeof created.catch === "function") created.catch(() => {});
  } catch { /* alarms unavailable */ }
}

chrome.runtime.onInstalled.addListener(async () => {
  await ready;
  try { chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true }); } catch { /* ignore */ }
  ensureWatchdogAlarm();
  await installThreebotDnrRule();
});

chrome.runtime.onStartup.addListener(async () => {
  await ready;
  ensureWatchdogAlarm();
  await restorePanelTab();
  await installThreebotDnrRule();
  if (shouldKeepWsConnected()) ensureWsConnection(true);
});

try { chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true }); } catch { /* ignore */ }
ensureWatchdogAlarm();
void ready.then(async () => {
  // Session DNR rules do not survive SW restarts either: reinstall on every wake.
  await restorePanelTab();
  await installThreebotDnrRule();
  if (shouldKeepWsConnected()) ensureWsConnection(true);
});
