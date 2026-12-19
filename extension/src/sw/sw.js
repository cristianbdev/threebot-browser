// Service Worker — source of truth for leases, local tabGroups isolation, scoped chrome.debugger, and WSS.
// Phase 0 G1/G2 verification harness (zero external dependencies).

const PROTOCOL_VERSION = 1;
const DEFAULT_BRIDGE_WSS = "wss://cristianbdev-hp.tail3c914c.ts.net:10007/ws";
const DEFAULT_THREEBOT_URL = "https://cristianbdev-hp.tail3c914c.ts.net:10005/";
const CLIENT_KEEPALIVE_MS = 20_000;
const WATCHDOG_ALARM = "threebot-browser-watchdog";
const LEASE_IDLE_TTL_MS = 10 * 60 * 1000;

const BLOCKED_SCHEMES = new Set([
  "chrome:",
  "chrome-extension:",
  "brave:",
  "edge:",
  "vivaldi:",
  "opera:",
  "about:",
  "file:",
  "view-source:",
  "devtools:",
  "javascript:",
  "data:",
]);

const GROUP_COLORS = ["purple", "blue", "cyan", "green", "orange", "pink", "yellow", "red", "grey"];

// In-memory state rehydrated from chrome.storage.local (pairing/settings) & chrome.storage.session (leases).
let config = {
  bridgeWssUrl: DEFAULT_BRIDGE_WSS,
  threebotUrl: DEFAULT_THREEBOT_URL,
  deviceId: null,
  token: null,
  deviceName: "Brave-Lenovo",
  blockedDomains: [],
  theme: "auto",
  selectedBot: "bolt",
};

/** @type {Record<string, any>} */
let leases = {}; // keyed by leaseId
let attachedTabIds = new Set();

let ws = null;
let wsState = "idle_disconnected"; // idle_disconnected | connecting | connected | reconnecting | revoked | incompatible | error
let wsError = null;
let wsReconnectAttempt = 0;
let wsReconnectTimer = null;
let wsKeepaliveTimer = null;
let wsLastRttMs = null;
let wsConnectCount = 0;

/** @type {Set<chrome.runtime.Port>} */
const panelPorts = new Set();
const recentEvents = [];

function logEvent(kind, message, meta = {}) {
  const entry = { ts: new Date().toISOString(), kind, message, ...meta };
  recentEvents.unshift(entry);
  if (recentEvents.length > 30) recentEvents.pop();
  broadcastState();
}

function isBlockedUrl(rawUrl, blockedDomains = []) {
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    return { blocked: true, reason: "invalid_url", scheme: true };
  }
  const proto = u.protocol.toLowerCase();
  if (BLOCKED_SCHEMES.has(proto) || (proto !== "http:" && proto !== "https:")) {
    return { blocked: true, reason: `scheme:${proto}`, scheme: true };
  }
  const host = u.hostname.toLowerCase();
  for (const raw of blockedDomains) {
    const d = String(raw || "").trim().toLowerCase().replace(/^\.+/, "");
    if (!d) continue;
    if (host === d || host.endsWith(`.${d}`)) {
      return { blocked: true, reason: `domain:${d}`, scheme: false };
    }
  }
  return { blocked: false, origin: u.origin, host };
}

function colorForBot(botSlug) {
  let hash = 0;
  for (let i = 0; i < botSlug.length; i++) {
    hash = (hash * 31 + botSlug.charCodeAt(i)) >>> 0;
  }
  return GROUP_COLORS[hash % GROUP_COLORS.length];
}

function groupTitleFor(botSlug, state, mode) {
  const name = botSlug.slice(0, 18);
  if (state === "human_control" || state === "paused_offline") return `${name} · pausado`;
  return mode === "act" ? `${name} · actúa` : `${name} · lee`;
}

function activeLeasesList() {
  return Object.values(leases).filter((l) => l.state !== "revoked" && l.state !== "expired");
}

function hasLiveLease() {
  return activeLeasesList().length > 0;
}

function shouldKeepWsConnected() {
  return Boolean(config.deviceId && config.token) && (panelPorts.size > 0 || hasLiveLease());
}

async function saveConfig() {
  await chrome.storage.local.set({ tbConfig: config });
}

async function saveLeases() {
  await chrome.storage.session.set({ tbLeases: leases });
  await updateActionBadge();
}

