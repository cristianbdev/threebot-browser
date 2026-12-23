// Service Worker — local authority for bot enablement, tasks and chrome.debugger control.
// Tasks live in chrome.storage.session (fail closed on browser restart); enablement in
// chrome.storage.local. Option B1: the hands are playwright-core in the bridge; this SW
// hosts a task-scoped CDP relay over the bridge WSS, enforcing cdp-policy.js on every
// command and attaching chrome.debugger only to tabs owned by that task.
import { createCdpEngine } from "./cdp-engine.js";
import {
  VIRTUAL_BROWSER_CONTEXT_ID,
  classifyCdpCommand,
  isNoReattachReason,
  parseDebuggerError,
  tabIdFromVirtualSession,
  virtualSessionForTab,
} from "./cdp-policy.js";
import {
  PROTOCOL_VERSION,
  checkUrl,
  colorForBotSlug,
  groupTitleForBot,
  hostOf,
  isSensitiveDomain,
  needsConfirmation,
  originOf,
  sanitizeUntrustedTitle,
  stripUrlForSummary,
} from "./policy.js";
import { isBotSlug, normalizeBotSlugInput } from "./bot-slug.js";
import { normalizeThreebotUrl } from "./setup-code.js";
import { DEFAULT_LOCALE, SUPPORTED_LOCALES, matchLocale, resolveLocale, t } from "./i18n.js";

const DEFAULT_BRIDGE_WSS = "ws://127.0.0.1:3791/ws";
const DEFAULT_THREEBOT_URL = "http://127.0.0.1:3780/";
const OVERLAY_WORLD_NAME = "threebot_overlay";
const OVERLAY_BINDING_NAME = "__tbOverlayAct";
const CLIENT_KEEPALIVE_MS = 20_000;
const WATCHDOG_ALARM = "threebot-browser-watchdog";
const TASK_IDLE_DETACH_MS = 120_000;
const CONFIRM_TIMEOUT_MS = 120_000;
const WAIT_MAX_MS = 15_000;
const ICON_URL = "icons/icon128.png";
const INITIAL_LOAD_TIMEOUT_MS = 10_000;
const CDP_KEEPALIVE_MS = 20_000;
const SETTLE_MS = 2400;
const ACTIVITY_MAX_MS = 60_000;
const LEGACY_ACTING_MS = 3_000;
const APPROVAL_TTL_MS = 600_000;
const APPROVAL_VERIFICATION_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const APPROVAL_STATUSES = new Set(["pending", "approved", "expired", "cancelled", "superseded"]);
const ACTIVITY_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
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
  deviceName: "Threebot Browser",
  // v0.7.0: all bots allowed by default (MCP is the control point); users can block specific slugs.
  allowAllBots: true,
  enabledBots: [],
  blockedBots: [],
  blockedDomains: [],
  sensitiveDomains: [],
  // Persisted per-action grants for evaluate/upload (never bypass sensitive domains).
  savedGrants: [],
  theme: "auto",
  // i18n preference: "auto" (Embed context.locale or browser language) or a supported locale.
  locale: "auto",
  // Embed v3 device credential (Threebot approval). Held only here + storage.local;
  // never exposed to the panel or page JS — DNR injects it from the SW.
  threebotCredential: null,
  threebotDeviceId: null,
  // ARGUS-44: origin that issued threebotCredential. The credential is never injected
  // into a different threebotUrl origin.
  threebotCredentialOrigin: null,
  // D5 opt-in: only when the user explicitly enables it in panel settings.
  compatAllTabs: false,
  // v0.9.0 (ADA-16): "unknown" | "present" | "absent", persisted after probing Threebot.
  embedMode: "unknown",
};

/** taskId -> Set<"evaluate"|"upload"> (in-memory task-scoped grants; die with the task). */
const taskSessionGrants = new Map();
/** botSlug -> { name, color, avatarUrl, avatarDataUrl } cached from Threebot embed context. */
const botMetaCache = new Map();
/** tabId -> isolated world executionContextId for threebot_overlay. */
const overlayContexts = new Map();
let overlaySourceCache = null;
let hostPermMissing = false;
let lastDnrReady = false;
// Resolved locale synced from the panel (Embed context.locale or navigator.language).
let syncedLocale = null;

function activeLocale() {
  return resolveLocale({
    preference: config.locale,
    embedLocale: syncedLocale,
    browserLocale: typeof navigator !== "undefined" ? navigator.language : DEFAULT_LOCALE,
  });
}

// Translates the bridge's default English confirmation action labels into the active
// locale; unknown/custom labels from callers are preserved verbatim.
function localizeConfirmationActionLabel(raw, locale = activeLocale()) {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text || text === "perform an action") return t(locale, "sw.confirm.defaultAction");
  let match = /^accept the dialog "(.*)"$/s.exec(text);
  if (match) return t(locale, "sw.confirm.action.acceptDialog", { name: match[1] });
  match = /^navigate to (.+)$/s.exec(text);
  if (match) return t(locale, "sw.confirm.action.navigate", { target: match[1] });
  match = /^type into "(.*)"$/s.exec(text);
  if (match) return t(locale, "sw.confirm.action.type", { name: match[1] });
  match = /^select in "(.*)"$/s.exec(text);
  if (match) return t(locale, "sw.confirm.action.select", { name: match[1] });
  match = /^hover over "(.*)"$/s.exec(text);
  if (match) return t(locale, "sw.confirm.action.hover", { name: match[1] });
  match = /^click on "(.*)"$/s.exec(text);
  if (match) return t(locale, "sw.confirm.action.click", { name: match[1] });
  match = /^press (.*?) in "(.*)"$/s.exec(text);
  if (match) return t(locale, "sw.confirm.action.press", { key: match[1], name: match[2] });
  match = /^run script \((main world|isolated world), ([^)]+) B, sha256:([0-9a-f]+)\)$/s.exec(text);
  if (match) {
    const world = t(locale, match[1] === "main world" ? "sw.confirm.action.worldMain" : "sw.confirm.action.worldIsolated");
    return t(locale, "sw.confirm.action.runScript", { world, bytes: match[2], hash: match[3] });
  }
  match = /^upload the file: (.*)$/s.exec(text);
  if (match) return t(locale, "sw.confirm.action.uploadOne", { files: match[1] });
  match = /^upload (\d+) files: (.*)$/s.exec(text);
  if (match) return t(locale, "sw.confirm.action.uploadMany", { count: match[1], files: match[2] });
  return text;
}

/** taskId -> task record (persisted in storage.session) */
let tasks = {};
let attachedTabs = new Map(); // tabId -> { timer, taskId, autoAttach }
/** taskId -> task-scoped CDP relay bookkeeping (active only while playwright-core is connected) */
let cdpSessions = new Map(); // taskId -> { taskId, tabSessions: Map<tabId,{announced}>, childSessions: Map<childSessionId,{tabId,parentSessionId}> }
let cdpKeepaliveTimer = null;
/** tabIds with an observed open JS dialog (ARGUS-03: dismissed before reconnect announce so connectOverCDP never hangs). */
const openDialogTabs = new Set();
/** taskIds currently confirming shutdown ("Deteniendo...") so the UI waits for real teardown. */
const stoppingTasks = new Set();
/** taskId -> active CDP screencast recording state (video-only, no audio). */
const activeRecordings = new Map();
const UTF8_ENCODER = new TextEncoder();
const MAX_CDP_WIRE_BYTES = 6 * 1024 * 1024; // 6 MiB UTF-8, safely under the bridge's 8 MiB WS maxPayload (ARGUS-04)

function utf8Bytes(str) {
  return UTF8_ENCODER.encode(str).byteLength;
}

/** ARGUS-07: strip cookies and raw cookie headers from Network.*ExtraInfo before crossing the WSS bridge. */
function sanitizeCdpEventParams(method, params) {
  if (!params || typeof params !== "object") return {};
  if (method !== "Network.requestWillBeSentExtraInfo" && method !== "Network.responseReceivedExtraInfo") {
    return params;
  }
  const clean = { ...params };
  if ("associatedCookies" in clean) clean.associatedCookies = [];
  if ("blockedCookies" in clean) clean.blockedCookies = [];
  if ("headersText" in clean) delete clean.headersText;
  if (clean.headers && typeof clean.headers === "object") {
    const filtered = {};
    for (const [k, v] of Object.entries(clean.headers)) {
      const lower = k.toLowerCase();
      if (lower === "cookie" || lower === "set-cookie") continue;
      filtered[k] = v;
    }
    clean.headers = filtered;
  }
  return clean;
}
let confirms = new Map(); // id -> pending confirmation
let taskQueues = new Map(); // taskId -> Promise chain
let lastActAt = new Map(); // taskId -> timestamp

let ws = null;
let wsState = "idle_disconnected";
let wsError = null;
let lastHelloAt = 0;
let wsScopes = [];
let welcomeFeatures = [];
let threebotUrlChanged = false;
let pendingThreebotUrl = null;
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
// v0.9.0 (Ada §2.3): SW-owned approval attempt. Persisted in storage.session under
// tbThreebotApproval; the nonce never leaves the SW except inside approvalUrl.
let threebotApproval = null;
let approvalTimer = null;
let mcpSeenAt = {}; // bridge signal: bot slug -> last authenticated MCP call (epoch ms)
const recentEvents = [];
/** taskId -> { ops: Map<activityId,{tabId,label,kind,expiresAt}>, settleTimer, expiryTimer, legacyUntil, lastLabel } */
const taskActivities = new Map();
/** tabId -> Promise chain serializing overlay setState/showAction against the page. */
const overlayChains = new Map();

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
  if (!slug) return false;
  if (config.blockedBots.includes(slug)) return false;
  if (config.allowAllBots !== false) return true;
  return config.enabledBots.includes(slug);
}

function isLoopbackUrl(raw) {
  try {
    const u = new URL(raw);
    return u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "::1" || u.hostname === "[::1]";
  } catch {
    return false;
  }
}

function isAllowedBridgeUrl(raw) {
  try {
    const u = new URL(raw);
    if (u.protocol === "wss:") return Boolean(u.hostname);
    if (u.protocol === "ws:") return isLoopbackUrl(raw);
    return false;
  } catch {
    return false;
  }
}

function httpPermissionPatternFor(raw) {
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return `${u.origin}/*`;
  } catch {
    return null;
  }
}

async function hasHostPermissionForUrl(raw) {
  const pattern = httpPermissionPatternFor(raw);
  if (!pattern) return false;
  if (isLoopbackUrl(raw)) return true;
  if (!chrome.permissions?.contains) return true;
  try {
    return await chrome.permissions.contains({ origins: [pattern] });
  } catch {
    return false;
  }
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
  const [loc, sess, sessApproval] = await Promise.all([
    chrome.storage.local.get("tbConfig"),
    chrome.storage.session.get("tbTasks").catch(() => ({})),
    chrome.storage.session.get("tbThreebotApproval").catch(() => ({})),
  ]);
  if (loc.tbConfig) {
    const before = JSON.stringify({
      blockedBots: config.blockedBots, enabledBots: config.enabledBots,
      savedGrants: config.savedGrants, embedMode: config.embedMode, allowAllBots: config.allowAllBots,
    });
    config = { ...config, ...loc.tbConfig };
    if (!["unknown", "present", "absent"].includes(config.embedMode)) config.embedMode = "unknown";
    if (typeof config.allowAllBots !== "boolean") config.allowAllBots = true;
    if (config.locale !== "auto" && !SUPPORTED_LOCALES.includes(config.locale)) config.locale = "auto";
    // v0.9.0 migration (Ada §3.3, mirrors ARGUS-43/44): blocked lists normalize (fail closed),
    // enabled lists keep only canonical slugs, and blockedBots wins if a slug collides.
    const rawBlocked = Array.isArray(config.blockedBots) ? config.blockedBots : [];
    const blockedBots = [];
    for (const raw of rawBlocked) {
      const slug = normalizeBotSlugInput(raw);
      if (slug && !blockedBots.includes(slug)) blockedBots.push(slug);
    }
    const rawEnabled = Array.isArray(config.enabledBots) ? config.enabledBots : [];
    const enabledBots = [];
    for (const raw of rawEnabled) {
      if (isBotSlug(raw) && !blockedBots.includes(raw) && !enabledBots.includes(raw)) enabledBots.push(raw);
    }
    const rawGrants = Array.isArray(config.savedGrants) ? config.savedGrants : [];
    // ARGUS-43: drop legacy upload+all grants on load. Non-canonical botSlug grants are dropped (fail closed).
    const savedGrants = rawGrants.filter((g) =>
      g && typeof g === "object" && typeof g.botSlug === "string" && isBotSlug(g.botSlug)
      && !(g.action === "upload" && g.scope === "all"));
    config.blockedBots = blockedBots;
    config.enabledBots = enabledBots;
    config.savedGrants = savedGrants;
    if (JSON.stringify({
      blockedBots, enabledBots, savedGrants, embedMode: config.embedMode, allowAllBots: config.allowAllBots,
    }) !== before) {
      await saveConfig();
    }
    // ARGUS-44 migration from v0.7: pin a legacy credential to the configured origin once.
    if (config.threebotCredential && !config.threebotCredentialOrigin) {
      config.threebotCredentialOrigin = originOfUrl(config.threebotUrl);
      await saveConfig();
    }
  }
  if (sess && sess.tbTasks) {
    tasks = sess.tbTasks;
    // ARGUS-23: a task persisted mid-stopping before SW restart must never resurrect.
    for (const t of Object.values(tasks)) {
      if (t && t.stopping && t.state !== "ended") {
        t.state = "ended";
        t.endReason = t.endReason || "stop";
        delete t.stopping;
      }
    }
  }
  const storedApproval = sessApproval?.tbThreebotApproval;
  if (storedApproval && typeof storedApproval === "object"
    && typeof storedApproval.attemptId === "string" && typeof storedApproval.status === "string") {
    threebotApproval = {
      attemptId: storedApproval.attemptId,
      nonce: typeof storedApproval.nonce === "string" ? storedApproval.nonce : null,
      verificationCode: typeof storedApproval.verificationCode === "string" ? storedApproval.verificationCode : "",
      origin: typeof storedApproval.origin === "string" ? storedApproval.origin : (originOfUrl(config.threebotUrl) || ""),
      status: APPROVAL_STATUSES.has(storedApproval.status) ? storedApproval.status : "cancelled",
      reason: typeof storedApproval.reason === "string" ? storedApproval.reason : null,
      startedAt: typeof storedApproval.startedAt === "number" ? storedApproval.startedAt : Date.now(),
      endedAt: typeof storedApproval.endedAt === "number" ? storedApproval.endedAt : null,
    };
    if (threebotApproval.status === "pending") scheduleApprovalExpiry();
  }
  // Legacy v0.8 key is replaced by tbThreebotApproval.
  try { await chrome.storage.session.remove("tbPendingPairNonce"); } catch { /* ignore */ }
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
  if (activeRecordings.size > 0) { text = "REC"; color = "#dc2626"; }
  else if (live.some((t) => t.state === "human_control")) { text = "HUM"; color = "#d97706"; }
  else if (live.some((t) => t.state === "active")) { text = String(Math.min(9, live.length)); color = "#b45309"; }
  else if (live.length > 0) { text = String(Math.min(9, live.length)); color = "#2563eb"; }
  if (wsState === "revoked" || wsState === "incompatible") { text = "!"; color = "#dc2626"; }
  try {
    await chrome.action.setBadgeText({ text });
    if (text) await chrome.action.setBadgeBackgroundColor({ color });
    const locale = activeLocale();
    await chrome.action.setTitle({
      title: activeRecordings.size > 0
        ? t(locale, "sw.badge.recordingTitle")
        : live.length ? t(locale, "sw.badge.tasksTitle", { count: live.length }) : t(locale, "sw.badge.noTasksTitle"),
    });
  } catch { /* ignore */ }
}

