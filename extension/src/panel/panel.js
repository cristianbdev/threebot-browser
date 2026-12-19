// Side Panel UI controller — rehydrates from Service Worker, never recreates iframe on control Bot switch.

const els = {
  toggle: document.getElementById("strip-toggle"),
  dot: document.getElementById("conn-dot"),
  stripLabel: document.getElementById("strip-label"),
  btnPrimary: document.getElementById("btn-primary"),
  btnStop: document.getElementById("btn-stop"),
  livePolite: document.getElementById("live-polite"),
  liveAlert: document.getElementById("live-alert"),
  drawer: document.getElementById("control-drawer"),
  sectionPair: document.getElementById("section-pair"),
  pairUrl: document.getElementById("pair-url"),
  pairCode: document.getElementById("pair-code"),
  pairName: document.getElementById("pair-name"),
  btnPair: document.getElementById("btn-pair"),
  pairFeedback: document.getElementById("pair-feedback"),
  botSelect: document.getElementById("bot-select"),
  btnShareRead: document.getElementById("btn-share-read"),
  btnNewGroup: document.getElementById("btn-new-group"),
  btnOpenChat: document.getElementById("btn-open-chat"),
  btnAllowAct: document.getElementById("btn-allow-act"),
  btnDowngradeRead: document.getElementById("btn-downgrade-read"),
  leaseDetail: document.getElementById("lease-detail"),
  btnStopAll: document.getElementById("btn-stop-all"),
  sectionConsent: document.getElementById("section-consent"),
  consentTitle: document.getElementById("consent-title"),
  consentBody: document.getElementById("consent-body"),
  btnConsentCancel: document.getElementById("btn-consent-cancel"),
  btnConsentOk: document.getElementById("btn-consent-ok"),
  diagMetrics: document.getElementById("diag-metrics"),
  btnTestAx: document.getElementById("btn-test-ax"),
  btnPing: document.getElementById("btn-ping"),
  btnReloadFrame: document.getElementById("btn-reload-frame"),
  linkOpenThreebot: document.getElementById("link-open-threebot"),
  eventLog: document.getElementById("event-log"),
  themeSelect: document.getElementById("theme-select"),
  blockedDomains: document.getElementById("blocked-domains"),
  btnSaveSettings: document.getElementById("btn-save-settings"),
  btnForget: document.getElementById("btn-forget"),
  frameStatus: document.getElementById("frame-status"),
  frame: document.getElementById("threebot-frame"),
};

let currentState = null;
let frameLoadedOnce = false;
let pendingConsent = null;
let lastPoliteText = "";

function send(msg) {
  return chrome.runtime.sendMessage(msg);
}

function announcePolite(text) {
  if (!text || text === lastPoliteText) return;
  lastPoliteText = text;
  els.livePolite.textContent = text;
}

function showAlert(text) {
  if (!text) {
    els.liveAlert.hidden = true;
    els.liveAlert.textContent = "";
    return;
  }
  els.liveAlert.textContent = text;
  els.liveAlert.hidden = false;
}

function setDrawerOpen(open) {
  els.drawer.hidden = !open;
  els.toggle.setAttribute("aria-expanded", String(open));
  if (!open) {
    els.sectionConsent.hidden = true;
    pendingConsent = null;
    els.toggle.focus();
  }
  renderMetrics();
}

function selectedBotLease(state) {
  if (!state) return null;
  return state.leases.find((l) => l.botSlug === state.selectedBot) || state.leases[0] || null;
}

function renderMetrics() {
  const frameRect = els.frame.getBoundingClientRect();
  const darkMedia = window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  const rows = [
    ["Ancho panel (CSS px)", `${Math.round(window.innerWidth)} × ${Math.round(window.innerHeight)} (DPR ${window.devicePixelRatio})`],
    ["Altura útil iframe", `${Math.round(frameRect.height)} px`],
    ["Tema sistema / franja", `${darkMedia} / ${currentState?.theme ?? "auto"}`],
    ["Bridge WSS", `${currentState?.wsState ?? "?"}${currentState?.wsLastRttMs != null ? ` (${currentState.wsLastRttMs} ms)` : ""}`],
    ["Conexiones / reconex.", `${currentState?.wsConnectCount ?? 0} / ${currentState?.wsReconnectAttempt ?? 0}`],
    ["Debugger attached", `${currentState?.attachedTabIds?.length ?? 0} tab(s)`],
  ];
  els.diagMetrics.innerHTML = rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("");
}