async function loadState() {
  const [loc, sess] = await Promise.all([
    chrome.storage.local.get("tbConfig"),
    chrome.storage.session.get("tbLeases"),
  ]);
  if (loc.tbConfig) {
    config = { ...config, ...loc.tbConfig };
  }
  if (sess.tbLeases) {
    leases = sess.tbLeases;
  }
  await cleanupOrphanDebuggers();
  await updateActionBadge();
}

async function cleanupOrphanDebuggers() {
  try {
    const targets = await chrome.debugger.getTargets();
    const allowedTabs = new Set();
    for (const l of activeLeasesList()) {
      if (l.state === "bot_active") {
        for (const t of l.tabs || []) allowedTabs.add(t.tabId);
      }
    }
    for (const tgt of targets) {
      if (tgt.attached && typeof tgt.tabId === "number" && !allowedTabs.has(tgt.tabId)) {
        await detachTabSafe(tgt.tabId, "orphan_cleanup");
      }
    }
  } catch {
    // ignore
  }
}

async function updateActionBadge() {
  const active = activeLeasesList();
  let text = "";
  let color = "#475569";
  if (wsState === "revoked" || wsState === "error" || wsState === "incompatible" || active.some((l) => l.state === "paused_offline")) {
    text = "!";
    color = "#dc2626";
  } else if (active.some((l) => l.mode === "act" && l.state === "bot_active")) {
    text = "A";
    color = "#d97706";
  } else if (active.some((l) => l.state === "bot_active" || l.state === "human_control")) {
    text = "R";
    color = "#2563eb";
  }
  try {
    await chrome.action.setBadgeText({ text });
    if (text) await chrome.action.setBadgeBackgroundColor({ color });
    const title = active.length
      ? `Threebot Browser · ${active.length} acceso(s) activo(s)`
      : "Threebot Browser · Sin compartir";
    await chrome.action.setTitle({ title });
  } catch {
    // ignore
  }
}

function getPublicState() {
  return {
    paired: Boolean(config.deviceId && config.token),
    deviceId: config.deviceId,
    deviceName: config.deviceName,
    bridgeWssUrl: config.bridgeWssUrl,
    threebotUrl: config.threebotUrl,
    blockedDomains: config.blockedDomains,
    theme: config.theme,
    selectedBot: config.selectedBot,
    wsState,
    wsError,
    wsLastRttMs,
    wsConnectCount,
    wsReconnectAttempt,
    leases: activeLeasesList(),
    attachedTabIds: [...attachedTabIds],
    recentEvents: recentEvents.slice(0, 12),
  };
}

function broadcastState() {
  const payload = { type: "state", state: getPublicState() };
  for (const port of panelPorts) {
    try {
      port.postMessage(payload);
    } catch {
      panelPorts.delete(port);
    }
  }
}

function clearWsTimers() {
  if (wsKeepaliveTimer) {
    clearInterval(wsKeepaliveTimer);
    wsKeepaliveTimer = null;
  }
  if (wsReconnectTimer) {
    clearTimeout(wsReconnectTimer);
    wsReconnectTimer = null;
  }
}

function wsSend(msg) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ v: PROTOCOL_VERSION, ...msg }));
    return true;
  }
  return false;
}