// ---------------------------------------------------------------- v0.9.0 approvals & activity

function randomApprovalCode() {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => APPROVAL_VERIFICATION_ALPHABET[b % APPROVAL_VERIFICATION_ALPHABET.length]).join("");
}

function publicThreebotApproval() {
  if (!threebotApproval) return null;
  const { attemptId, status, reason, verificationCode, startedAt, endedAt } = threebotApproval;
  return { attemptId, status, reason, verificationCode, startedAt, endedAt };
}

function clearApprovalTimer() {
  if (approvalTimer) {
    clearTimeout(approvalTimer);
    approvalTimer = null;
  }
}

async function persistApproval() {
  try {
    if (threebotApproval) await chrome.storage.session.set({ tbThreebotApproval: threebotApproval });
    else await chrome.storage.session.remove("tbThreebotApproval");
  } catch { /* memory copy still applies */ }
}

function scheduleApprovalExpiry() {
  clearApprovalTimer();
  if (!threebotApproval || threebotApproval.status !== "pending") return;
  const remaining = Math.max(0, threebotApproval.startedAt + APPROVAL_TTL_MS - Date.now());
  approvalTimer = setTimeout(async () => {
    approvalTimer = null;
    if (expireApprovalIfNeeded()) {
      await persistApproval();
      broadcastState();
    }
  }, remaining);
}

/** Mark a pending attempt expired once its 10-minute TTL elapsed; clears the nonce. */
function expireApprovalIfNeeded() {
  if (!threebotApproval || threebotApproval.status !== "pending") return false;
  if (Date.now() - threebotApproval.startedAt < APPROVAL_TTL_MS) return false;
  threebotApproval.status = "expired";
  threebotApproval.reason = "ttl";
  threebotApproval.endedAt = Date.now();
  threebotApproval.nonce = null;
  clearApprovalTimer();
  return true;
}

function cleanTaskActivities(taskId) {
  const a = taskActivities.get(taskId);
  if (!a) return;
  if (a.settleTimer) clearTimeout(a.settleTimer);
  if (a.expiryTimer) clearTimeout(a.expiryTimer);
  taskActivities.delete(taskId);
}

function cleanAllActivities() {
  for (const taskId of [...taskActivities.keys()]) cleanTaskActivities(taskId);
}

function scheduleActivityExpiryCheck(a) {
  if (a.expiryTimer) {
    clearTimeout(a.expiryTimer);
    a.expiryTimer = null;
  }
  let min = Infinity;
  for (const op of a.ops.values()) if (op.expiresAt < min) min = op.expiresAt;
  if (min === Infinity) return;
  const delay = Math.max(0, min - Date.now());
  a.expiryTimer = setTimeout(() => {
    a.expiryTimer = null;
    purgeExpiredActivities();
  }, delay);
}

function isTaskActing(taskId) {
  const a = taskActivities.get(taskId);
  if (!a) return false;
  return a.ops.size > 0 || Date.now() < a.legacyUntil || a.settleTimer !== null;
}

function scheduleIdleSettle(taskId, a, delay) {
  if (a.settleTimer) clearTimeout(a.settleTimer);
  a.settleTimer = setTimeout(async () => {
    const cur = taskActivities.get(taskId);
    if (!cur || cur !== a) return;
    a.settleTimer = null;
    const now = Date.now();
    if (a.ops.size > 0) return;
    if (now < a.legacyUntil) {
      scheduleIdleSettle(taskId, a, a.legacyUntil - now);
      return;
    }
    const t = tasks[taskId];
    if (!t || t.state === "ended") {
      cleanTaskActivities(taskId);
      return;
    }
    if (t.state === "human_control" || t.state === "paused_offline") return;
    await pushOverlayStateForTask(t);
    broadcastState();
  }, Math.max(0, delay));
}

/** Purge activities whose overlay.done was lost (called on each event and watchdog tick). */
function purgeExpiredActivities() {
  const now = Date.now();
  for (const [taskId, a] of [...taskActivities]) {
    const task = tasks[taskId];
    if (!task || task.state === "ended") {
      cleanTaskActivities(taskId);
      continue;
    }
    let removed = false;
    for (const [id, op] of [...a.ops]) {
      if (op.expiresAt <= now) {
        a.ops.delete(id);
        removed = true;
      }
    }
    if (!removed) continue;
    scheduleActivityExpiryCheck(a);
    if (a.ops.size === 0) {
      if (now < a.legacyUntil) {
        scheduleIdleSettle(taskId, a, a.legacyUntil - now);
        continue;
      }
      if (task.state !== "human_control" && task.state !== "paused_offline") {
        if (a.settleTimer) {
          clearTimeout(a.settleTimer);
          a.settleTimer = null;
        }
        void pushOverlayStateForTask(task);
        broadcastState();
      }
    }
  }
}

function enqueueOverlay(tabId, fn) {
  const prev = overlayChains.get(tabId) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  overlayChains.set(tabId, next);
  next.finally(() => {
    if (overlayChains.get(tabId) === next) overlayChains.delete(tabId);
  }).catch(() => {});
  return next;
}

const OVERLAY_ACTION_LABEL_KEYS = {
  snapshot: "sw.overlay.action.snapshot",
  type: "sw.overlay.action.type",
  select: "sw.overlay.action.select",
  hover: "sw.overlay.action.hover",
  click: "sw.overlay.action.click",
  evaluate: "sw.overlay.action.evaluate",
  upload: "sw.overlay.action.upload",
  navigate: "sw.overlay.action.navigate",
  scroll: "sw.overlay.action.scroll",
  press: "sw.overlay.action.press",
  dialog: "sw.overlay.action.dialog",
  act: "sw.overlay.action.act",
};

function localizedOverlayActionLabel(kind, rawLabel) {
  const key = typeof kind === "string" ? OVERLAY_ACTION_LABEL_KEYS[kind] : "";
  const label = key ? t(activeLocale(), key) : (typeof rawLabel === "string" ? rawLabel.slice(0, 64) : "");
  return label.slice(0, 64);
}

function overlayLabels() {
  const locale = activeLocale();
  return {
    regionAria: t(locale, "overlay.regionAria"),
    done: t(locale, "overlay.done"),
    resuming: t(locale, "overlay.resuming"),
    youControl: t(locale, "overlay.youControl"),
    botPaused: t(locale, "overlay.botPaused"),
    connectionLost: t(locale, "overlay.connectionLost"),
    checkPanel: t(locale, "overlay.checkPanel"),
    sharedWith: t(locale, "overlay.sharedWith"),
    standby: t(locale, "overlay.standby"),
    working: t(locale, "overlay.working"),
    closeAria: t(locale, "overlay.closeAria"),
    closeAriaOwn: t(locale, "overlay.closeAriaOwn"),
    doneAria: t(locale, "overlay.doneAria"),
    liveActing: t(locale, "overlay.liveActing"),
    liveHuman: t(locale, "overlay.liveHuman"),
    liveDisconnected: t(locale, "overlay.liveDisconnected"),
    liveStandby: t(locale, "overlay.liveStandby"),
    recordingSuffix: t(locale, "overlay.recordingSuffix"),
  };
}

async function handleOverlayActionMessage(msg) {
  const t = tasks[msg.taskId];
  if (!t || t.state === "ended" || t.state === "human_control" || t.state === "paused_offline") return;
  if (!Array.isArray(t.tabs) || !t.tabs.some((tb) => tb.tabId === msg.tabId)) return;
  purgeExpiredActivities();
  const now = Date.now();
  let a = taskActivities.get(t.taskId);
  if (!a) {
    a = { ops: new Map(), settleTimer: null, expiryTimer: null, legacyUntil: 0, lastLabel: "" };
    taskActivities.set(t.taskId, a);
  }
  const wasActing = isTaskActing(t.taskId);
  const rawLabel = typeof msg.label === "string" ? msg.label.slice(0, 64) : "";
  const kind = typeof msg.kind === "string" ? msg.kind.slice(0, 24) : "";
  const label = localizedOverlayActionLabel(kind, rawLabel);
  const activityId = typeof msg.activityId === "string" && ACTIVITY_ID_RE.test(msg.activityId) ? msg.activityId : "";
  if (activityId) {
    if (a.settleTimer) {
      clearTimeout(a.settleTimer);
      a.settleTimer = null;
    }
    a.ops.set(activityId, { tabId: msg.tabId, label, kind, expiresAt: now + ACTIVITY_MAX_MS });
    scheduleActivityExpiryCheck(a);
  } else {
    // Legacy bridge without activityId: acting window of 3 s, then back to standby.
    a.legacyUntil = now + LEGACY_ACTING_MS;
    scheduleIdleSettle(t.taskId, a, LEGACY_ACTING_MS);
  }
  if (label) a.lastLabel = label;
  const actingNow = isTaskActing(t.taskId);
  if (!wasActing && actingNow) {
    void pushOverlayStateForTask(t, label);
    broadcastState();
  }
  await pushOverlayAction(t, msg.tabId, msg);
}

async function handleOverlayDoneMessage(msg) {
  const t = tasks[msg.taskId];
  if (!t || t.state === "ended") return;
  if (t.state === "human_control" || t.state === "paused_offline") return;
  const a = taskActivities.get(msg.taskId);
  if (!a) return;
  purgeExpiredActivities();
  const removed = a.ops.delete(msg.activityId);
  if (!removed) return; // late/unknown done must never start acting nor pull out of control
  scheduleActivityExpiryCheck(a);
  if (a.ops.size === 0) {
    const now = Date.now();
    const delay = now < a.legacyUntil ? a.legacyUntil - now : SETTLE_MS;
    scheduleIdleSettle(msg.taskId, a, delay);
  }
}

// ---------------------------------------------------------------- panel state