function render(state) {
  currentState = state;
  document.body.dataset.theme = state.theme || "auto";
  els.themeSelect.value = state.theme || "auto";
  els.botSelect.value = state.selectedBot || "bolt";
  els.btnOpenChat.textContent = `Abrir chat de ${state.selectedBot}`;
  els.pairUrl.value = els.pairUrl.value || state.bridgeWssUrl;
  els.pairName.value = els.pairName.value || state.deviceName;
  if (document.activeElement !== els.blockedDomains) {
    els.blockedDomains.value = (state.blockedDomains || []).join("\n");
  }
  els.linkOpenThreebot.href = state.threebotUrl;

  // Initial iframe load (only once — never reload when switching control Bot!)
  if (!frameLoadedOnce && state.threebotUrl) {
    frameLoadedOnce = true;
    els.frameStatus.textContent = "Abriendo Threebot…";
    els.frameStatus.hidden = false;
    els.frame.src = state.threebotUrl;
  }

  // Pairing visibility
  els.sectionPair.hidden = state.paired;

  // Connection dot
  els.dot.className = "dot " + (
    state.wsState === "connected"
      ? "dot-ok"
      : state.wsState === "reconnecting" || state.wsState === "connecting"
        ? "dot-warn"
        : state.wsState === "revoked" || state.wsState === "error" || state.wsState === "incompatible"
          ? "dot-err"
          : "dot-idle"
  );

  const lease = selectedBotLease(state);
  if (!lease) {
    const label = !state.paired
      ? "Navegador · Sin vincular"
      : state.wsState === "reconnecting"
        ? "Navegador · Reconectando"
        : "Navegador · Sin compartir";
    els.stripLabel.textContent = label;
    els.btnPrimary.textContent = state.paired ? "Compartir" : "Vincular";
    els.btnPrimary.dataset.action = state.paired ? "share" : "open-pair";
    els.btnStop.hidden = true;
    els.btnAllowAct.hidden = true;
    els.btnDowngradeRead.hidden = true;
    els.leaseDetail.hidden = true;
  } else {
    const modeText =
      lease.state === "human_control"
        ? "Tienes el control"
        : lease.state === "paused_offline"
          ? "Sin conexión"
          : lease.mode === "act"
            ? "Actúa"
            : "Lee";
    els.stripLabel.textContent = `Navegador · ${lease.botSlug}: ${modeText}`;
    els.btnPrimary.textContent = lease.state === "human_control" ? "Devolver" : "Pausar";
    els.btnPrimary.dataset.action = lease.state === "human_control" ? "handback" : "takeover";
    els.btnStop.hidden = false;

    els.btnAllowAct.hidden = lease.mode === "act";
    els.btnDowngradeRead.hidden = lease.mode !== "act";

    const minsLeft = lease.expiresAt ? Math.max(0, Math.ceil((lease.expiresAt - Date.now()) / 60000)) : null;
    els.leaseDetail.hidden = false;
    els.leaseDetail.textContent =
      `Bot: ${lease.botSlug} · Grupo #${lease.groupId} (${lease.tabs.length} pestaña/s) · Modo: ${lease.mode}` +
      (lease.approvedOrigins?.length ? ` · Orígenes act: ${lease.approvedOrigins.join(", ")}` : "") +
      (minsLeft !== null ? ` · Expira ~${minsLeft} min` : "");

    announcePolite(`Navegador ${lease.botSlug}: ${modeText}`);
  }

  if (state.wsError && (state.wsState === "revoked" || state.wsState === "error" || state.wsState === "incompatible")) {
    showAlert(state.wsError);
  } else {
    showAlert("");
  }

  // Recent event log
  els.eventLog.innerHTML = (state.recentEvents || [])
    .map((e) => `<li><strong>${e.ts.slice(11, 19)}</strong> [${e.kind}] ${escapeHtml(e.message)}</li>`)
    .join("");

  renderMetrics();
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// Persistent port tells SW that panel is open (minimal connection policy)
const port = chrome.runtime.connect({ name: "panel" });
port.onMessage.addListener((msg) => {
  if (msg?.type === "state") render(msg.state);
});

els.frame.addEventListener("load", () => {
  els.frameStatus.hidden = true;
  renderMetrics();
});

els.toggle.addEventListener("click", () => setDrawerOpen(els.drawer.hidden));

document.addEventListener("keydown", (ev) => {
  if (ev.key === "Escape" && !els.drawer.hidden) {
    ev.preventDefault();
    setDrawerOpen(false);
  }
});

els.btnPrimary.addEventListener("click", async () => {
  const action = els.btnPrimary.dataset.action;
  const lease = selectedBotLease(currentState);
  if (action === "open-pair") {
    setDrawerOpen(true);
    els.pairCode.focus();
  } else if (action === "share") {
    const r = await send({ type: "shareCurrentTab", botSlug: currentState.selectedBot, mode: "read" });
    if (!r?.ok) showAlert(r?.error || "No se pudo compartir la pestaña.");
  } else if (action === "takeover" && lease) {
    const r = await send({ type: "takeOver", leaseId: lease.leaseId });
    if (!r?.ok) showAlert(r?.error || "Error al pausar control.");
  } else if (action === "handback" && lease) {
    const r = await send({ type: "handBack", leaseId: lease.leaseId });
    if (!r?.ok) showAlert(r?.error || "Error al devolver control.");
  }
});

els.btnStop.addEventListener("click", async () => {
  const lease = selectedBotLease(currentState);
  if (!lease) return;
  await send({ type: "stopLease", leaseId: lease.leaseId });
});

els.btnStopAll.addEventListener("click", async () => {
  await send({ type: "stopAll" });
});

els.btnPair.addEventListener("click", async () => {
  els.pairFeedback.textContent = "Conectando…";
  const r = await send({
    type: "pair",
    bridgeWssUrl: els.pairUrl.value.trim(),
    code: els.pairCode.value.trim(),
    deviceName: els.pairName.value.trim(),
  });
  if (r?.ok) {
    els.pairCode.value = "";
    els.pairFeedback.textContent = "Dispositivo conectado.";
  } else {
    els.pairFeedback.textContent = r?.error || "Error al vincular.";
  }
});

els.botSelect.addEventListener("change", async () => {
  await send({ type: "updateSettings", selectedBot: els.botSelect.value });
});

els.btnShareRead.addEventListener("click", async () => {
  const r = await send({ type: "shareCurrentTab", botSlug: currentState.selectedBot, mode: "read" });
  if (!r?.ok) showAlert(r?.error || "No se pudo compartir.");
});

els.btnNewGroup.addEventListener("click", async () => {
  const r = await send({ type: "shareCurrentTab", botSlug: currentState.selectedBot, mode: "read", createNewTab: true });
  if (!r?.ok) showAlert(r?.error || "No se pudo crear grupo.");
});

els.btnOpenChat.addEventListener("click", () => {
  const bot = currentState?.selectedBot || "bolt";
  const base = (currentState?.threebotUrl || "").replace(/\/?$/, "/");
  els.frame.src = `${base}?bot=${encodeURIComponent(bot)}`;
  setDrawerOpen(false);
});

els.btnAllowAct.addEventListener("click", async () => {
  const lease = selectedBotLease(currentState);
  if (!lease) return;
  const tabInfo = await send({ type: "getCurrentTabOrigin" });
  const origin = tabInfo?.origin || lease.tabs?.[0]?.origin || "este origen";
  pendingConsent = { leaseId: lease.leaseId, origin, botSlug: lease.botSlug };
  els.consentTitle.textContent = `¿Permitir que ${lease.botSlug} actúe en ${origin}?`;
  els.consentBody.textContent =
    `${lease.botSlug} podrá hacer clic, escribir, navegar y cerrar pestañas de este grupo en ${origin}. ` +
    `Si navega a otro origen, bajará a solo lectura hasta tu aprobación. ` +
    `El acceso pertenece a ${lease.botSlug} (incluidas otras conversaciones o rutinas) hasta detenerlo o caducar. ` +
    `Brave mostrará la barra de depuración mientras esté activo.`;
  els.sectionConsent.hidden = false;
  els.btnConsentCancel.focus();
});

els.btnConsentCancel.addEventListener("click", () => {
  els.sectionConsent.hidden = true;
  pendingConsent = null;
});

els.btnConsentOk.addEventListener("click", async () => {
  if (!pendingConsent) return;
  await send({ type: "upgradeMode", leaseId: pendingConsent.leaseId, mode: "act", approveOrigin: pendingConsent.origin });
  els.sectionConsent.hidden = true;
  pendingConsent = null;
});

els.btnDowngradeRead.addEventListener("click", async () => {
  const lease = selectedBotLease(currentState);
  if (!lease) return;
  await send({ type: "upgradeMode", leaseId: lease.leaseId, mode: "read" });
});

els.btnTestAx.addEventListener("click", async () => {
  const lease = selectedBotLease(currentState);
  if (!lease) {
    showAlert("Primero comparte una pestaña en modo lectura.");
    return;
  }
  const r = await send({ type: "testAxTree", leaseId: lease.leaseId });
  if (!r?.ok) showAlert(r?.error || "Error en prueba CDP.");
});

els.btnPing.addEventListener("click", async () => {
  const r = await send({ type: "pingBridge" });
  if (!r?.ok) showAlert(r?.error || "Sin conexión al bridge.");
});

els.btnReloadFrame.addEventListener("click", () => {
  els.frame.src = els.frame.src || currentState?.threebotUrl;
});

els.btnSaveSettings.addEventListener("click", async () => {
  const domains = els.blockedDomains.value
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  await send({ type: "updateSettings", theme: els.themeSelect.value, blockedDomains: domains });
  announcePolite("Ajustes guardados.");
});

els.btnForget.addEventListener("click", async () => {
  await send({ type: "forgetPairing" });
});

window.addEventListener("resize", renderMetrics);
send({ type: "getState" }).then((r) => {
  if (r?.ok) render(r.state);
});