function disconnectWsPolicy() {
  clearWsTimers();
  if (ws) {
    const old = ws;
    ws = null;
    try {
      old.close(1000, "idle_policy");
    } catch {
      // ignore
    }
  }
  wsState = "idle_disconnected";
  wsError = null;
  updateActionBadge();
  broadcastState();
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

  try {
    const sock = new WebSocket(config.bridgeWssUrl);
    ws = sock;

    sock.addEventListener("open", () => {
      if (ws !== sock) return;
      wsConnectCount += 1;
      wsReconnectAttempt = 0;
      const summaryLeases = activeLeasesList().map((l) => ({
        leaseId: l.leaseId,
        botSlug: l.botSlug,
        groupId: l.groupId,
        state: l.state,
        mode: l.mode,
        epoch: l.epoch,
      }));
      wsSend({
        type: "hello",
        protocol: PROTOCOL_VERSION,
        deviceId: config.deviceId,
        token: config.token,
        extVersion: chrome.runtime.getManifest().version,
        leases: summaryLeases,
      });
      wsKeepaliveTimer = setInterval(() => {
        wsSend({ type: "ping", t: Date.now() });
      }, CLIENT_KEEPALIVE_MS);
    });

    sock.addEventListener("message", async (ev) => {
      if (ws !== sock) return;
      let msg;
      try {
        msg = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (msg.type === "welcome") {
        wsState = "connected";
        wsError = null;
        if (msg.threebotUrl && typeof msg.threebotUrl === "string") {
          config.threebotUrl = msg.threebotUrl;
          await saveConfig();
        }
        // Reconcile offline-paused leases with server response
        for (const l of activeLeasesList()) {
          if (l.state === "paused_offline") {
            l.state = l.stateBeforeOffline || "human_control";
            delete l.stateBeforeOffline;
          }
        }
        await saveLeases();
        logEvent("ws", "Conectado al bridge (hello verificado)", { connects: wsConnectCount });
        updateActionBadge();
        broadcastState();
      } else if (msg.type === "ping") {
        wsSend({ type: "pong", t: msg.t });
      } else if (msg.type === "pong") {
        if (typeof msg.t === "number") {
          wsLastRttMs = Math.max(0, Date.now() - msg.t);
          broadcastState();
        }
      } else if (msg.type === "lease" && msg.lease) {
        const local = leases[msg.lease.leaseId];
        if (local && local.state !== "revoked") {
          local.expiresAt = msg.lease.expiresAt;
          await saveLeases();
          broadcastState();
        }
      } else if (msg.type === "lease.expired" && msg.leaseId) {
        const local = leases[msg.leaseId];
        if (local && local.state !== "revoked") {
          await revokeLeaseLocal(msg.leaseId, "expired", false);
          logEvent("lease", `Acceso de ${local.botSlug} caducado. Comparte de nuevo.`);
        }
      }
    });

    sock.addEventListener("close", async (ev) => {
      if (ws !== sock) return;
      clearWsTimers();
      ws = null;

      if (ev.code === 4403) {
        wsState = "revoked";
        wsError = "Dispositivo revocado o extensión no autorizada. Vuelve a vincular.";
        logEvent("error", wsError);
        updateActionBadge();
        broadcastState();
        return;
      }
      if (ev.code === 4426) {
        wsState = "incompatible";
        wsError = "Versiones incompatibles entre extensión y bridge.";
        logEvent("error", wsError);
        updateActionBadge();
        broadcastState();
        return;
      }

      // Mark active leases paused_offline while disconnected
      let pausedAny = false;
      for (const l of activeLeasesList()) {
        if (l.state === "bot_active" || l.state === "human_control") {
          l.stateBeforeOffline = l.state;
          l.state = "paused_offline";
          pausedAny = true;
          await updateGroupTitleSafe(l);
        }
      }
      if (pausedAny) await saveLeases();

      if (!shouldKeepWsConnected()) {
        wsState = "idle_disconnected";
        updateActionBadge();
        broadcastState();
        return;
      }

      wsReconnectAttempt += 1;
      wsState = "reconnecting";
      const base = Math.min(30_000, 1000 * Math.pow(2, Math.min(5, wsReconnectAttempt - 1)));
      const delay = Math.round(base * (0.8 + Math.random() * 0.4));
      wsError = `Reconectando en ${Math.ceil(delay / 1000)} s… (código ${ev.code})`;
      updateActionBadge();
      broadcastState();
      wsReconnectTimer = setTimeout(() => ensureWsConnection(), delay);
    });

    sock.addEventListener("error", () => {
      // close event handles reconnect
    });
  } catch (err) {
    wsState = "error";
    wsError = String(err?.message || err);
    updateActionBadge();
    broadcastState();
  }
}

async function pairWithBridge({ bridgeWssUrl, code, deviceName }) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };
    let sock;
    try {
      sock = new WebSocket(bridgeWssUrl);
    } catch (err) {
      finish({ ok: false, error: `URL inválida: ${err?.message || err}` });
      return;
    }
    const timer = setTimeout(() => {
      try { sock.close(); } catch {}
      finish({ ok: false, error: "No se puede conectar al bridge (timeout)." });
    }, 8000);

    sock.addEventListener("open", () => {
      sock.send(
        JSON.stringify({
          v: PROTOCOL_VERSION,
          type: "pair",
          code,
          deviceName: deviceName || "Brave-Lenovo",
          extVersion: chrome.runtime.getManifest().version,
        }),
      );
    });

    sock.addEventListener("message", async (ev) => {
      let msg;
      try {
        msg = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (msg.type === "paired" && msg.deviceId && msg.token) {
        clearTimeout(timer);
        config.bridgeWssUrl = bridgeWssUrl;
        config.deviceId = msg.deviceId;
        config.token = msg.token;
        config.deviceName = deviceName || "Brave-Lenovo";
        if (msg.threebotUrl) config.threebotUrl = msg.threebotUrl;
        await saveConfig();
        try { sock.close(1000, "paired"); } catch {}
        logEvent("pair", `Dispositivo conectado (${msg.deviceId})`);
        ensureWsConnection(true);
        finish({ ok: true, deviceId: msg.deviceId, threebotUrl: config.threebotUrl });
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

async function attachTabSafe(tabId) {
  if (attachedTabIds.has(tabId)) return { ok: true, already: true };
  const t0 = performance.now();
  try {
    await chrome.debugger.attach({ tabId }, "1.3");
    attachedTabIds.add(tabId);
    return { ok: true, ms: Math.round(performance.now() - t0) };
  } catch (err) {
    const msg = String(err?.message || err);
    const busy = /Another debugger|already attached/i.test(msg);
    return {
      ok: false,
      code: busy ? "debugger_unavailable" : "attach_failed",
      message: busy
        ? "No se puede controlar esta pestaña: DevTools u otra extensión podría estar usándola. Ciérralo y reintenta."
        : msg,
    };
  }
}

async function detachTabSafe(tabId, reason) {
  const t0 = performance.now();
  try {
    await chrome.debugger.detach({ tabId });
  } catch {
    // already detached or tab closed
  }
  attachedTabIds.delete(tabId);
  return Math.round(performance.now() - t0);
}

async function updateGroupTitleSafe(lease) {
  try {
    await chrome.tabGroups.update(lease.groupId, {
      title: groupTitleFor(lease.botSlug, lease.state, lease.mode),
      color: colorForBot(lease.botSlug),
    });
  } catch {
    // group may be closed
  }
}

async function shareCurrentTab({ botSlug, mode = "read", createNewTab = false }) {
  let tab;
  if (createNewTab) {
    tab = await chrome.tabs.create({ url: "https://example.com", active: true });
  } else {
    const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    tab = active;
  }
  if (!tab || typeof tab.id !== "number") {
    return { ok: false, error: "No se encontró ninguna pestaña activa." };
  }

  const check = isBlockedUrl(tab.url || "", config.blockedDomains);
  if (check.blocked) {
    const msg = check.scheme
      ? "Esta página del sistema está bloqueada; el Bot no puede acceder."
      : `Esta página (${check.reason}) está bloqueada en tus ajustes.`;
    logEvent("policy", msg);
    return { ok: false, error: msg };
  }

  // Reuse existing active lease for this bot if present
  let existing = activeLeasesList().find((l) => l.botSlug === botSlug);
  let groupId;
  try {
    if (existing) {
      groupId = await chrome.tabs.group({ groupId: existing.groupId, tabIds: [tab.id] });
    } else {
      groupId = await chrome.tabs.group({ tabIds: [tab.id] });
    }
  } catch (err) {
    return { ok: false, error: `No se pudo agrupar la pestaña: ${err?.message || err}` };
  }

  const attachRes = await attachTabSafe(tab.id);
  if (!attachRes.ok) {
    // Ungroup if we just created a brand new group and attach failed
    if (!existing) {
      try { await chrome.tabs.ungroup([tab.id]); } catch {}
    }
    logEvent("error", attachRes.message);
    return { ok: false, error: attachRes.message };
  }

  const tabEntry = {
    tabId: tab.id,
    origin: check.origin,
    titleUntrusted: String(tab.title || "").replace(/[\r\n\t]+/g, " ").trim().slice(0, 80),
  };

  let lease;
  if (existing) {
    existing.epoch += 1;
    existing.mode = mode;
    existing.state = "bot_active";
    if (mode === "act" && check.origin && !existing.approvedOrigins.includes(check.origin)) {
      existing.approvedOrigins.push(check.origin);
    }
    if (!existing.tabs.some((t) => t.tabId === tab.id)) {
      existing.tabs.push(tabEntry);
    }
    lease = existing;
    wsSend({
      type: "lease.update",
      leaseId: lease.leaseId,
      state: lease.state,
      mode: lease.mode,
      epoch: lease.epoch,
      approvedOrigins: lease.approvedOrigins,
      tabs: lease.tabs,
    });
  } else {
    const leaseId = `local_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    lease = {
      leaseId,
      botSlug,
      groupId,
      state: "bot_active",
      mode,
      epoch: 1,
      approvedOrigins: mode === "act" && check.origin ? [check.origin] : [],
      tabs: [tabEntry],
      createdAt: Date.now(),
      expiresAt: Date.now() + LEASE_IDLE_TTL_MS,
    };
    leases[leaseId] = lease;
    if (ws && ws.readyState === WebSocket.OPEN) {
      wsSend({
        type: "lease.grant",
        botSlug,
        groupId,
        mode,
        tabs: lease.tabs,
      });
    }
  }

  await updateGroupTitleSafe(lease);
  await saveLeases();
  ensureWsConnection();
  logEvent("lease", `Pestaña compartida con ${botSlug} (${mode === "act" ? "actúa" : "lee"}, attach ${attachRes.ms ?? 0} ms)`, {
    origin: check.origin,
    groupId,
  });
  return { ok: true, lease, attachMs: attachRes.ms ?? 0 };
}

async function setLeaseControl(leaseId, targetState) {
  const lease = leases[leaseId];
  if (!lease || lease.state === "revoked" || lease.state === "expired") return { ok: false, error: "Sin acceso activo." };

  const t0 = performance.now();
  lease.epoch += 1;

  if (targetState === "human_control") {
    lease.state = "human_control";
    for (const tb of lease.tabs) {
      await detachTabSafe(tb.tabId, "take_over");
    }
  } else if (targetState === "bot_active") {
    for (const tb of lease.tabs) {
      const r = await attachTabSafe(tb.tabId);
      if (!r.ok) {
        logEvent("error", r.message);
        return { ok: false, error: r.message };
      }
    }
    lease.state = "bot_active";
  }

  await updateGroupTitleSafe(lease);
  await saveLeases();
  wsSend({
    type: "lease.update",
    leaseId: lease.leaseId,
    state: lease.state,
    mode: lease.mode,
    epoch: lease.epoch,
    reason: targetState,
  });
  const ms = Math.round(performance.now() - t0);
  logEvent("control", targetState === "human_control" ? `Tienes el control (${ms} ms, detach local)` : `Control devuelto a ${lease.botSlug} (${ms} ms)`);
  return { ok: true, ms };
}

async function upgradeLeaseMode(leaseId, mode, approveOrigin) {
  const lease = leases[leaseId];
  if (!lease || lease.state === "revoked" || lease.state === "expired") return { ok: false, error: "Sin acceso activo." };
  lease.epoch += 1;
  lease.mode = mode;
  if (mode === "act" && approveOrigin && !lease.approvedOrigins.includes(approveOrigin)) {
    lease.approvedOrigins.push(approveOrigin);
  }
  await updateGroupTitleSafe(lease);
  await saveLeases();
  wsSend({
    type: "lease.update",
    leaseId: lease.leaseId,
    state: lease.state,
    mode: lease.mode,
    epoch: lease.epoch,
    approvedOrigins: lease.approvedOrigins,
    reason: "mode_change",
  });
  logEvent("lease", mode === "act" ? `${lease.botSlug} ahora puede actuar en ${approveOrigin || "orígenes aprobados"}` : `${lease.botSlug} reducido a solo lectura`);
  return { ok: true, lease };
}

async function revokeLeaseLocal(leaseId, finalState = "revoked", notifyBridge = true) {
  const lease = leases[leaseId];
  if (!lease) return { ok: false, ms: 0 };
  const t0 = performance.now();
  lease.state = finalState;
  lease.epoch += 1;

  for (const tb of lease.tabs || []) {
    await detachTabSafe(tb.tabId, finalState);
  }
  await saveLeases();
  if (notifyBridge) {
    wsSend({
      type: "lease.update",
      leaseId: lease.leaseId,
      state: finalState,
      epoch: lease.epoch,
      reason: "user_stop",
    });
  }
  const ms = Math.round(performance.now() - t0);
  if (!shouldKeepWsConnected()) disconnectWsPolicy();
  return { ok: true, ms };
}

async function stopAll(source = "button") {
  const t0 = performance.now();
  const active = activeLeasesList();
  for (const l of active) {
    await revokeLeaseLocal(l.leaseId, "revoked", true);
  }
  // Extra belt-and-suspenders: detach anything still attached
  await cleanupOrphanDebuggers();
  const ms = Math.round(performance.now() - t0);
  logEvent("stop", `Todos los accesos al navegador detenidos (${source}, ${ms} ms, offline-safe)`, { count: active.length, ms });
  return { ok: true, count: active.length, ms };
}

async function runPhase0AxTreeTest(leaseId) {
  const lease = leases[leaseId];
  if (!lease || lease.state !== "bot_active" || !lease.tabs?.length) {
    return { ok: false, error: "Necesitas una pestaña compartida en estado activo para probar CDP." };
  }
  const tabId = lease.tabs[0].tabId;
  const t0 = performance.now();
  try {
    const res = await chrome.debugger.sendCommand({ tabId }, "Accessibility.getFullAXTree", { depth: 3 });
    const ms = Math.round(performance.now() - t0);
    const nodeCount = Array.isArray(res?.nodes) ? res.nodes.length : 0;
    logEvent("cdp", `AXTree OK en tab ${tabId}: ${nodeCount} nodos (${ms} ms, sin Runtime.evaluate)`);
    return { ok: true, tabId, nodeCount, ms };
  } catch (err) {
    const msg = String(err?.message || err);
    logEvent("error", `AXTree falló: ${msg}`);
    return { ok: false, error: msg };
  }
}

// Enforce hard local isolation on tab drag-out or navigation to blocked URL
chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  for (const lease of activeLeasesList()) {
    const idx = lease.tabs.findIndex((t) => t.tabId === tabId);
    if (idx === -1) continue;

    // 1. Tab dragged OUT of leased group -> immediate local detach!
    if (changeInfo.groupId !== undefined && changeInfo.groupId !== lease.groupId) {
      const ms = await detachTabSafe(tabId, "dragged_out_of_group");
      lease.tabs.splice(idx, 1);
      lease.epoch += 1;
      if (lease.tabs.length === 0) {
        await revokeLeaseLocal(lease.leaseId, "revoked", true);
        logEvent("isolation", `Pestaña sacada del grupo → acceso de ${lease.botSlug} detenido (detach ${ms} ms)`);
      } else {
        await saveLeases();
        wsSend({
          type: "lease.update",
          leaseId: lease.leaseId,
          state: lease.state,
          epoch: lease.epoch,
          tabs: lease.tabs,
          reason: "tab_removed_from_group",
        });
        logEvent("isolation", `Esta pestaña ya no está compartida con ${lease.botSlug} (detach ${ms} ms)`);
      }
      return;
    }

    // 2. Tab navigated to blocked URL -> detach & reject
    if (changeInfo.url) {
      const check = isBlockedUrl(changeInfo.url, config.blockedDomains);
      if (check.blocked) {
        const ms = await detachTabSafe(tabId, "url_blocked");
        logEvent("policy", `Navegación a página bloqueada (${check.reason}) → detach inmediato (${ms} ms)`);
      } else {
        lease.tabs[idx].origin = check.origin;
        if (lease.mode === "act" && !lease.approvedOrigins.includes(check.origin)) {
          logEvent("policy", `Nuevo origen ${check.origin} fuera de orígenes aprobados para act (solo lectura hasta aprobación).`);
        }
        await saveLeases();
      }
    }
  }
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  attachedTabIds.delete(tabId);
  for (const lease of activeLeasesList()) {
    const idx = lease.tabs.findIndex((t) => t.tabId === tabId);
    if (idx === -1) continue;
    lease.tabs.splice(idx, 1);
    lease.epoch += 1;
    if (lease.tabs.length === 0) {
      await revokeLeaseLocal(lease.leaseId, "revoked", true);
      logEvent("lease", `Pestaña cerrada → acceso de ${lease.botSlug} detenido.`);
    } else {
      await saveLeases();
    }
  }
});

chrome.debugger.onDetach.addListener(async (source, reason) => {
  if (typeof source.tabId === "number") {
    attachedTabIds.delete(source.tabId);
    if (reason === "canceled_by_user") {
      // User clicked "Cancel" on Chrome/Brave's native debugging banner -> immediate Take over!
      for (const lease of activeLeasesList()) {
        if (lease.tabs.some((t) => t.tabId === source.tabId) && lease.state === "bot_active") {
          await setLeaseControl(lease.leaseId, "human_control");
          logEvent("control", "Banner de depuración cancelado por usuario → control humano activado.");
        }
      }
    }
  }
});

chrome.commands.onCommand.addListener(async (command) => {
  if (command === "stop-all") {
    await stopAll("shortcut");
  }
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === WATCHDOG_ALARM && shouldKeepWsConnected()) {
    ensureWsConnection();
  }
});

chrome.idle.onStateChanged.addListener((newState) => {
  if (newState === "active" && shouldKeepWsConnected()) {
    logEvent("ws", "Equipo reanudado (idle → active), verificando conexión…");
    ensureWsConnection();
  }
});

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "panel") return;
  panelPorts.add(port);
  ensureWsConnection();
  port.postMessage({ type: "state", state: getPublicState() });
  port.onDisconnect.addListener(() => {
    panelPorts.delete(port);
    if (!shouldKeepWsConnected()) {
      disconnectWsPolicy();
    }
  });
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    switch (msg?.type) {
      case "getState":
        return { ok: true, state: getPublicState() };
      case "pair":
        return await pairWithBridge(msg);
      case "forgetPairing":
        await stopAll("forget_pairing");
        config.deviceId = null;
        config.token = null;
        await saveConfig();
        disconnectWsPolicy();
        logEvent("pair", "Vinculación local olvidada.");
        return { ok: true };
      case "updateSettings":
        if (typeof msg.selectedBot === "string") config.selectedBot = msg.selectedBot;
        if (typeof msg.theme === "string") config.theme = msg.theme;
        if (typeof msg.threebotUrl === "string" && msg.threebotUrl.startsWith("https://")) config.threebotUrl = msg.threebotUrl;
        if (Array.isArray(msg.blockedDomains)) config.blockedDomains = msg.blockedDomains;
        await saveConfig();
        broadcastState();
        return { ok: true };
      case "shareCurrentTab":
        return await shareCurrentTab({ botSlug: msg.botSlug || config.selectedBot, mode: msg.mode || "read", createNewTab: Boolean(msg.createNewTab) });
      case "takeOver":
        return await setLeaseControl(msg.leaseId, "human_control");
      case "handBack":
        return await setLeaseControl(msg.leaseId, "bot_active");
      case "upgradeMode":
        return await upgradeLeaseMode(msg.leaseId, msg.mode, msg.approveOrigin);
      case "stopLease": {
        const r = await revokeLeaseLocal(msg.leaseId, "revoked", true);
        logEvent("stop", `Acceso al navegador detenido (${r.ms} ms, offline-safe)`);
        return r;
      }
      case "stopAll":
        return await stopAll("panel_button");
      case "pingBridge":
        if (wsSend({ type: "ping", t: Date.now() })) return { ok: true };
        ensureWsConnection(true);
        return { ok: false, error: "WebSocket no conectado aún; reconectando…" };
      case "testAxTree":
        return await runPhase0AxTreeTest(msg.leaseId);
      case "getCurrentTabOrigin": {
        const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        if (!active?.url) return { ok: false };
        const check = isBlockedUrl(active.url, config.blockedDomains);
        return { ok: !check.blocked, origin: check.origin || "", title: active.title || "", blockedReason: check.reason || null };
      }
      default:
        return { ok: false, error: "unknown_message" };
    }
  })()
    .then(sendResponse)
    .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }));
  return true;
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true }).catch(() => {});
  chrome.alarms.create(WATCHDOG_ALARM, { periodInMinutes: 0.5 });
});

chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true }).catch(() => {});
chrome.alarms.create(WATCHDOG_ALARM, { periodInMinutes: 0.5 });
loadState().then(() => {
  if (shouldKeepWsConnected()) ensureWsConnection();
});