function getPublicState() {
  if (expireApprovalIfNeeded()) void persistApproval();
  const paired = Boolean(config.deviceId && config.token);
  const threebotPaired = Boolean(config.threebotCredential);
  const embedMode = ["unknown", "present", "absent"].includes(config.embedMode) ? config.embedMode : "unknown";
  return {
    paired,
    deviceId: config.deviceId,
    deviceName: config.deviceName,
    bridgeWssUrl: config.bridgeWssUrl,
    threebotUrl: config.threebotUrl,
    embedMode,
    dnrReady: Boolean(lastDnrReady),
    locale: config.locale === "auto" || SUPPORTED_LOCALES.includes(config.locale) ? config.locale : "auto",
    setupComplete: paired && (threebotPaired || embedMode === "absent"),
    threebotApproval: publicThreebotApproval(),
    allowAllBots: config.allowAllBots !== false,
    enabledBots: [...config.enabledBots],
    blockedBots: [...config.blockedBots],
    blockedDomains: [...config.blockedDomains],
    sensitiveDomains: [...config.sensitiveDomains],
    savedGrants: config.savedGrants.map((g) => ({ ...g })),
    hostPermissionMissing: hostPermMissing,
    theme: config.theme,
    scopes: [...wsScopes],
    welcomeFeatures: [...welcomeFeatures],
    threebotUrlChanged,
    threebotUrlSuggestion: pendingThreebotUrl || null,
    threebotPaired,
    threebotDeviceId: config.threebotDeviceId || null,
    compatAllTabs: Boolean(config.compatAllTabs),
    panelTabId,
    panelSurface,
    mcpSeenAt: { ...mcpSeenAt },
    wsState,
    wsError,
    tasks: activeTasks().map((t) => {
      const rec = activeRecordings.get(t.taskId);
      return {
        ...t,
        acting: isTaskActing(t.taskId),
        stopping: stoppingTasks.has(t.taskId),
        recording: rec ? {
          recordingId: rec.recordingId,
          tabId: rec.tabId,
          startedAt: rec.startedAt,
          maxDurationMs: rec.maxDurationMs,
          stopping: Boolean(rec.stopping),
        } : null,
      };
    }),
    attachedTabIds: [...attachedTabs.keys()],
    pendingConfirmations: [...confirms.values()].map((c) => ({
      id: c.id, botSlug: c.botSlug, actionLabel: c.actionLabel, host: c.host, expiresAt: c.expiresAt,
      ...(c.detail ? { detail: c.detail } : {}),
      ...(c.grantAction ? { grantAction: c.grantAction } : {}),
      ...(c.origin ? { origin: c.origin } : {}),
      sensitive: Boolean(c.sensitive),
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

async function startRecordingForTask(task, tabId, { fps = 4, maxDurationSec = 60, recordingId = "" } = {}) {
  if (activeRecordings.has(task.taskId)) {
    throw new CmdError("recording_active", "Ya hay una grabación activa en esta tarea.");
  }
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) throw new CmdError("tab_not_in_task", "La pestaña ya no existe.");
  if (task.kind === "shared") await assertSharedLocked(task, tabId);
  if (isSensitiveDomain(tab.url || "", config.sensitiveDomains)) {
    throw new CmdError("sensitive_domain", "Grabación denegada en un dominio sensible.");
  }
  await ensureAttached(task, tabId);
  const clampedFps = Math.max(1, Math.min(8, Math.round(Number(fps) || 4)));
  const maxDurationMs = Math.max(5, Math.min(180, Math.round(Number(maxDurationSec) || 60))) * 1000;
  const rec = {
    recordingId: String(recordingId || `rec_${Date.now().toString(36)}`),
    taskId: task.taskId,
    tabId,
    fps: clampedFps,
    startedAt: Date.now(),
    maxDurationMs,
    lastFrameAt: 0,
    stopping: false,
  };
  activeRecordings.set(task.taskId, rec);
  try {
    await cdp.send({ tabId }, "Page.startScreencast", {
      format: "jpeg",
      quality: 70,
      maxWidth: 1280,
      maxHeight: 800,
      everyNthFrame: 1,
    });
  } catch (err) {
    activeRecordings.delete(task.taskId);
    throw err;
  }
  noteActivity(tabId);
  void pushOverlayStateForTask(task);
  await updateBadge();
  broadcastState();
  logEvent("record", `Grabación sin audio iniciada en la pestaña de ${task.botSlug}.`);
  return { ok: true, recordingId: rec.recordingId, tabId, fps: clampedFps, audio: false };
}

async function stopRecordingForTask(taskId, reason = "user_stop", { notifyBridge = true } = {}) {
  const rec = activeRecordings.get(taskId);
  if (!rec) return false;
  rec.stopping = true;
  broadcastState();
  try {
    if (attachedTabs.has(rec.tabId)) {
      await cdp.send({ tabId: rec.tabId }, "Page.stopScreencast", {}).catch(() => {});
    }
  } finally {
    activeRecordings.delete(taskId);
  }
  if (notifyBridge) {
    wsSend({ type: "record.stopped", taskId, recordingId: rec.recordingId, reason });
  }
  if (tasks[taskId]) void pushOverlayStateForTask(tasks[taskId]);
  await updateBadge();
  broadcastState();
  logEvent("record", `Grabación detenida (${reason}).`);
  return true;
}

async function endTaskLocal(taskId, reason = "stop", notifyBridge = true) {
  const task = tasks[taskId];
  if (!task || task.state === "ended") return null;
  if (stoppingTasks.has(taskId)) return task;
  // Explicit stopping phase: keep the task visible in "Deteniendo..." until debugger detach
  // and (for user-initiated Stop) bridge acknowledgment confirm shutdown.
  stoppingTasks.add(taskId);
  task.stopping = true;
  cleanTaskActivities(taskId);
  // ARGUS-03: a pending confirmation for a dying task is denied, never executed later.
  cancelConfirmationsForTask(taskId, "denied");
  task.epoch += 1;
  await saveTasks();
  broadcastState();
  const waitBridgeAck = notifyBridge && (reason === "stop" || reason === "stop_all") && ws && ws.readyState === WebSocket.OPEN;
  try {
    taskSessionGrants.delete(taskId);
    await stopRecordingForTask(taskId, reason, { notifyBridge });
    await closeTaskCdpSession(taskId, reason, { notifyBridge });
    if (waitBridgeAck) {
      await wsRequestBridge("task.update", {
        task: {
          taskId: task.taskId, botSlug: task.botSlug, kind: task.kind, state: "ended",
          epoch: task.epoch, groupId: task.groupId, lockedOrigin: task.lockedOrigin,
          endReason: reason, reason, tabs: task.tabs,
        },
      }, 1500);
    }
    task.state = "ended";
    task.endReason = reason;
    delete task.stopping;
    await updateGroupTitle(task);
    await saveTasks();
    if (notifyBridge && !waitBridgeAck) sendTaskUpdate(task);
    return task;
  } finally {
    stoppingTasks.delete(taskId);
    await updateBadge();
    broadcastState();
  }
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
    cleanTaskActivities(taskId);
    cancelConfirmationsForTask(taskId, "denied");
    await stopRecordingForTask(taskId, "human_control", { notifyBridge: true });
    task.state = "human_control";
    task.stateBeforeOffline = undefined;
    // Close Playwright's CDP relay session immediately so zero bot commands can execute,
    // while keeping the tab attached solely for the interactive "✓ Listo" overlay pill.
    cdpSessions.delete(taskId);
    wsSend({ type: "cdp.detach", taskId, epoch: task.epoch, reason: "human_control" });
  } else {
    if (ws && ws.readyState === WebSocket.OPEN) {
      task.state = "standby";
      task.stateBeforeOffline = undefined;
    } else {
      task.state = "paused_offline";
      task.stateBeforeOffline = "standby";
    }
    task.lastCommandAt = Date.now();
  }
  await saveTasks();
  sendTaskUpdate(task);
  void pushOverlayStateForTask(task);
  await updateBadge();
  broadcastState();
  logEvent("control", target === "human_control" ? `Tomaste el control de la tarea de ${task.botSlug}` : `Control devuelto a ${task.botSlug}`);
  return { ok: true, epoch: task.epoch, state: task.state };
}

async function notifyTaskStarted(task) {
  const host = task.tabs[0]?.host || task.lockedOrigin || "";
  const locale = activeLocale();
  try {
    await chrome.notifications.create(`tb-task-${task.taskId}`, {
      type: "basic",
      iconUrl: ICON_URL,
      title: t(locale, "sw.notify.taskStartedTitle", { bot: task.botSlug }),
      message: host
        ? `${t(locale, task.kind === "shared" ? "sw.notify.taskStartedShared" : "sw.notify.taskStartedOwn")} · ${host}`
        : t(locale, "sw.notify.taskStartedNew"),
      buttons: [{ title: t(locale, "sw.notify.stopTaskButton") }],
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
  let result = null;
  try {
    result = await installThreebotDnrRuleCore();
    return result;
  } finally {
    lastDnrReady = Boolean(result?.ready);
  }
}

async function installThreebotDnrRuleCore() {
  try {
    if (!config.threebotCredential) {
      hostPermMissing = !(await hasHostPermissionForUrl(config.threebotUrl));
      await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: DNR_RULE_IDS });
      return { ready: false, reason: "no_credential" };
    }
    let url;
    try { url = new URL(config.threebotUrl); } catch { return { ready: false, reason: "bad_threebot_url" }; }
    const host = url.hostname;
    if (!host || (url.protocol !== "https:" && url.protocol !== "http:")) return { ready: false, reason: "bad_threebot_url" };
    // ARGUS-44: never inject the device credential into an origin other than the one that
    // issued it. Mismatch removes every DNR rule and asks for a fresh Threebot approval.
    if (!config.threebotCredentialOrigin || config.threebotCredentialOrigin !== url.origin) {
      await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: DNR_RULE_IDS });
      return { ready: false, reason: "credential_origin_mismatch" };
    }
    const permitted = await hasHostPermissionForUrl(config.threebotUrl);
    hostPermMissing = !permitted;
    if (!permitted) {
      await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: DNR_RULE_IDS });
      return { ready: false, reason: "host_permission_missing" };
    }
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
  const bot = typeof req.bot === "string" ? req.bot : "";
  if (!isBotSlug(bot)) return fail("invalid_arguments");
  if (!botEnabled(bot)) return fail("bot_not_enabled");
  const active = await getPanelActiveTab().catch(() => null);
  if (!active || active.tabId !== req.tabId) return fail("tab_changed");
  if (active.blocked) return fail("url_blocked");
  if (req.expectedOrigin && active.origin !== req.expectedOrigin) {
    return fail("origin_changed", active.origin ? { currentOrigin: active.origin } : {});
  }
  const existing = taskByTab(req.tabId);
  if (
    existing
    && existing.kind === "shared"
    && existing.state !== "ended"
    && !stoppingTasks.has(existing.taskId)
    && existing.botSlug === bot
    && (!req.expectedOrigin || existing.lockedOrigin === req.expectedOrigin)
    && existing.lockedOrigin === active.origin
  ) {
    // Same bot + same tab + same origin (e.g. fresh chat sharing the already-shared tab):
    // reuse the live shared task cleanly instead of failing with tab_busy.
    return { ok: true, id, taskId: existing.taskId, origin: existing.lockedOrigin || active.origin || "" };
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
  config.threebotCredentialOrigin = null;
  await saveConfig();
  const dnr = await installThreebotDnrRule();
  broadcastState();
  return { ok: true, dnrReady: dnr.ready };
}

/** ARGUS-44: drop the Threebot credential and its DNR rules before switching origins. */
async function clearThreebotCredentialForOriginChange() {
  config.threebotCredential = null;
  config.threebotDeviceId = null;
  config.threebotCredentialOrigin = null;
  // ARGUS-48 / INV-05: changing origin cancels any in-flight approval from the previous origin.
  if (threebotApproval && threebotApproval.status === "pending") {
    threebotApproval.status = "cancelled";
    threebotApproval.reason = "origin_changed";
    threebotApproval.endedAt = Date.now();
    threebotApproval.nonce = null;
    clearApprovalTimer();
    await persistApproval();
  }
  try { await chrome.storage.session.remove("tbPendingPairNonce"); } catch { /* ignore */ }
  try {
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: DNR_RULE_IDS });
  } catch { /* rules will also be removed by installThreebotDnrRule */ }
}

// ---------------------------------------------------------------- in-page overlay (isolated CDP world)

async function loadOverlaySource() {
  if (overlaySourceCache) return overlaySourceCache;
  try {
    const res = await fetch(chrome.runtime.getURL("src/overlay/page-overlay.js"));
    if (!res.ok) return null;
    overlaySourceCache = await res.text();
    return overlaySourceCache;
  } catch {
    return null;
  }
}

function overlayStatePayloadForTask(task, actionLabel) {
  const meta = botMetaCache.get(task.botSlug);
  let mode = "standby";
  if (task.state === "human_control") mode = "human_control";
  else if (task.state === "paused_offline") mode = "disconnected";
  else if (isTaskActing(task.taskId)) mode = "acting";
  const activity = taskActivities.get(task.taskId);
  const label = mode === "acting"
    ? (typeof actionLabel === "string" && actionLabel ? actionLabel : (activity?.lastLabel || ""))
    : "";
  return {
    mode,
    taskId: task.taskId,
    taskKind: task.kind,
    botName: meta?.name || task.botSlug,
    botColor: meta?.color || colorForBotSlug(task.botSlug),
    botAvatarDataUrl: meta?.avatarDataUrl || null,
    actionLabel: label.slice(0, 64),
    recording: activeRecordings.has(task.taskId),
    labels: overlayLabels(),
  };
}

async function ensureOverlayContext(tabId) {
  if (!attachedTabs.has(tabId)) return null;
  const source = await loadOverlaySource();
  if (!source) return null;
  try {
    const tree = await cdp.send({ tabId }, "Page.getFrameTree", {});
    const frameId = tree?.frameTree?.frame?.id;
    if (!frameId) return null;
    const world = await cdp.send({ tabId }, "Page.createIsolatedWorld", {
      frameId,
      worldName: OVERLAY_WORLD_NAME,
      grantUniveralAccess: false,
    });
    const contextId = world?.executionContextId;
    if (typeof contextId !== "number") return null;
    overlayContexts.set(tabId, contextId);
    await cdp.send({ tabId }, "Runtime.evaluate", {
      contextId,
      expression: source,
      silent: true,
      timeout: 1500,
    });
    return contextId;
  } catch {
    overlayContexts.delete(tabId);
    return null;
  }
}

async function evalInOverlayWorld(tabId, expr) {
  if (!attachedTabs.has(tabId)) return false;
  let contextId = overlayContexts.get(tabId);
  if (typeof contextId !== "number") {
    contextId = await ensureOverlayContext(tabId);
    if (typeof contextId !== "number") return false;
  }
  try {
    const r = await cdp.send({ tabId }, "Runtime.evaluate", {
      contextId,
      expression: expr,
      silent: true,
      timeout: 1000,
    });
    if (!r?.exceptionDetails) return true;
  } catch { /* retry once with fresh world */ }
  overlayContexts.delete(tabId);
  const fresh = await ensureOverlayContext(tabId);
  if (typeof fresh !== "number") return false;
  try {
    await cdp.send({ tabId }, "Runtime.evaluate", {
      contextId: fresh,
      expression: expr,
      silent: true,
      timeout: 1000,
    });
    return true;
  } catch {
    return false;
  }
}

async function pushOverlayStateForTab(task, tabId, actionLabel) {
  if (!attachedTabs.has(tabId) || !task || task.state === "ended") return;
  const payload = overlayStatePayloadForTask(task, actionLabel);
  await enqueueOverlay(tabId, () =>
    evalInOverlayWorld(tabId, `globalThis.__tbOverlay && globalThis.__tbOverlay.setState(${JSON.stringify(payload)});`));
}

async function pushOverlayStateForTask(task, actionLabel) {
  if (!task || task.state === "ended") return;
  await Promise.all((task.tabs || [])
    .filter((tb) => attachedTabs.has(tb.tabId))
    .map((tb) => pushOverlayStateForTab(task, tb.tabId, actionLabel)));
}

async function pushOverlayAction(task, tabId, payload) {
  if (!attachedTabs.has(tabId) || !task || task.state === "ended" || task.state === "human_control" || task.state === "paused_offline") return;
  const rawLabel = typeof payload.label === "string" ? payload.label.slice(0, 64) : "";
  const kind = typeof payload.kind === "string" ? payload.kind.slice(0, 24) : "";
  const label = localizedOverlayActionLabel(kind, rawLabel);
  const safe = {
    label,
    kind,
    ...(typeof payload.x === "number" && Number.isFinite(payload.x) ? { x: payload.x } : {}),
    ...(typeof payload.y === "number" && Number.isFinite(payload.y) ? { y: payload.y } : {}),
    ...(payload.rect && typeof payload.rect === "object" ? {
      rect: {
        x: Number(payload.rect.x) || 0,
        y: Number(payload.rect.y) || 0,
        width: Number(payload.rect.width) || 0,
        height: Number(payload.rect.height) || 0,
      },
    } : {}),
  };
  await enqueueOverlay(tabId, () =>
    evalInOverlayWorld(tabId, `globalThis.__tbOverlay && globalThis.__tbOverlay.showAction(${JSON.stringify(safe)});`));
}

async function destroyOverlayOnTab(tabId) {
  const contextId = overlayContexts.get(tabId);
  overlayContexts.delete(tabId);
  if (typeof contextId !== "number") return;
  await cdp.send({ tabId }, "Runtime.evaluate", {
    contextId,
    expression: "globalThis.__tbOverlay && globalThis.__tbOverlay.destroy();",
    silent: true,
    timeout: 500,
  }).catch(() => {});
}

async function syncBotMetaFromPanel(bot) {
  if (!bot || typeof bot.slug !== "string" || !isBotSlug(bot.slug)) return;
  const prev = botMetaCache.get(bot.slug) || {};
  const next = {
    name: typeof bot.name === "string" && bot.name ? bot.name.slice(0, 64) : (prev.name || bot.slug),
    color: typeof bot.color === "string" && bot.color ? bot.color.slice(0, 32) : (prev.color || colorForBotSlug(bot.slug)),
    avatarUrl: typeof bot.avatarUrl === "string" ? bot.avatarUrl : (prev.avatarUrl || null),
    avatarDataUrl: prev.avatarDataUrl || null,
  };
  botMetaCache.set(bot.slug, next);
  // Fetch avatar bytes from Threebot once (inside SW) and store as small data URL so
  // third-party websites never see the Threebot URL or break under strict img-src CSP.
  if (next.avatarUrl && next.avatarUrl !== prev.avatarUrl && config.threebotCredential) {
    try {
      const base = new URL(config.threebotUrl);
      const resolved = new URL(next.avatarUrl, base.origin);
      // ARGUS-44: never send the credential to an origin that did not issue it.
      if (resolved.origin === base.origin && config.threebotCredentialOrigin === base.origin) {
        const res = await fetch(resolved.href, {
          headers: { "x-threebot-device": config.threebotCredential },
        });
        if (res.ok) {
          const ct = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
          if (/^image\/(png|jpeg|webp|gif|svg\+xml)$/.test(ct)) {
            const buf = new Uint8Array(await res.arrayBuffer());
            if (buf.byteLength > 0 && buf.byteLength <= 32_000) {
              let bin = "";
              for (let i = 0; i < buf.byteLength; i++) bin += String.fromCharCode(buf[i]);
              next.avatarDataUrl = `data:${ct};base64,${btoa(bin)}`;
              botMetaCache.set(bot.slug, next);
            }
          }
        }
      }
    } catch { /* keep initial fallback */ }
  }
  for (const task of activeTasks().filter((t) => t.botSlug === bot.slug)) {
    void pushOverlayStateForTask(task);
  }
}

// ---------------------------------------------------------------- debugger attach / idle detach

async function safeDetach(tabId) {
  await destroyOverlayOnTab(tabId);
  const entry = attachedTabs.get(tabId);
  if (entry?.timer) clearTimeout(entry.timer);
  attachedTabs.delete(tabId);
  await cdp.detach(tabId);
}

/** MV3 service worker keepalive: one extension API call every 20 s while any CDP session is active. */
function updateCdpKeepalive() {
  const needed = attachedTabs.size > 0 || cdpSessions.size > 0;
  if (needed && !cdpKeepaliveTimer) {
    cdpKeepaliveTimer = setInterval(() => {
      try {
        Promise.resolve(chrome.runtime.getPlatformInfo?.()).catch(() => {});
      } catch { /* ignore */ }
    }, CDP_KEEPALIVE_MS);
    cdpKeepaliveTimer.unref?.();
  } else if (!needed && cdpKeepaliveTimer) {
    clearInterval(cdpKeepaliveTimer);
    cdpKeepaliveTimer = null;
  }
}

/** Close the task's CDP relay session: detach its tabs' debuggers and tell the bridge. */
async function closeTaskCdpSession(taskId, reason = "detached", { notifyBridge = true } = {}) {
  const sess = cdpSessions.get(taskId);
  cdpSessions.delete(taskId);
  const task = tasks[taskId];
  const tabIds = new Set();
  if (sess) for (const tabId of sess.tabSessions.keys()) tabIds.add(tabId);
  if (task) for (const tb of task.tabs || []) tabIds.add(tb.tabId);
  for (const tabId of tabIds) {
    if (attachedTabs.has(tabId)) await safeDetach(tabId);
  }
  if (notifyBridge && task) {
    wsSend({ type: "cdp.detach", taskId, epoch: task.epoch, reason });
  }
  updateCdpKeepalive();
  broadcastState();
}

async function ensureAttached(task, tabId) {
  const existing = attachedTabs.get(tabId);
  if (existing) {
    existing.taskId = task.taskId;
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
  attachedTabs.set(tabId, { timer: null, taskId: task.taskId, autoAttach: false });
  // ARGUS-03/14: on own tasks, if a tab already had an open JS dialog before (re)attach,
  // dismiss it BEFORE Page.enable (which blocks in Chromium) and log it in the panel.
  // On shared tasks never auto-dismiss a user's dialog.
  if (task.kind !== "shared" && openDialogTabs.has(tabId)) {
    await cdp.send({ tabId }, "Page.handleJavaScriptDialog", { accept: false }).catch(() => {});
    openDialogTabs.delete(tabId);
    logEvent("control", `Se cerró un diálogo JS pendiente en la pestaña de ${task.botSlug} al reconectar.`);
  }
  const cdpWithTimeout = (method, params, ms = 1500) => Promise.race([
    cdp.send({ tabId }, method, params),
    sleep(ms).then(() => { throw new Error(`init timeout: ${method}`); }),
  ]);
  try { await cdpWithTimeout("Page.enable", {}); } catch {
    if (task.kind !== "shared") {
      // Fallback: an unseen JS dialog opened while detached can block Page.enable on own tabs.
      await cdp.send({ tabId }, "Page.handleJavaScriptDialog", { accept: false }).catch(() => {});
      logEvent("control", `Se cerró un diálogo JS que bloqueaba la reconexión en la pestaña de ${task.botSlug}.`);
      try { await cdpWithTimeout("Page.enable", {}, 1000); } catch { /* best effort */ }
    }
  }
  try { await cdpWithTimeout("Page.setLifecycleEventsEnabled", { enabled: true }); } catch { /* best effort */ }
  try {
    // OOPIF/child frames auto-attach: waitForDebuggerOnStart stays false so owned tabs are
    // never paused; Playwright's per-session Target.setAutoAttach is acknowledged by policy.
    await cdpWithTimeout("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
    const entry = attachedTabs.get(tabId);
    if (entry) entry.autoAttach = true;
  } catch { /* OOPIF auto-attach unavailable: same-process frames still work */ }
  // Bootstrap in-page overlay in dedicated isolated world (page JS cannot spoof __tbOverlayAct).
  try {
    await cdpWithTimeout("Runtime.addBinding", { name: OVERLAY_BINDING_NAME, executionContextName: OVERLAY_WORLD_NAME }, 1000);
    const src = await loadOverlaySource();
    if (src) {
      await cdpWithTimeout("Page.addScriptToEvaluateOnNewDocument", { source: src, worldName: OVERLAY_WORLD_NAME }, 1000);
      await ensureOverlayContext(tabId);
      await pushOverlayStateForTab(task, tabId);
    }
  } catch { /* overlay is best-effort; Side Panel controls always remain authoritative */ }
  noteActivity(tabId);
  updateCdpKeepalive();
  broadcastState();
}

function noteActivity(tabId) {
  const entry = attachedTabs.get(tabId);
  if (!entry) return;
  if (entry.timer) clearTimeout(entry.timer);
  entry.timer = setTimeout(async () => {
    if (!attachedTabs.has(tabId)) return;
    const current = attachedTabs.get(tabId);
    const task = taskByTab(tabId) || (current?.taskId ? tasks[current.taskId] : null);
    if (task && task.state !== "ended") {
      // ARGUS-19: stop any active recording cleanly before idle detach.
      await stopRecordingForTask(task.taskId, "idle", { notifyBridge: true });
      const wasActive = task.state === "active";
      if (wasActive) task.state = "standby";
      await closeTaskCdpSession(task.taskId, "idle", { notifyBridge: true });
      if (wasActive) {
        await saveTasks();
        sendTaskUpdate(task);
        await updateGroupTitle(task);
        broadcastState();
      }
    } else {
      await safeDetach(tabId);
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
  if (task.state === "ended" || stoppingTasks.has(taskId)) throw new CmdError("task_ended", "La tarea terminó.");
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

// ---------------------------------------------------------------- confirmations & saved grants (fail closed)

function normalizeGrantAction(raw) {
  return raw === "evaluate" || raw === "upload" ? raw : null;
}

function hasActiveGrant(task, action, tabOrigin) {
  if (!action) return false;
  if (taskSessionGrants.get(task.taskId)?.has(action)) return true;
  return config.savedGrants.some((g) => {
    if (g.botSlug !== task.botSlug || g.action !== action) return false;
    if (g.scope === "all") return action !== "upload";
    return g.scope === "origin" && Boolean(tabOrigin) && g.origin === tabOrigin;
  });
}

async function addSavedGrant({ botSlug, action, scope, origin }) {
  // ARGUS-39: never allow global "all sites" auto-upload (prevents cross-site file exfiltration).
  if (action === "upload" && scope === "all") return null;
  const cleanOrigin = scope === "origin" ? originOfUrl(origin || "") : null;
  if (scope === "origin" && !cleanOrigin) return null;
  const exists = config.savedGrants.find((g) =>
    g.botSlug === botSlug && g.action === action && g.scope === scope && (scope === "all" || g.origin === cleanOrigin));
  if (exists) return exists;
  const rec = {
    id: `gr_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`,
    botSlug,
    action,
    scope,
    ...(cleanOrigin ? { origin: cleanOrigin } : {}),
    createdAt: Date.now(),
  };
  config.savedGrants.push(rec);
  await saveConfig();
  broadcastState();
  return rec;
}

async function requestConfirmation({ task, actionLabel, host, origin = "", detail = "", grantAction = null, sensitive = false }) {
  const id = `conf_${crypto.randomUUID().replace(/-/g, "")}`;
  return new Promise((resolve) => {
    const entry = {
      id,
      taskId: task.taskId,
      botSlug: task.botSlug,
      actionLabel,
      host,
      origin,
      detail,
      grantAction: sensitive ? null : grantAction,
      sensitive: Boolean(sensitive),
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
        const locale = activeLocale();
        chrome.notifications.create(`tb-confirm-${id}`, {
          type: "basic",
          iconUrl: ICON_URL,
          title: t(locale, "sw.notify.confirmTitle", { bot: task.botSlug, action: actionLabel }),
          message: t(locale, "sw.notify.confirmMessage", { host }),
          buttons: [
            { title: t(locale, "sw.notify.allowButton") },
            { title: t(locale, "sw.notify.denyButton") },
          ],
        }, () => { void chrome.runtime.lastError; });
      } catch { /* fail closed at timeout */ }
    }
  });
}

function resolveConfirmation(id, decision) {
  const entry = confirms.get(id);
  if (!entry) return false;
  if (decision === "task" || decision === "always_origin" || decision === "always_all") {
    if (!entry.grantAction || entry.sensitive) {
      // Never persist or scope grants on sensitive domains or non-grantable actions.
      entry.resolve("denied");
      return true;
    }
    if (decision === "task") {
      let set = taskSessionGrants.get(entry.taskId);
      if (!set) { set = new Set(); taskSessionGrants.set(entry.taskId, set); }
      set.add(entry.grantAction);
      logEvent("grant", `Permiso para esta tarea: ${entry.botSlug} · ${entry.grantAction}`);
    } else if (decision === "always_origin") {
      void addSavedGrant({ botSlug: entry.botSlug, action: entry.grantAction, scope: "origin", origin: entry.origin });
      logEvent("grant", `Permiso guardado: ${entry.botSlug} · ${entry.grantAction} en ${entry.host}`);
    } else if (decision === "always_all") {
      // ARGUS-39: upload never accepts global "all sites" scope.
      if (entry.grantAction === "upload") {
        entry.resolve("denied");
        return true;
      }
      void addSavedGrant({ botSlug: entry.botSlug, action: entry.grantAction, scope: "all" });
      logEvent("grant", `Permiso guardado: ${entry.botSlug} · ${entry.grantAction} en todos los sitios (salvo sensibles)`);
    }
    entry.resolve("allowed");
    return true;
  }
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

// ---------------------------------------------------------------- CDP operations (B1 relay)

async function doConfirmIfNeeded(task, tab, { actionLabel, accessibleName = "", consequential = false, isFileInput = false, detail = "", grantAction = null, epoch }) {
  const tabUrl = tab?.url || "";
  const tabOrigin = originOf(tabUrl) || "";
  const sensitive = isSensitiveDomain(tabUrl, config.sensitiveDomains);
  const verdict = needsConfirmation({ accessibleName, consequential, sensitiveDomain: sensitive, isFileInput });
  if (!verdict.needed) return;
  const cleanGrant = normalizeGrantAction(grantAction);
  // Backend-enforced grant check: sensitive domains NEVER bypass 1-to-1 confirmation.
  if (!sensitive && cleanGrant && hasActiveGrant(task, cleanGrant, tabOrigin)) {
    return;
  }
  const host = hostOf(tabUrl) || stripUrlForSummary(tabUrl) || t(activeLocale(), "sw.confirm.thisTab");
  assertEpoch(task, epoch);
  const decision = await requestConfirmation({
    task,
    actionLabel,
    host,
    origin: tabOrigin,
    detail,
    grantAction: cleanGrant,
    sensitive,
  });
  assertEpoch(task, epoch);
  if (decision === "timeout") throw new CmdError("confirmation_timeout", "La confirmación caducó (120 s); la acción no se realizó.");
  if (decision !== "allowed") throw new CmdError("confirmation_denied", "El usuario denegó esta acción.");
}

function buildTabTargetInfo(tabId, tab) {
  return {
    targetId: String(tabId),
    type: "page",
    title: String(tab?.title || ""),
    url: typeof tab?.url === "string" && tab.url ? tab.url : "about:blank",
    attached: true,
    canAccessOpener: false,
    browserContextId: VIRTUAL_BROWSER_CONTEXT_ID,
  };
}

function emitCdpEvent(task, method, params, sessionId) {
  const cleanParams = sanitizeCdpEventParams(method, params);
  const msg = {
    type: "cdp.event",
    taskId: task.taskId,
    epoch: task.epoch,
    method,
    params: cleanParams,
    ...(sessionId ? { sessionId } : {}),
  };
  const bytes = utf8Bytes(JSON.stringify({ v: PROTOCOL_VERSION, ...msg }));
  if (bytes > MAX_CDP_WIRE_BYTES) {
    // ARGUS-04: drop oversized CDP event rather than blowing up the device WebSocket.
    logEvent("cdp", `Evento CDP ${method} omitido (${bytes} bytes > tope WS).`);
    return;
  }
  wsSend(msg);
}

function getCdpSession(task) {
  let sess = cdpSessions.get(task.taskId);
  if (!sess || sess.epoch !== task.epoch) {
    sess = { taskId: task.taskId, epoch: task.epoch, tabSessions: new Map(), childSessions: new Map() };
    cdpSessions.set(task.taskId, sess);
  }
  return sess;
}

function dropTabFromCdpSession(taskId, tabId) {
  const sess = cdpSessions.get(taskId);
  if (!sess) return;
  sess.tabSessions.delete(tabId);
  for (const [childId, info] of [...sess.childSessions]) {
    if (info.tabId === tabId) sess.childSessions.delete(childId);
  }
}

function notifyTabDetached(taskId, tabId, wasAnnounced = true) {
  const task = tasks[taskId];
  const sess = cdpSessions.get(taskId);
  if (!task || !sess) return;
  if (wasAnnounced) {
    emitCdpEvent(task, "Target.detachedFromTarget", {
      sessionId: virtualSessionForTab(tabId),
      targetId: String(tabId),
    }, undefined);
  }
  dropTabFromCdpSession(taskId, tabId);
}

async function announceTabToCdpSession(task, tabId) {
  const sess = cdpSessions.get(task.taskId);
  if (!sess) return;
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) return;
  await ensureAttached(task, tabId);
  sess.tabSessions.set(tabId, { announced: true });
  emitCdpEvent(task, "Target.attachedToTarget", {
    sessionId: virtualSessionForTab(tabId),
    targetInfo: buildTabTargetInfo(tabId, tab),
    waitingForDebugger: false,
  }, undefined);
}

function errorToWire(err) {
  if (err instanceof CmdError) return err.toWire();
  const parsed = parseDebuggerError(err);
  return {
    code: "cdp_error",
    retryable: false,
    message: parsed.message,
    ...(parsed.code !== undefined ? { cdpCode: parsed.code } : {}),
  };
}

async function waitForInitialLoad(tabId, timeoutMs = INITIAL_LOAD_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) return null;
    if (tab.status === "complete") return tab;
    await sleep(50);
  }
  return chrome.tabs.get(tabId).catch(() => null);
}

async function runSyntheticCdp(task, sess, verdict) {
  switch (verdict.kind) {
    case "getVersion":
    case "setDownloadBehavior":
    case "getTargetInfo":
    case "sessionAutoAttach":
    case "runIfWaitingForDebugger":
      return verdict.result || {};
    case "sessionTargetInfo": {
      const tabId = verdict.params?.tabId;
      const tab = typeof tabId === "number" ? await chrome.tabs.get(tabId).catch(() => null) : null;
      if (!tab) throw new CmdError("tab_not_in_task", "La pestaña ya no existe.");
      return { targetInfo: buildTabTargetInfo(tabId, tab) };
    }
    case "setAutoAttach": {
      for (const tb of [...task.tabs]) {
        const tab = await chrome.tabs.get(tb.tabId).catch(() => null);
        if (!tab) continue;
        const wasAttached = attachedTabs.has(tb.tabId);
        await ensureAttached(task, tb.tabId);
        // ARGUS-03/14: on own tasks, if a tab already had an open JS dialog on reconnect,
        // dismiss it before announcing so playwright-core's initial Page.getFrameTree never hangs.
        // On shared tasks, never auto-dismiss a dialog that may belong to the user.
        if (task.kind !== "shared" && openDialogTabs.has(tb.tabId)) {
          await cdp.send({ tabId: tb.tabId }, "Page.handleJavaScriptDialog", { accept: false }).catch(() => {});
          openDialogTabs.delete(tb.tabId);
          logEvent("control", `Se cerró un diálogo JS pendiente en la pestaña de ${task.botSlug} al reconectar.`);
        }
        // On reconnect against an already-attached debugger session, reset Runtime so the new
        // playwright-core client's Runtime.enable re-emits Runtime.executionContextCreated.
        if (wasAttached) {
          await cdp.send({ tabId: tb.tabId }, "Runtime.disable", {}).catch(() => {});
        }
        const state = sess.tabSessions.get(tb.tabId);
        if (state?.announced) continue;
        sess.tabSessions.set(tb.tabId, { announced: true });
        emitCdpEvent(task, "Target.attachedToTarget", {
          sessionId: virtualSessionForTab(tb.tabId),
          targetInfo: buildTabTargetInfo(tb.tabId, tab),
          waitingForDebugger: false,
        }, undefined);
      }
      return {};
    }
    case "createTarget": {
      const url = verdict.params?.url || "";
      const first = task.tabs[0] ? await chrome.tabs.get(task.tabs[0].tabId).catch(() => null) : null;
      const created = await chrome.tabs.create({ url, windowId: first?.windowId, active: false });
      if (task.groupId != null) {
        try { await chrome.tabs.group({ groupId: task.groupId, tabIds: [created.id] }); } catch { /* group closed */ }
      }
      const loaded = await waitForInitialLoad(created.id);
      const check = checkUrl(loaded?.url || url, config.blockedDomains);
      task.tabs.push({
        tabId: created.id,
        origin: check.origin || "",
        host: check.host || "",
        titleUntrusted: sanitizeUntrustedTitle(loaded?.title || created.title || ""),
      });
      await saveTasks();
      sendTaskUpdate(task);
      await announceTabToCdpSession(task, created.id);
      return { targetId: String(created.id) };
    }
    case "closeTarget": {
      const tabId = verdict.params?.tabId;
      if (!task.tabs.some((tb) => tb.tabId === tabId)) throw new CmdError("tab_not_in_task", "Esa pestaña no pertenece a esta tarea.");
      const announced = Boolean(sess.tabSessions.get(tabId)?.announced);
      notifyTabDetached(task.taskId, tabId, announced);
      await safeDetach(tabId);
      await chrome.tabs.remove(tabId).catch(() => {});
      task.tabs = task.tabs.filter((tb) => tb.tabId !== tabId);
      if (task.tabs.length === 0) {
        await endTaskLocal(task.taskId, "bot_closed", true);
      } else {
        await saveTasks();
        sendTaskUpdate(task);
      }
      return { success: true };
    }
    default:
      throw new CmdError("operation_not_allowed", `Unsupported synthetic CDP command: ${verdict.kind}`);
  }
}

function resolveDebuggerTarget(task, sess, sessionId) {
  const tabId = tabIdFromVirtualSession(sessionId);
  if (tabId !== null) {
    if (!task.tabs.some((tb) => tb.tabId === tabId)) throw new CmdError("tab_not_in_task", "Esa pestaña no pertenece a esta tarea.");
    return { tabId, target: { tabId } };
  }
  const child = sess.childSessions.get(sessionId);
  if (!child) throw new CmdError("operation_not_allowed", `CDP session is not owned by this task: ${sessionId}`);
  return { tabId: child.tabId, target: { tabId: child.tabId, sessionId } };
}

async function handleCdpSend(msg) {
  const cdpId = typeof msg.cdpId === "string" ? msg.cdpId : "";
  const reply = (payload) => wsSend({ type: "cdp.result", cdpId, ...payload });
  const replyBounded = (result) => {
    const payload = result ?? {};
    const wireBytes = utf8Bytes(JSON.stringify({ v: PROTOCOL_VERSION, type: "cdp.result", cdpId, ok: true, result: payload }));
    if (wireBytes > MAX_CDP_WIRE_BYTES) {
      reply({
        ok: false,
        error: {
          code: "cdp_error",
          cdpCode: -32000,
          message: `payload_too_large: CDP result (${wireBytes} bytes) exceeds WS frame cap`,
        },
      });
      return;
    }
    reply({ ok: true, result: payload });
  };
  if (!cdpId) return;
  try {
    const taskId = typeof msg.taskId === "string" ? msg.taskId : "";
    const epoch = typeof msg.epoch === "number" ? msg.epoch : undefined;
    const method = typeof msg.method === "string" ? msg.method : "";
    const params = msg.params && typeof msg.params === "object" ? msg.params : {};
    const sessionId = typeof msg.sessionId === "string" && msg.sessionId ? msg.sessionId : undefined;
    const task = tasks[taskId];
    if (!task) throw new CmdError("no_task", "Tarea desconocida.");
    const gated = gateTask(taskId, epoch, task.botSlug);
    const sess = getCdpSession(gated);
    const tabIds = gated.tabs.map((tb) => tb.tabId);
    const verdict = classifyCdpCommand({
      method, params, sessionId,
      taskKind: gated.kind,
      lockedOrigin: gated.lockedOrigin,
      blockedDomains: config.blockedDomains,
      tabIds,
      childSessionIds: [...sess.childSessions.keys()],
    });
    if (verdict.action === "deny") {
      reply({ ok: false, error: new CmdError(verdict.code, verdict.message).toWire() });
      return;
    }
    if (verdict.action === "noop") {
      reply({ ok: true, result: {} });
      return;
    }
    if (verdict.action === "synthetic") {
      const result = await runSyntheticCdp(gated, sess, verdict);
      replyBounded(result);
      return;
    }
    assertEpoch(gated, epoch);
    const { tabId, target } = resolveDebuggerTarget(gated, sess, sessionId);
    // ARGUS-10: verify live shared-tab origin lock before forwarding any session CDP command.
    if (gated.kind === "shared") await assertSharedLocked(gated, tabId);
    const result = await cdp.send(target, method, params);
    noteActivity(tabId);
    if (gated.state === "standby") {
      gated.state = "active";
      gated.lastCommandAt = Date.now();
      await saveTasks();
      sendTaskUpdate(gated);
      broadcastState();
    }
    replyBounded(result);
  } catch (err) {
    reply({ ok: false, error: errorToWire(err) });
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

async function handleConfirmCmd(task, tabId, args, epoch) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) throw new CmdError("tab_not_in_task", "La pestaña ya no existe.");
  await assertSharedLocked(task, tabId);
  const targetUrl = typeof args.targetUrl === "string" ? args.targetUrl : "";
  if (targetUrl) {
    const check = checkUrl(targetUrl, config.blockedDomains);
    if (check.blocked) throw new CmdError("url_blocked", "URL destino bloqueada.");
    if (task.kind === "shared" && task.lockedOrigin && check.origin !== task.lockedOrigin) {
      throw new CmdError("origin_locked", `La pestaña compartida está fijada a ${task.lockedOrigin}.`);
    }
  }
  const rawActionLabel = typeof args.actionLabel === "string" && args.actionLabel
    ? args.actionLabel.slice(0, 160)
    : "";
  const actionLabel = rawActionLabel
    ? localizeConfirmationActionLabel(rawActionLabel, activeLocale())
    : t(activeLocale(), "sw.confirm.defaultAction");
  await doConfirmIfNeeded(task, targetUrl ? { url: targetUrl } : tab, {
    actionLabel,
    accessibleName: typeof args.accessibleName === "string" ? args.accessibleName.slice(0, 160) : "",
    consequential: args.consequential === true,
    isFileInput: args.isFileInput === true,
    detail: typeof args.detail === "string" ? args.detail.slice(0, 16_384) : "",
    grantAction: normalizeGrantAction(args.grantAction),
    epoch,
  });
  await assertSharedLocked(task, tabId);
  noteActivity(tabId);
  return { ok: true };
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
    let data;
    if (op === "confirm") {
      // B1: hands live in the bridge (playwright-core). The extension keeps the
      // fail-closed 1-to-1 confirmation authority (panel/OS notification).
      const tabId = resolveTaskTab(gated, args);
      data = await handleConfirmCmd(gated, tabId, args, epoch);
    } else if (op === "sensitiveCheck") {
      // B1 / ARGUS-11: read live tab URL in the extension instead of trusting a stale bridge copy.
      const tabId = resolveTaskTab(gated, args);
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (gated.kind === "shared") await assertSharedLocked(gated, tabId);
      const liveUrl = tab?.url || (typeof args.url === "string" ? args.url : "");
      data = { sensitive: isSensitiveDomain(liveUrl, config.sensitiveDomains) };
    } else if (op === "openTab") {
      if (gated.kind === "shared") throw new CmdError("origin_locked", "Una pestaña compartida no abre pestañas nuevas; usa tu grupo propio.");
      const target = typeof args.url === "string" ? args.url : "";
      const check = checkUrl(target, config.blockedDomains);
      if (check.blocked) throw new CmdError("url_blocked", "URL bloqueada.");
      const first = await chrome.tabs.get(gated.tabs[0].tabId).catch(() => null);
      if (!first) throw new CmdError("tab_not_in_task", "La pestaña de la tarea ya no existe.");
      const tab = await chrome.tabs.create({ url: target, windowId: first.windowId, active: false });
      if (gated.groupId != null) {
        try { await chrome.tabs.group({ groupId: gated.groupId, tabIds: [tab.id] }); } catch { /* group closed */ }
      }
      const loaded = await waitForInitialLoad(tab.id);
      const loadedCheck = checkUrl(loaded?.url || target, config.blockedDomains);
      if (loadedCheck.blocked) {
        await chrome.tabs.remove(tab.id).catch(() => {});
        throw new CmdError("url_blocked", "La pestaña abrió una URL bloqueada.");
      }
      gated.tabs.push({
        tabId: tab.id,
        origin: loadedCheck.origin || check.origin || "",
        host: loadedCheck.host || check.host || "",
        titleUntrusted: sanitizeUntrustedTitle(loaded?.title || tab.title || ""),
      });
      await saveTasks();
      sendTaskUpdate(gated);
      await announceTabToCdpSession(gated, tab.id);
      data = { ok: true, tabId: tab.id, url: target };
    } else if (op === "recordStart") {
      const tabId = resolveTaskTab(gated, args);
      data = await startRecordingForTask(gated, tabId, args);
    } else if (op === "recordStop") {
      const stopped = await stopRecordingForTask(gated.taskId, typeof args.reason === "string" ? args.reason : "bot_stop", { notifyBridge: false });
      data = { ok: true, stopped };
    } else if (op === "evalIsolated" || op === "evalScript") {
      const tabId = resolveTaskTab(gated, args);
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!tab) throw new CmdError("tab_not_in_task", "La pestaña ya no existe.");
      if (gated.kind === "shared") await assertSharedLocked(gated, tabId);
      if (isSensitiveDomain(tab.url || "", config.sensitiveDomains)) {
        throw new CmdError("sensitive_domain", "Evaluación denegada en un dominio sensible.");
      }
      const expression = typeof args.expression === "string" ? args.expression : "";
      if (!expression) throw new CmdError("invalid_arguments", "expression requerida.");
      const worldMode = op === "evalIsolated" || args.world !== "main" ? "isolated" : "main";
      const timeout = Math.max(200, Math.min(10_000, Math.round(Number(args.timeoutMs) || 5000)));
      await ensureAttached(gated, tabId);
      let contextId;
      if (worldMode === "isolated") {
        const tree = await cdp.send({ tabId }, "Page.getFrameTree", {});
        const frameId = tree?.frameTree?.frame?.id;
        if (!frameId) throw new CmdError("cdp_error", "No se pudo obtener el frame principal.");
        const world = await cdp.send({ tabId }, "Page.createIsolatedWorld", {
          frameId,
          worldName: "threebot-devtools-isolated",
          grantUniveralAccess: false,
        });
        contextId = world?.executionContextId;
        if (typeof contextId !== "number") throw new CmdError("cdp_error", "No se pudo crear el mundo aislado.");
      }
      // ARGUS-27: V8 enforces `timeout` natively in BOTH isolated and main worlds so infinite loops terminate cleanly.
      const evalRes = await cdp.send({ tabId }, "Runtime.evaluate", {
        ...(typeof contextId === "number" ? { contextId } : {}),
        expression,
        awaitPromise: true,
        returnByValue: true,
        timeout,
      });
      if (evalRes?.exceptionDetails) {
        const desc = String(
          evalRes.exceptionDetails.exception?.description
          || evalRes.exceptionDetails.text
          || "Error al evaluar la expresión.",
        );
        if (/execution was terminated/i.test(desc)) {
          throw new CmdError("timeout", `Tiempo de espera agotado (${timeout} ms) al evaluar el script.`);
        }
        throw new CmdError("cdp_error", desc.slice(0, 600));
      }
      const resultObj = evalRes?.result ?? {};
      data = {
        ok: true,
        type: resultObj.type ?? "undefined",
        ...(Object.prototype.hasOwnProperty.call(resultObj, "value") ? { value: resultObj.value } : {}),
        ...(typeof resultObj.unserializableValue === "string" ? { unserializableValue: resultObj.unserializableValue } : {}),
        ...(typeof resultObj.description === "string" ? { description: resultObj.description } : {}),
      };
    } else if (op === "close") {
      if (typeof args.tabId === "number") {
        const tabId = args.tabId;
        if (!gated.tabs.some((tb) => tb.tabId === tabId)) throw new CmdError("tab_not_in_task", "Esa pestaña no pertenece a esta tarea.");
        if (gated.kind === "shared") {
          // Never close the user's personal tab: releasing ends the task.
          await endTaskLocal(gated.taskId, "bot_closed", true);
          data = { ok: true, released: true };
        } else {
          const sess = cdpSessions.get(gated.taskId);
          const announced = Boolean(sess?.tabSessions.get(tabId)?.announced);
          notifyTabDetached(gated.taskId, tabId, announced);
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
      throw new CmdError("operation_not_allowed", `Operación no disponible: ${op}`);
    }
    await noteCommand(gated);
    if (op !== "close") noteActivity(resolveTaskTabSafe(gated));
    return data;
  });
}

function resolveTaskTabSafe(task) {
  return task.tabs[0]?.tabId;
}

// ---------------------------------------------------------------- task.create handlers

async function handleTaskCreate(msg) {
  const bot = typeof msg.bot === "string" ? msg.bot : "";
  const url = typeof msg.url === "string" ? msg.url : "";
  if (!isBotSlug(bot)) throw new CmdError("invalid_arguments", "Identificador de Bot inválido.");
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
  // B1: wait for the initial load so an immediate mybrowser_snapshot never sees about:blank.
  const loaded = await waitForInitialLoad(tab.id);
  const loadedCheck = checkUrl(loaded?.url || url, config.blockedDomains);
  if (loadedCheck.blocked) {
    await chrome.tabs.remove(tab.id).catch(() => {});
    throw new CmdError("url_blocked", "La pestaña abrió una URL bloqueada.");
  }
  const titleHint = typeof msg.title === "string" && msg.title ? msg.title : (loadedCheck.host || check.host || "");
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
      origin: loadedCheck.origin || check.origin || "",
      host: loadedCheck.host || check.host || "",
      titleUntrusted: sanitizeUntrustedTitle(loaded?.title || tab.title || ""),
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
  const bot = typeof msg.bot === "string" ? msg.bot : "";
  const tabId = msg.tabId;
  const expectedOrigin = typeof msg.expectedOrigin === "string" ? msg.expectedOrigin : "";
  const clientMessageId = typeof msg.clientMessageId === "string" ? msg.clientMessageId : null;
  if (!isBotSlug(bot)) throw new CmdError("invalid_arguments", "Identificador de Bot inválido.");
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
    (config.allowAllBots !== false || config.enabledBots.length > 0 || panelPorts.size > 0 || activeTasks().length > 0);
}

function disconnectWsPolicy() {
  cancelAllConfirmations("denied");
  cleanAllActivities();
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

async function replyResult(id, producer) {  try {
    const data = await producer();
    wsSend({ type: "result", id, ok: true, data });
  } catch (err) {
    wsSend({ type: "result", id, ok: false, error: errorToWire(err) });
  }
}

function ensureWsConnection(force = false) {
  if (!config.deviceId || !config.token) return;
  if (!force && !shouldKeepWsConnected()) {
    if (ws) disconnectWsPolicy();
    return;
  }
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    if (!force) return;
    // v0.8.0: a forced reconnect (e.g. re-pairing with a new bridge) must replace the
    // existing socket instead of silently keeping the old bridge connection.
    const old = ws;
    ws = null;
    clearWsTimers();
    cancelAllConfirmations("denied");
    try { old.close(1000, "reconnect_forced"); } catch { /* ignore */ }
  }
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
      allowAllBots: config.allowAllBots !== false,
      botsEnabled: [...config.enabledBots],
      botsBlocked: [...config.blockedBots],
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
    if ((msg.type === "task.sharedCreated" || msg.type === "task.updateAck" || msg.type === "bot.mcpConfig") && msg.id && pendingWsRequests.has(msg.id)) {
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
      welcomeFeatures = Array.isArray(msg.features)
        ? msg.features.filter((f) => typeof f === "string" && f.length <= 64).slice(0, 32)
        : [];
      if (msg.mcpSeenAt) mcpSeenAt = sanitizeMcpSeenAt(msg.mcpSeenAt);
      if (typeof msg.threebotUrl === "string") {
        // ADA-08: threebotUrl is fixed at pairing (validated). A later welcome with a
        // different origin never overwrites config.threebotUrl; it marks threebotUrlChanged
        // so the user must confirm explicitly (resolveThreebotUrlChange).
        const checked = normalizeThreebotUrl(msg.threebotUrl);
        const currentOrigin = originOfUrl(config.threebotUrl);
        if (checked.ok && originOfUrl(checked.url) !== currentOrigin) {
          threebotUrlChanged = true;
          pendingThreebotUrl = checked.url;
        } else if (checked.ok && pendingThreebotUrl && originOfUrl(pendingThreebotUrl) === originOfUrl(checked.url)) {
          threebotUrlChanged = false;
          pendingThreebotUrl = null;
        }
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
    } else if (msg.type === "overlay.action" && typeof msg.taskId === "string" && typeof msg.tabId === "number") {
      await handleOverlayActionMessage(msg);
    } else if (msg.type === "overlay.done" && typeof msg.taskId === "string" && typeof msg.activityId === "string") {
      await handleOverlayDoneMessage(msg);
    } else if (msg.type === "cdp.send") {
      await handleCdpSend(msg);
    } else if (msg.type === "cdp.detach" && typeof msg.taskId === "string") {
      // Bridge closed the task's playwright-core connection.
      // Ignore stale-epoch detaches so a reconnect's old-epoch teardown never tears down the new epoch's session.
      const reason = typeof msg.reason === "string" ? msg.reason : "bridge_detach";
      const curTask = tasks[msg.taskId];
      const curSess = cdpSessions.get(msg.taskId);
      const staleEpoch = typeof msg.epoch === "number" && (
        (curTask && msg.epoch < curTask.epoch)
        || (curSess && msg.epoch < curSess.epoch)
      );
      if (staleEpoch) {
        if (curSess && curSess.epoch <= msg.epoch) cdpSessions.delete(msg.taskId);
      } else if (reason === "reconnect") {
        // Reconnect replaces the Playwright WS client without tearing down active debuggers.
        cdpSessions.delete(msg.taskId);
      } else {
        await closeTaskCdpSession(msg.taskId, reason, { notifyBridge: false });
      }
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
          const wasActive = local.state === "active";
          local.epoch = msg.task.epoch;
          if (msg.task.state && msg.task.state !== "ended") local.state = msg.task.state;
          if (wasActive && local.state === "standby") {
            // Bridge idle sweep (120 s without commands): auto-detach the CDP session.
            await closeTaskCdpSession(local.taskId, "idle", { notifyBridge: false });
          }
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
      wsError = t(activeLocale(), "sw.ws.revoked");
      logEvent("error", wsError);
      updateBadge();
      broadcastState();
      return;
    }
    if (ev.code === 4426) {
      wsState = "incompatible";
      wsError = t(activeLocale(), "sw.ws.incompatible");
      logEvent("error", wsError);
      updateBadge();
      broadcastState();
      return;
    }
    let pausedAny = false;
    for (const task of activeTasks()) {
      // Connection lifecycle and human-control lifecycle are separate: losing WS never
      // removes or hides `human_control`.
      cleanTaskActivities(task.taskId);
      if (task.state === "standby" || task.state === "active") {
        task.stateBeforeOffline = task.state;
        task.state = "paused_offline";
        pausedAny = true;
        void pushOverlayStateForTask(task);
      }
    }
    for (const taskId of [...activeRecordings.keys()]) {
      await stopRecordingForTask(taskId, "bridge_offline", { notifyBridge: false });
    }
    for (const taskId of [...cdpSessions.keys()]) {
      await closeTaskCdpSession(taskId, "bridge_offline", { notifyBridge: false });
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
    wsError = t(activeLocale(), "sw.ws.reconnectingIn", { seconds: Math.ceil(delay / 1000) });
    updateBadge();
    broadcastState();
    wsReconnectTimer = setTimeout(() => ensureWsConnection(), delay);
  });

  sock.addEventListener("error", () => { /* close handles reconnect */ });
}

async function pairWithBridge({ bridgeWssUrl, code, deviceName, expectedThreebotOrigin }) {
  if (!isAllowedBridgeUrl(bridgeWssUrl)) {
    return { ok: false, error: t(activeLocale(), "sw.pair.invalidBridgeUrl") };
  }
  const expectedOrigin = typeof expectedThreebotOrigin === "string" && expectedThreebotOrigin ? expectedThreebotOrigin : null;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (res) => { if (!settled) { settled = true; resolve(res); } };
    let sock;
    try {
      sock = new WebSocket(bridgeWssUrl);
    } catch (err) {
      finish({ ok: false, error: t(activeLocale(), "sw.pair.invalidUrl", { detail: err?.message || err }) });
      return;
    }
    const timer = setTimeout(() => {
      try { sock.close(); } catch { /* ignore */ }
      finish({ ok: false, error: t(activeLocale(), "sw.pair.timeout") });
    }, 8000);
    sock.addEventListener("open", () => {
      sock.send(JSON.stringify({
        v: PROTOCOL_VERSION, type: "pair", code,
        deviceName: deviceName || "Threebot Browser",
        extVersion: chrome.runtime.getManifest().version,
        ...(expectedOrigin ? { expectedThreebotOrigin: expectedOrigin } : {}),
      }));
    });
    sock.addEventListener("message", async (ev) => {
      let msg;
      try { msg = JSON.parse(String(ev.data)); } catch { return; }
      if (msg.type === "paired" && msg.deviceId && msg.token) {
        clearTimeout(timer);
        // v0.8.0: paired.threebotUrl is validated and fixed at pairing; a mismatch with the
        // code's expected origin never gets persisted.
        const checked = typeof msg.threebotUrl === "string" ? normalizeThreebotUrl(msg.threebotUrl) : { ok: false, error: "threebot_invalid" };
        if (!checked.ok) {
          try { sock.close(1000, "invalid_threebot_url"); } catch { /* ignore */ }
          finish({ ok: false, error: t(activeLocale(), "sw.pair.invalidThreebotUrl") });
          return;
        }
        if (expectedOrigin && originOfUrl(checked.url) !== expectedOrigin) {
          try { sock.close(1000, "threebot_mismatch"); } catch { /* ignore */ }
          finish({ ok: false, error: t(activeLocale(), "sw.pair.threebotMismatch") });
          return;
        }
        // ARGUS-44: switching to a different Threebot origin invalidates the current
        // credential and DNR rules; the panel will request a fresh Threebot approval.
        if (originOfUrl(checked.url) !== originOfUrl(config.threebotUrl)) {
          await clearThreebotCredentialForOriginChange();
        }
        config.bridgeWssUrl = bridgeWssUrl;
        config.deviceId = msg.deviceId;
        config.token = msg.token;
        config.deviceName = deviceName || "Threebot Browser";
        wsScopes = Array.isArray(msg.scopes) ? msg.scopes : [];
        config.threebotUrl = checked.url;
        threebotUrlChanged = false;
        pendingThreebotUrl = null;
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
      const loc = activeLocale();
      let errMsg = t(loc, "sw.pair.failed");
      if (ev.code === 4429) errMsg = t(loc, "sw.pair.codeBurned");
      else if (ev.code === 4409) errMsg = t(loc, "sw.pair.codeServerMismatch");
      else if (ev.code === 4401) errMsg = t(loc, ev.reason === "expired" ? "sw.pair.codeExpired" : "sw.pair.codeInvalid");
      else if (ev.code === 4403) errMsg = t(loc, "sw.pair.extensionUnauthorized");
      finish({ ok: false, error: errMsg });
    });
    sock.addEventListener("error", () => {
      clearTimeout(timer);
      finish({ ok: false, error: t(activeLocale(), "sw.pair.connectFailed") });
    });
  });
}

function sendDeviceBots() {
  wsSend({
    type: "device.bots",
    allowAll: config.allowAllBots !== false,
    enabled: [...config.enabledBots],
    blocked: [...config.blockedBots],
  });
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
      welcomeFeatures = [];
      threebotUrlChanged = false;
      pendingThreebotUrl = null;
      await saveConfig();
      disconnectWsPolicy();
      logEvent("pair", "Vinculación local olvidada.");
      return { ok: true };
    }
    case "logPanelEvent": {
      const message = typeof msg.message === "string" ? msg.message.slice(0, 200) : "";
      if (message) logEvent("embed", message);
      return { ok: true };
    }
    case "requestBotMcpConfig": {
      // v0.8.0 (Ada §3.3): only an explicit panel click (gesture attested by the panel) may
      // ask the bridge for a bot's MCP config. The response goes straight back to the
      // caller and is NEVER stored, logged, broadcast or exposed via getPublicState.
      if (msg.gesture !== true) {
        return { ok: false, error: { code: "invalid_arguments", retryable: false, message: "Se requiere un clic explícito en el panel." } };
      }
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        return { ok: false, error: { code: "device_offline", retryable: true, message: "Sin conexión con el puente." } };
      }
      if (!welcomeFeatures.includes("bot.mcpConfig")) {
        return { ok: false, error: { code: "operation_not_allowed", retryable: false, message: "Actualiza el puente para ver los datos aquí." } };
      }
      const botSlug = typeof msg.botSlug === "string" ? msg.botSlug : "";
      if (!isBotSlug(botSlug)) {
        return { ok: false, error: { code: "invalid_arguments", retryable: false, message: "Identificador de Bot inválido." } };
      }
      const ack = await wsRequestBridge("bot.mcpConfig", { botSlug }, 8000);
      if (!ack) {
        return { ok: false, error: { code: "timeout", retryable: true, message: "No pudimos comprobarlo ahora. Inténtalo de nuevo." } };
      }
      return ack;
    }
    case "resolveThreebotUrlChange": {
      if (msg.accept === true && pendingThreebotUrl) {
        const checked = normalizeThreebotUrl(pendingThreebotUrl);
        if (!checked.ok) return { ok: false, error: "invalid_threebot_url" };
        if (originOfUrl(checked.url) !== originOfUrl(config.threebotUrl)) {
          // ARGUS-44: never carry the old credential/DNR rules to another Threebot origin.
          await clearThreebotCredentialForOriginChange();
        }
        config.threebotUrl = checked.url;
        threebotUrlChanged = false;
        pendingThreebotUrl = null;
        await saveConfig();
        await installThreebotDnrRule();
        logEvent("embed", "Dirección de Threebot actualizada con confirmación explícita.");
        broadcastState();
        return { ok: true, threebotUrl: config.threebotUrl, threebotPaired: Boolean(config.threebotCredential) };
      }
      threebotUrlChanged = false;
      pendingThreebotUrl = null;
      broadcastState();
      return { ok: true };
    }
    case "enableBot": {
      const slug = typeof msg.botSlug === "string" ? msg.botSlug : "";
      if (!isBotSlug(slug)) {
        return { ok: false, error: { code: "invalid_arguments", retryable: false, message: "Identificador de Bot inválido." } };
      }
      config.blockedBots = config.blockedBots.filter((s) => s !== slug);
      if (!config.enabledBots.includes(slug)) config.enabledBots.push(slug);
      await saveConfig();
      sendDeviceBots();
      ensureWsConnection(true);
      logEvent("bots", `${slug} permitido en este navegador`);
      return { ok: true, enabledBots: [...config.enabledBots], blockedBots: [...config.blockedBots] };
    }
    case "disableBot": {
      const slug = normalizeBotSlugInput(typeof msg.botSlug === "string" ? msg.botSlug : msg.botSlug ?? "");
      if (!slug) {
        return { ok: false, error: { code: "invalid_arguments", retryable: false, message: "Identificador de Bot inválido." } };
      }
      config.enabledBots = config.enabledBots.filter((s) => s !== slug);
      if (!config.blockedBots.includes(slug)) config.blockedBots.push(slug);
      await saveConfig();
      for (const task of activeTasks().filter((t) => t.botSlug === slug)) {
        await endTaskLocal(task.taskId, "bot_disabled", true);
      }
      sendDeviceBots();
      logEvent("bots", `${slug} bloqueado en este navegador`);
      return { ok: true, enabledBots: [...config.enabledBots], blockedBots: [...config.blockedBots] };
    }
    case "revokeGrant": {
      const id = String(msg.id || "");
      const before = config.savedGrants.length;
      config.savedGrants = config.savedGrants.filter((g) => g.id !== id);
      if (config.savedGrants.length !== before) {
        await saveConfig();
        logEvent("grant", "Permiso guardado revocado.");
        broadcastState();
      }
      return { ok: true, savedGrants: config.savedGrants.map((g) => ({ ...g })) };
    }
    case "revokeAllGrants": {
      config.savedGrants = [];
      taskSessionGrants.clear();
      await saveConfig();
      logEvent("grant", "Todos los permisos guardados fueron revocados.");
      broadcastState();
      return { ok: true, savedGrants: [] };
    }
    case "syncBotMeta": {
      void syncBotMetaFromPanel(msg.bot);
      return { ok: true };
    }
    case "completeManualThreebotPair": {
      const raw = String(msg.token || "").trim();
      if (!raw.startsWith("tbpair1.")) return { ok: false, error: t(activeLocale(), "sw.pair.invalidTokenFormat") };
      let parsed;
      try {
        const b64 = raw.slice("tbpair1.".length).replace(/-/g, "+").replace(/_/g, "/");
        parsed = JSON.parse(atob(b64));
      } catch {
        return { ok: false, error: t(activeLocale(), "sw.pair.malformedToken") };
      }
      if (expireApprovalIfNeeded()) await persistApproval();
      const approval = threebotApproval;
      const currentOrigin = originOfUrl(config.threebotUrl);
      if (
        !approval || approval.status !== "pending" || !approval.nonce
        || !currentOrigin || approval.origin !== currentOrigin
        || parsed?.nonce !== approval.nonce
      ) {
        return { ok: false, error: t(activeLocale(), "sw.pair.tokenMismatch") };
      }
      const credential = typeof parsed?.credential === "string" ? parsed.credential : "";
      const deviceId = typeof parsed?.deviceId === "string" ? parsed.deviceId : "";
      const m = /^tbd1\.([0-9a-f]{16})\.[A-Za-z0-9_-]{43}$/.exec(credential);
      if (!m || m[1] !== deviceId) return { ok: false, error: t(activeLocale(), "sw.pair.invalidCredential") };
      config.threebotCredential = credential;
      config.threebotDeviceId = deviceId;
      config.threebotCredentialOrigin = originOfUrl(config.threebotUrl);
      approval.status = "approved";
      approval.reason = null;
      approval.endedAt = Date.now();
      approval.nonce = null;
      clearApprovalTimer();
      await persistApproval();
      await saveConfig();
      const dnr = await installThreebotDnrRule();
      broadcastState();
      logEvent("embed", dnr.ready ? "Credencial de Threebot instalada manualmente." : `Credencial guardada (DNR: ${dnr.reason}).`);
      return { ok: true, dnrReady: dnr.ready };
    }
    case "recheckPermissions": {
      const dnr = await installThreebotDnrRule();
      broadcastState();
      return { ok: true, dnrReady: dnr.ready, hostPermissionMissing: hostPermMissing };
    }
    case "updateSettings": {
      const beforeLocale = activeLocale();
      if (typeof msg.theme === "string") config.theme = msg.theme;
      if (msg.locale === "auto" || (typeof msg.locale === "string" && SUPPORTED_LOCALES.includes(msg.locale))) {
        config.locale = msg.locale;
      }
      if (Array.isArray(msg.blockedDomains)) config.blockedDomains = msg.blockedDomains.filter((d) => typeof d === "string").slice(0, 200);
      if (Array.isArray(msg.sensitiveDomains)) config.sensitiveDomains = msg.sensitiveDomains.filter((d) => typeof d === "string").slice(0, 200);
      if (typeof msg.bridgeWssUrl === "string" && (msg.bridgeWssUrl.startsWith("wss://") || msg.bridgeWssUrl.startsWith("ws://"))) {
        const changed = msg.bridgeWssUrl !== config.bridgeWssUrl;
        config.bridgeWssUrl = msg.bridgeWssUrl;
        if (changed) { disconnectWsPolicy(); }
      }
      let dnrAffected = false;
      if (typeof msg.threebotUrl === "string") {
        const checked = normalizeThreebotUrl(msg.threebotUrl);
        if (checked.ok && checked.url !== config.threebotUrl) {
          if (originOfUrl(checked.url) !== originOfUrl(config.threebotUrl)) {
            // ARGUS-44: changing threebotUrl to another origin clears credential + DNR.
            await clearThreebotCredentialForOriginChange();
          }
          config.threebotUrl = checked.url;
          threebotUrlChanged = false;
          pendingThreebotUrl = null;
          dnrAffected = true;
        }
      }
      if (typeof msg.compatAllTabs === "boolean" && msg.compatAllTabs !== config.compatAllTabs) {
        config.compatAllTabs = msg.compatAllTabs;
        dnrAffected = true;
      }
      if (typeof msg.embedMode === "string" && ["unknown", "present", "absent"].includes(msg.embedMode)) {
        config.embedMode = msg.embedMode;
      }
      await saveConfig();
      if (dnrAffected) await installThreebotDnrRule();
      if (activeLocale() !== beforeLocale) {
        for (const task of activeTasks()) void pushOverlayStateForTask(task);
      }
      broadcastState();
      return { ok: true };
    }
    case "syncLocale": {
      const beforeLocale = activeLocale();
      const next = typeof msg.locale === "string" && msg.locale.length <= 16 ? matchLocale(msg.locale) : null;
      if (next) syncedLocale = next;
      if (activeLocale() !== beforeLocale) {
        for (const task of activeTasks()) void pushOverlayStateForTask(task);
        broadcastState();
      }
      return { ok: true, locale: activeLocale() };
    }
    case "confirmResult": {
      const decision = typeof msg.decision === "string" && ["denied", "allowed", "task", "always_origin", "always_all"].includes(msg.decision)
        ? msg.decision
        : (msg.approved === true ? "allowed" : "denied");
      const ok = resolveConfirmation(String(msg.id || ""), decision);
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
    case "stopRecording": {
      const stopped = await stopRecordingForTask(String(msg.taskId || ""), "user_stop", { notifyBridge: true });
      return { ok: true, stopped };
    }
    case "retryConnection": {
      if (!config.deviceId || !config.token) return { ok: false, error: "not_paired" };
      wsReconnectAttempt = 0;
      ensureWsConnection(true);
      return { ok: true };
    }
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
      if (expireApprovalIfNeeded()) await persistApproval();
      if (!(config.deviceId && config.token)) return { ok: false, error: "not_paired" };
      const mode = ["unknown", "present", "absent"].includes(config.embedMode) ? config.embedMode : "unknown";
      if (mode === "absent") return { ok: false, error: "embed_absent" };
      const checked = normalizeThreebotUrl(config.threebotUrl);
      if (!checked.ok) return { ok: false, error: "invalid_threebot_url" };
      const origin = originOfUrl(checked.url);
      if (!origin) return { ok: false, error: "invalid_threebot_url" };
      const permitted = await hasHostPermissionForUrl(checked.url);
      hostPermMissing = !permitted;
      if (!permitted) return { ok: false, error: "host_permission_missing" };
      if (threebotApproval && threebotApproval.status === "pending") {
        threebotApproval.status = "superseded";
        threebotApproval.reason = "new_attempt";
        threebotApproval.endedAt = Date.now();
        threebotApproval.nonce = null;
      }
      clearApprovalTimer();
      const now = Date.now();
      const attemptId = crypto.randomUUID();
      const nonce = crypto.randomUUID();
      const verificationCode = randomApprovalCode();
      threebotApproval = {
        attemptId,
        nonce,
        verificationCode,
        origin,
        status: "pending",
        reason: null,
        startedAt: now,
        endedAt: null,
      };
      await persistApproval();
      scheduleApprovalExpiry();
      broadcastState();
      const approvalUrl = `${origin}/?pair-browser=1#ext=${chrome.runtime.id}&n=${encodeURIComponent(nonce)}&c=${verificationCode}`;
      return { ok: true, attemptId, verificationCode, approvalUrl };
    }
    case "cancelThreebotPairing": {
      if (expireApprovalIfNeeded()) await persistApproval();
      const attemptId = typeof msg.attemptId === "string" ? msg.attemptId : "";
      if (threebotApproval && threebotApproval.attemptId === attemptId && threebotApproval.status === "pending") {
        threebotApproval.status = "cancelled";
        threebotApproval.reason = "user_cancelled";
        threebotApproval.endedAt = Date.now();
        threebotApproval.nonce = null;
        clearApprovalTimer();
        await persistApproval();
        broadcastState();
        return { ok: true };
      }
      return { ok: false, error: "not_pending" };
    }
    case "setEmbedMode": {
      const mode = msg.embedMode;
      if (mode !== "present" && mode !== "absent") {
        return { ok: false, error: "invalid_arguments" };
      }
      if (config.embedMode !== mode) {
        config.embedMode = mode;
        await saveConfig();
        broadcastState();
      }
      return { ok: true, embedMode: config.embedMode };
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
  const tabId = source.tabId;
  const entry = attachedTabs.get(tabId);
  // Our own safeDetach drops the entry before calling chrome.debugger.detach; ignore the
  // echo so a deliberate detach is never mistaken for an external one.
  if (!entry) return;
  if (entry.timer) clearTimeout(entry.timer);
  attachedTabs.delete(tabId);
  updateCdpKeepalive();
  const task = taskByTab(tabId) || (entry.taskId ? tasks[entry.taskId] : null);
  if (!task || task.state === "ended") return;
  if (activeRecordings.has(task.taskId)) {
    await stopRecordingForTask(task.taskId, String(reason || "detached"), { notifyBridge: true });
  }
  const sess = cdpSessions.get(task.taskId);
  if (sess) {
    dropTabFromCdpSession(task.taskId, tabId);
    wsSend({ type: "cdp.detach", taskId: task.taskId, epoch: task.epoch, reason: String(reason || "detached") });
  }
  if (isNoReattachReason(reason)) {
    // NO_REATTACH_REASONS: never re-attach automatically. canceled_by_user is the Chrome
    // infobar cancel (end the task); paused / not_allowed pause automation in human control.
    if (reason === "canceled_by_user") {
      await endTaskLocal(task.taskId, "infobar_cancel", true);
      logEvent("control", `Cancelaste la depuración: tarea de ${task.botSlug} terminada.`);
    } else if (task.state !== "human_control") {
      await closeTaskCdpSession(task.taskId, String(reason), { notifyBridge: true });
      await setTaskControl(task.taskId, "human_control");
      logEvent("control", `Depuración ${reason}: tarea de ${task.botSlug} en control humano.`);
    }
    return;
  }
  if (task.state === "active" || task.state === "standby") {
    await closeTaskCdpSession(task.taskId, String(reason || "detached"), { notifyBridge: true });
  }
});

chrome.debugger.onEvent.addListener(async (source, method, params) => {
  await ready;
  if (typeof source.tabId !== "number") return;
  const tabId = source.tabId;
  const task = taskByTab(tabId);
  if (!task || task.state === "ended") return;
  // Isolated-world overlay button actions ("✓ Listo" / "×"). Page main world cannot see this binding.
  if (method === "Runtime.bindingCalled" && params?.name === OVERLAY_BINDING_NAME) {
    let payload;
    try { payload = JSON.parse(String(params?.payload || "")); } catch { return; }
    if (!payload || payload.taskId !== task.taskId) return;
    if (payload.action === "resume" && task.state === "human_control") {
      await setTaskControl(task.taskId, "standby").catch(() => {
        void pushOverlayStateForTab(task, tabId);
      });
    } else if (payload.action === "stop") {
      await endTaskLocal(task.taskId, "stop", true).catch(() => {
        void pushOverlayStateForTab(task, tabId);
      });
    }
    return;
  }
  if (method === "Page.screencastFrame") {
    const rec = activeRecordings.get(task.taskId);
    const frameSessionId = params?.sessionId;
    if (typeof frameSessionId === "number") {
      cdp.send({ tabId }, "Page.screencastFrameAck", { sessionId: frameSessionId }).catch(() => {});
    }
    if (!rec || rec.stopping || rec.tabId !== tabId || typeof params?.data !== "string") return;
    const now = Date.now();
    const minGap = Math.max(80, Math.floor(1000 / rec.fps) - 20);
    if (now - rec.lastFrameAt < minGap) return;
    rec.lastFrameAt = now;
    const frameMsg = {
      type: "record.frame",
      taskId: task.taskId,
      recordingId: rec.recordingId,
      tabId,
      data: params.data,
      ts: now,
    };
    if (utf8Bytes(JSON.stringify({ v: PROTOCOL_VERSION, ...frameMsg })) <= MAX_CDP_WIRE_BYTES) {
      wsSend(frameMsg);
      noteActivity(tabId);
    }
    return;
  }
  const sess = cdpSessions.get(task.taskId);
  if (!sess) return;
  const sourceSessionId = typeof source.sessionId === "string" && source.sessionId ? source.sessionId : undefined;

  if (method === "Target.attachedToTarget") {
    const childSessionId = typeof params?.sessionId === "string" ? params.sessionId : "";
    if (childSessionId) {
      const parentSessionId = sourceSessionId && sourceSessionId !== childSessionId && sess.childSessions.has(sourceSessionId)
        ? sourceSessionId
        : virtualSessionForTab(tabId);
      sess.childSessions.set(childSessionId, { tabId, parentSessionId });
      // Enable nested OOPIF auto-attach on the child session (best effort).
      cdp.send({ tabId, sessionId: childSessionId }, "Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }).catch(() => {});
      emitCdpEvent(task, method, params || {}, parentSessionId);
      return;
    }
  }
  if (method === "Target.detachedFromTarget") {
    const childSessionId = typeof params?.sessionId === "string" ? params.sessionId : "";
    const known = childSessionId ? sess.childSessions.get(childSessionId) : null;
    if (childSessionId) sess.childSessions.delete(childSessionId);
    const parentSessionId = known?.parentSessionId
      ?? (sourceSessionId && sess.childSessions.has(sourceSessionId) ? sourceSessionId : virtualSessionForTab(tabId));
    emitCdpEvent(task, method, params || {}, parentSessionId);
    return;
  }
  if (method === "Page.javascriptDialogOpening") {
    openDialogTabs.add(tabId);
  } else if (method === "Page.javascriptDialogClosed") {
    openDialogTabs.delete(tabId);
  } else if (method === "Page.frameNavigated" && !sourceSessionId && !params?.frame?.parentId) {
    // ARGUS-10/20: proactively cut shared tasks on cross-origin nav and stop recordings on sensitive domains before forwarding frames.
    openDialogTabs.delete(tabId);
    overlayContexts.delete(tabId);
    const frameUrl = typeof params?.frame?.url === "string" ? params.frame.url : "";
    if (activeRecordings.has(task.taskId) && frameUrl && isSensitiveDomain(frameUrl, config.sensitiveDomains)) {
      await stopRecordingForTask(task.taskId, "sensitive_domain", { notifyBridge: true });
      logEvent("record", "Grabación detenida al navegar a un dominio sensible.");
    }
    if (task.kind === "shared" && task.lockedOrigin && frameUrl) {
      const navOrigin = originOf(frameUrl);
      if (navOrigin !== task.lockedOrigin) {
        await endTaskLocal(task.taskId, "origin_changed", true);
        logEvent("task", `La pestaña compartida cambió de origen: acceso de ${task.botSlug} terminado.`);
        return;
      }
    }
    // Re-sync overlay state into the freshly navigated document's isolated world.
    void pushOverlayStateForTab(task, tabId);
  }
  emitCdpEvent(task, method, params || {}, sourceSessionId ?? virtualSessionForTab(tabId));
});

chrome.tabs.onActivated.addListener(({ tabId }) => {
  if (tabId !== panelTabId) lastNonPanelActiveTabId = tabId;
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
    const sess = cdpSessions.get(task.taskId);
    const announced = Boolean(sess?.tabSessions.get(tabId)?.announced);
    notifyTabDetached(task.taskId, tabId, announced);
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
      await endTaskLocal(task.taskId, "origin_changed", true);
      logEvent("task", `La pestaña compartida cambió de origen: acceso de ${task.botSlug} terminado.`);
      return;
    }
    if (activeRecordings.has(task.taskId) && isSensitiveDomain(changeInfo.url, config.sensitiveDomains)) {
      await stopRecordingForTask(task.taskId, "sensitive_domain", { notifyBridge: true });
      logEvent("record", "Grabación detenida al entrar en un dominio sensible.");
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
  const entry = attachedTabs.get(tabId);
  if (entry?.timer) clearTimeout(entry.timer);
  attachedTabs.delete(tabId);
  updateCdpKeepalive();
  const task = taskByTab(tabId);
  if (!task) return;
  if (task.kind === "shared") {
    await endTaskLocal(task.taskId, "tab_closed", true);
    logEvent("task", `Pestaña compartida cerrada: tarea de ${task.botSlug} terminada.`);
    return;
  }
  const sess = cdpSessions.get(task.taskId);
  const announced = Boolean(sess?.tabSessions.get(tabId)?.announced);
  notifyTabDetached(task.taskId, tabId, announced);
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
  if (alarm.name === WATCHDOG_ALARM) {
    purgeExpiredActivities();
    if (expireApprovalIfNeeded()) {
      await persistApproval();
      broadcastState();
    }
    if (shouldKeepWsConnected()) ensureWsConnection();
  }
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
// v0.9.0 (Ada §2.3): the SW owns the approval attempt. Every bad_* leaves the current
// attempt untouched; only a valid credential from the attempt's own origin approves it.
chrome.runtime.onMessageExternal.addListener((msg, sender, sendResponse) => {
  void (async () => {
    await ready;
    const expectedOrigin = originOfUrl(config.threebotUrl);
    const senderOrigin = sender.origin || originOfUrl(sender.url || "");
    // 1. Exact expected origin only.
    if (!expectedOrigin || senderOrigin !== expectedOrigin) {
      sendResponse({ ok: false, error: "bad_sender" });
      return;
    }
    // 2. Closed message contract.
    if (!msg || msg.type !== "threebot:device-credential" || msg.v !== 1) {
      sendResponse({ ok: false, error: "bad_message" });
      return;
    }
    // TTL: a pending attempt past 10 min expires and loses its nonce before checking.
    if (expireApprovalIfNeeded()) {
      await persistApproval();
      broadcastState();
    }
    // 3. Pending attempt with matching nonce and origin.
    const approval = threebotApproval;
    if (!approval || approval.status !== "pending" || !approval.nonce
      || typeof msg.nonce !== "string" || msg.nonce !== approval.nonce
      || approval.origin !== senderOrigin) {
      sendResponse({ ok: false, error: "bad_nonce" });
      return;
    }
    // 4. Credential format and deviceId binding.
    const credential = typeof msg.credential === "string" ? msg.credential : "";
    const match = /^tbd1\.([0-9a-f]{16})\.[A-Za-z0-9_-]{43}$/.exec(credential);
    if (!match || match[1] !== msg.deviceId) {
      sendResponse({ ok: false, error: "bad_credential" });
      return;
    }
    // 5. TTL double-check (time may have advanced during awaits).
    if (expireApprovalIfNeeded()) {
      await persistApproval();
      broadcastState();
      sendResponse({ ok: false, error: "bad_nonce" });
      return;
    }
    config.threebotCredential = credential;
    config.threebotDeviceId = msg.deviceId;
    config.threebotCredentialOrigin = originOfUrl(config.threebotUrl);
    approval.status = "approved";
    approval.reason = null;
    approval.endedAt = Date.now();
    approval.nonce = null;
    clearApprovalTimer();
    await persistApproval();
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

chrome.permissions?.onRemoved?.addListener(async () => {
  await ready;
  await installThreebotDnrRule();
  broadcastState();
});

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
