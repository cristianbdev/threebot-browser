// Threebot Browser v0.7.0 — In-page activity overlay injected via CDP into isolated world "threebot_overlay".
// Closed Shadow DOM, zero extra manifest permissions, zero innerHTML with dynamic values.
(() => {
  if (globalThis.__tbOverlay) return;

  const BOT_COLOR_MAP = {
    teal: "#14b8a6",
    coral: "#f97316",
    orange: "#f97316",
    amber: "#f59e0b",
    gold: "#eab308",
    blue: "#3b82f6",
    sky: "#0ea5e9",
    indigo: "#6366f1",
    violet: "#8b5cf6",
    purple: "#a855f7",
    plum: "#a855f7",
    rose: "#f43f5e",
    pink: "#ec4899",
    red: "#ef4444",
    emerald: "#10b981",
    green: "#22c55e",
    sage: "#84cc16",
    slate: "#64748b",
  };

  function resolveAccent(raw) {
    if (typeof raw !== "string") return "#f59e0b";
    const s = raw.trim().toLowerCase();
    if (/^#[0-9a-f]{6}$/.test(s) || /^#[0-9a-f]{3}$/.test(s)) return s;
    return BOT_COLOR_MAP[s] || "#f59e0b";
  }

  function contrastInk(hex) {
    const clean = hex.replace("#", "");
    const full = clean.length === 3 ? clean.split("").map((c) => c + c).join("") : clean;
    if (full.length !== 6) return "#ffffff";
    const r = parseInt(full.slice(0, 2), 16);
    const g = parseInt(full.slice(2, 4), 16);
    const b = parseInt(full.slice(4, 6), 16);
    const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    return lum > 0.6 ? "#111116" : "#ffffff";
  }

  function safeAvatarDataUrl(url) {
    if (typeof url !== "string") return null;
    if (/^data:image\/(png|jpeg|webp|gif|svg\+xml);base64,[A-Za-z0-9+/=]+$/.test(url) && url.length <= 48_000) {
      return url;
    }
    return null;
  }

  const reducedMql = typeof matchMedia === "function" ? matchMedia("(prefers-reduced-motion: reduce)") : null;
  let reducedMotion = Boolean(reducedMql && reducedMql.matches);
  if (reducedMql && typeof reducedMql.addEventListener === "function") {
    reducedMql.addEventListener("change", (e) => {
      reducedMotion = e.matches;
      syncReducedMotion();
    });
  }

  let host = null;
  let shadow = null;
  let els = null;
  let observer = null;
  let reattachStamps = [];
  let destroyed = false;
  let cursorHideTimer = null;
  let outlineHideTimer = null;
  let lastLiveKey = "";
  const DEFAULT_LABELS = {
    regionAria: "Threebot Browser status",
    done: "✓ Done",
    resuming: "Resuming…",
    youControl: "You have control",
    botPaused: "{bot} is paused",
    connectionLost: "Connection lost",
    checkPanel: "Check the panel",
    sharedWith: "Shared with {bot}",
    standby: "Waiting",
    working: "Working…",
    closeAria: "Stop sharing this tab with {bot}",
    closeAriaOwn: "Stop {bot}'s task in this tab",
    doneAria: "Done, hand control back to {bot}",
    liveActing: "{bot} is acting on this tab",
    liveHuman: "You have control. {bot} is paused",
    liveDisconnected: "Server connection lost. Check the side panel.",
    liveStandby: "Tab waiting with {bot}",
    recordingSuffix: ". Screen recording is active.",
  };

  function formatLabel(template, params) {
    return String(template || "").replace(/\{([A-Za-z0-9_]+)\}/g, (match, name) =>
      params && Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match);
  }

  let currentState = {
    mode: "standby", // "acting" | "standby" | "human_control" | "disconnected"
    taskId: "",
    taskKind: "shared", // "shared" | "own"
    botName: "Threebot",
    botColor: "#f59e0b",
    botAvatarDataUrl: null,
    actionLabel: "",
    recording: false,
    pendingResume: false,
    pendingStop: false,
    labels: { ...DEFAULT_LABELS },
  };

  const CSS = `
    [hidden] { display: none !important; }
    :host {
      all: initial;
      position: fixed;
      inset: 0;
      pointer-events: none;
      z-index: 2147483645;
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      direction: ltr;
      unicode-bidi: isolate;
      box-sizing: border-box;
      -webkit-font-smoothing: antialiased;
    }
    *, *::before, *::after {
      box-sizing: border-box;
      font-family: inherit;
    }
    .tb-halo {
      position: fixed;
      inset: 0;
      pointer-events: none;
      opacity: 0;
      transition: opacity 320ms ease;
      box-shadow:
        inset 0 0 0 2px var(--tb-accent, #f59e0b),
        inset 0 0 26px 2px color-mix(in srgb, var(--tb-accent, #f59e0b) 26%, transparent);
    }
    .tb-halo[data-active="1"] {
      opacity: 1;
    }
    .tb-shell {
      position: fixed;
      top: 12px;
      left: 50%;
      transform: translateX(-50%);
      z-index: 2147483646;
      pointer-events: auto;
      display: inline-flex;
      align-items: center;
      gap: 8px;
      min-height: 40px;
      max-width: min(560px, calc(100vw - 24px));
      padding: 4px 10px 4px 8px;
      border-radius: 999px;
      background: #17171d;
      color: #ffffff;
      border: 1px solid rgba(255, 255, 255, 0.28);
      box-shadow: 0 4px 20px rgba(0, 0, 0, 0.42), 0 0 0 1px rgba(0, 0, 0, 0.25);
      font-size: 13px;
      line-height: 18px;
      transition: top 180ms cubic-bezier(0.22, 1, 0.36, 1), border-radius 180ms ease, box-shadow 180ms ease;
      overflow: visible;
    }
    .tb-shell[data-notch="1"] {
      top: 0;
      border-top: none;
      border-radius: 0 0 14px 14px;
      padding: 4px 12px 5px 10px;
      box-shadow: 0 4px 18px rgba(0, 0, 0, 0.36);
    }
    .tb-shell[data-notch="1"]::before,
    .tb-shell[data-notch="1"]::after {
      content: "";
      position: absolute;
      top: 0;
      width: 10px;
      height: 10px;
      pointer-events: none;
    }
    .tb-shell[data-notch="1"]::before {
      left: -10px;
      background: radial-gradient(circle at 0 10px, transparent 10px, #17171d 10.5px);
    }
    .tb-shell[data-notch="1"]::after {
      right: -10px;
      background: radial-gradient(circle at 10px 10px, transparent 10px, #17171d 10.5px);
    }
    .tb-avatar {
      flex: none;
      width: 24px;
      height: 24px;
      border-radius: 999px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-size: 12px;
      font-weight: 700;
      overflow: hidden;
      border: 1px solid rgba(255, 255, 255, 0.24);
      background: var(--tb-accent, #f59e0b);
      color: var(--tb-accent-ink, #111116);
      user-select: none;
    }
    .tb-avatar img {
      width: 100%;
      height: 100%;
      object-fit: cover;
      display: block;
    }
    .tb-text {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
      flex: 1 1 auto;
    }
    .tb-name {
      font-weight: 600;
      color: #ffffff;
      max-width: 150px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      flex: none;
    }
    .tb-action {
      font-weight: 400;
      color: #dedee6;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .tb-rec {
      flex: none;
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 2px 7px;
      border-radius: 999px;
      background: rgba(239, 68, 68, 0.2);
      border: 1px solid rgba(239, 68, 68, 0.55);
      color: #fecaca;
      font-size: 11px;
      font-weight: 700;
      letter-spacing: 0.04em;
    }
    .tb-rec-dot {
      width: 6px;
      height: 6px;
      border-radius: 999px;
      background: #ef4444;
    }
    .tb-btn {
      appearance: none;
      border: 0;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 4px;
      font-size: 12.5px;
      font-weight: 600;
      line-height: 1;
      transition: opacity 120ms ease, background 120ms ease;
    }
    .tb-btn:disabled {
      opacity: 0.6;
      cursor: wait;
    }
    .tb-btn:focus-visible {
      outline: 2px solid #ffffff;
      outline-offset: 2px;
      box-shadow: 0 0 0 4px #17171d;
    }
    .tb-btn-done {
      flex: none;
      min-height: 30px;
      padding: 0 12px;
      border-radius: 999px;
      background: #d97706;
      color: #ffffff;
    }
    .tb-btn-done:hover:not(:disabled) {
      background: #b45309;
    }
    .tb-btn-close {
      flex: none;
      width: 30px;
      height: 30px;
      border-radius: 999px;
      background: transparent;
      color: #dedee6;
      font-size: 16px;
    }
    .tb-btn-close:hover:not(:disabled) {
      background: rgba(255, 255, 255, 0.14);
      color: #ffffff;
    }
    .tb-sr {
      position: absolute;
      width: 1px;
      height: 1px;
      padding: 0;
      margin: -1px;
      overflow: hidden;
      clip: rect(0, 0, 0, 0);
      white-space: nowrap;
      border: 0;
    }
    .tb-cursor {
      position: fixed;
      left: 0;
      top: 0;
      width: 22px;
      height: 22px;
      pointer-events: none;
      z-index: 2147483647;
      opacity: 0;
      transform: translate3d(-100px, -100px, 0);
      transition: transform 220ms cubic-bezier(0.22, 1, 0.36, 1), opacity 180ms ease;
      filter: drop-shadow(0 2px 4px rgba(0, 0, 0, 0.4));
    }
    .tb-cursor[data-show="1"] {
      opacity: 1;
    }
    .tb-ripple {
      position: fixed;
      left: 0;
      top: 0;
      width: 28px;
      height: 28px;
      margin-left: -14px;
      margin-top: -14px;
      border-radius: 999px;
      border: 2px solid var(--tb-accent, #f59e0b);
      pointer-events: none;
      z-index: 2147483646;
      opacity: 0;
    }
    @keyframes tb-ripple-pop {
      0% { transform: scale(0.35); opacity: 0.9; }
      100% { transform: scale(1.7); opacity: 0; }
    }
    .tb-ripple[data-pop="1"] {
      animation: tb-ripple-pop 260ms ease-out forwards;
    }
    .tb-outline {
      position: fixed;
      pointer-events: none;
      z-index: 2147483645;
      border: 2px solid var(--tb-accent, #f59e0b);
      border-radius: 6px;
      background: color-mix(in srgb, var(--tb-accent, #f59e0b) 10%, transparent);
      opacity: 0;
      transition: opacity 160ms ease;
    }
    .tb-outline[data-show="1"] {
      opacity: 1;
    }
    :host([data-reduced="1"]) .tb-halo,
    :host([data-reduced="1"]) .tb-shell,
    :host([data-reduced="1"]) .tb-cursor,
    :host([data-reduced="1"]) .tb-outline {
      transition: none !important;
      animation: none !important;
    }
    :host([data-reduced="1"]) .tb-ripple {
      display: none !important;
    }
  `;

  function dispatchOverlayAction(action) {
    const fn = globalThis.__tbOverlayAct;
    if (typeof fn !== "function") return;
    try {
      fn(JSON.stringify({ action, taskId: currentState.taskId }));
    } catch {
      /* ignore */
    }
  }

  function syncReducedMotion() {
    if (!host) return;
    if (reducedMotion) host.setAttribute("data-reduced", "1");
    else host.removeAttribute("data-reduced");
  }

  function buildDom() {
    if (host && host.isConnected) return;
    host = document.createElement("div");
    host.setAttribute("data-threebot-overlay", "1");
    syncReducedMotion();
    shadow = host.attachShadow({ mode: "closed" });

    const style = document.createElement("style");
    style.textContent = CSS;
    shadow.appendChild(style);

    const halo = document.createElement("div");
    halo.className = "tb-halo";
    halo.setAttribute("aria-hidden", "true");

    const shell = document.createElement("div");
    shell.className = "tb-shell";
    shell.setAttribute("role", "region");
    shell.setAttribute("aria-label", currentState.labels.regionAria || DEFAULT_LABELS.regionAria);

    const avatar = document.createElement("span");
    avatar.className = "tb-avatar";
    avatar.setAttribute("aria-hidden", "true");

    const textWrap = document.createElement("span");
    textWrap.className = "tb-text";
    const nameEl = document.createElement("span");
    nameEl.className = "tb-name";
    const actionEl = document.createElement("span");
    actionEl.className = "tb-action";
    textWrap.append(nameEl, actionEl);

    const rec = document.createElement("span");
    rec.className = "tb-rec";
    rec.hidden = true;
    const recDot = document.createElement("span");
    recDot.className = "tb-rec-dot";
    recDot.setAttribute("aria-hidden", "true");
    const recTxt = document.createElement("span");
    recTxt.textContent = "REC";
    rec.append(recDot, recTxt);

    const doneBtn = document.createElement("button");
    doneBtn.type = "button";
    doneBtn.className = "tb-btn tb-btn-done";
    doneBtn.hidden = true;
    doneBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (currentState.pendingResume) return;
      currentState.pendingResume = true;
      render();
      dispatchOverlayAction("resume");
    });

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "tb-btn tb-btn-close";
    closeBtn.textContent = "×";
    closeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (currentState.pendingStop) return;
      currentState.pendingStop = true;
      render();
      dispatchOverlayAction("stop");
    });

    const live = document.createElement("span");
    live.className = "tb-sr";
    live.setAttribute("role", "status");
    live.setAttribute("aria-live", "polite");

    shell.append(avatar, textWrap, rec, doneBtn, closeBtn, live);

    // Virtual cursor SVG (created via DOM APIs, no innerHTML)
    const cursor = document.createElement("div");
    cursor.className = "tb-cursor";
    cursor.setAttribute("aria-hidden", "true");
    const svgNS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(svgNS, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("width", "20");
    svg.setAttribute("height", "20");
    const path = document.createElementNS(svgNS, "path");
    path.setAttribute("d", "M4.5 3.5L19 11.5L12.5 13.5L10 20L4.5 3.5Z");
    path.setAttribute("fill", "#17171d");
    path.setAttribute("stroke", "#ffffff");
    path.setAttribute("stroke-width", "1.8");
    path.setAttribute("stroke-linejoin", "round");
    svg.appendChild(path);
    cursor.appendChild(svg);

    const ripple = document.createElement("div");
    ripple.className = "tb-ripple";
    ripple.setAttribute("aria-hidden", "true");

    const outline = document.createElement("div");
    outline.className = "tb-outline";
    outline.setAttribute("aria-hidden", "true");

    shadow.append(halo, outline, ripple, cursor, shell);
    (document.documentElement || document.body).appendChild(host);
    els = { halo, shell, avatar, nameEl, actionEl, rec, doneBtn, closeBtn, live, cursor, ripple, outline };

    if (!observer && document.documentElement) {
      observer = new MutationObserver(() => {
        if (destroyed || !host || host.isConnected) return;
        const now = Date.now();
        reattachStamps = reattachStamps.filter((t) => now - t < 5000);
        if (reattachStamps.length >= 3) return;
        reattachStamps.push(now);
        try {
          (document.documentElement || document.body).appendChild(host);
        } catch {
          /* degrade gracefully to Side Panel controls */
        }
      });
      observer.observe(document.documentElement, { childList: true });
    }
  }

  function render() {
    if (destroyed) return;
    if (!host || !host.isConnected) buildDom();
    if (!els) return;

    const accent = resolveAccent(currentState.botColor);
    const ink = contrastInk(accent);
    host.style.setProperty("--tb-accent", accent);
    host.style.setProperty("--tb-accent-ink", ink);

    const bot = (currentState.botName || "Threebot").trim();
    const avatarUrl = safeAvatarDataUrl(currentState.botAvatarDataUrl);
    if (avatarUrl) {
      const existing = els.avatar.querySelector("img");
      if (!existing || existing.src !== avatarUrl) {
        els.avatar.textContent = "";
        const img = document.createElement("img");
        img.src = avatarUrl;
        img.alt = "";
        els.avatar.appendChild(img);
      }
    } else {
      els.avatar.textContent = bot.slice(0, 1).toUpperCase();
    }

    const mode = currentState.mode;
    const isActing = mode === "acting";
    const labels = currentState.labels || DEFAULT_LABELS;
    els.shell.setAttribute("aria-label", labels.regionAria || DEFAULT_LABELS.regionAria);
    els.halo.setAttribute("data-active", isActing ? "1" : "0");
    els.shell.setAttribute("data-notch", isActing ? "1" : "0");
    els.rec.hidden = !currentState.recording;

    if (mode === "acting") {
      els.nameEl.textContent = bot;
      els.actionEl.textContent = currentState.actionLabel || labels.working;
      els.doneBtn.hidden = true;
    } else if (mode === "human_control") {
      els.nameEl.textContent = labels.youControl;
      els.actionEl.textContent = formatLabel(labels.botPaused, { bot });
      els.doneBtn.hidden = false;
      els.doneBtn.disabled = currentState.pendingResume;
      els.doneBtn.textContent = currentState.pendingResume ? labels.resuming : labels.done;
      els.doneBtn.setAttribute("aria-label", formatLabel(labels.doneAria, { bot }));
    } else if (mode === "disconnected") {
      els.nameEl.textContent = labels.connectionLost;
      els.actionEl.textContent = labels.checkPanel;
      els.doneBtn.hidden = true;
    } else {
      els.nameEl.textContent = currentState.taskKind === "shared" ? formatLabel(labels.sharedWith, { bot }) : bot;
      els.actionEl.textContent = currentState.taskKind === "shared" ? "" : labels.standby;
      els.doneBtn.hidden = true;
    }

    els.closeBtn.disabled = currentState.pendingStop;
    els.closeBtn.setAttribute(
      "aria-label",
      currentState.taskKind === "shared"
        ? formatLabel(labels.closeAria, { bot })
        : formatLabel(labels.closeAriaOwn || labels.closeAria, { bot }),
    );

    const liveKey = `${mode}|${currentState.recording ? "rec" : ""}|${bot}|${labels.liveActing}|${labels.liveHuman}|${labels.liveDisconnected}|${labels.liveStandby}`;
    if (liveKey !== lastLiveKey) {
      lastLiveKey = liveKey;
      const recSuffix = currentState.recording ? (labels.recordingSuffix || DEFAULT_LABELS.recordingSuffix) : "";
      if (mode === "acting") els.live.textContent = `${formatLabel(labels.liveActing, { bot })}${recSuffix}`;
      else if (mode === "human_control") els.live.textContent = `${formatLabel(labels.liveHuman, { bot })}${recSuffix}`;
      else if (mode === "disconnected") els.live.textContent = labels.liveDisconnected;
      else els.live.textContent = `${formatLabel(labels.liveStandby, { bot })}${recSuffix}`;
    }
  }

  function showAction(payload) {
    if (destroyed || !payload || typeof payload !== "object") return;
    // v0.9.0 (Ada §5.4): pure renderer. Only setState changes the mode; showAction never
    // invents "acting" on its own. It updates the label only while mode === "acting".
    if (typeof payload.label === "string" && payload.label.trim() && currentState.mode === "acting") {
      currentState.actionLabel = payload.label.trim().slice(0, 64);
      render();
    }
    if (!els) return;

    const rect = payload.rect && typeof payload.rect === "object" ? payload.rect : null;
    if (rect && typeof rect.x === "number" && typeof rect.y === "number" && typeof rect.width === "number" && typeof rect.height === "number") {
      els.outline.style.left = `${Math.max(0, rect.x - 2)}px`;
      els.outline.style.top = `${Math.max(0, rect.y - 2)}px`;
      els.outline.style.width = `${Math.max(4, rect.width + 4)}px`;
      els.outline.style.height = `${Math.max(4, rect.height + 4)}px`;
      els.outline.setAttribute("data-show", "1");
      clearTimeout(outlineHideTimer);
      outlineHideTimer = setTimeout(() => {
        if (els) els.outline.setAttribute("data-show", "0");
      }, 650);
    }

    const cursorKinds = new Set(["click", "type", "select", "hover", "upload"]);
    const showCursor = typeof payload.kind === "string" && cursorKinds.has(payload.kind);
    if (!reducedMotion && showCursor && typeof payload.x === "number" && typeof payload.y === "number" && Number.isFinite(payload.x) && Number.isFinite(payload.y)) {
      els.cursor.style.transform = `translate3d(${Math.round(payload.x)}px, ${Math.round(payload.y)}px, 0)`;
      els.cursor.setAttribute("data-show", "1");
      if (payload.kind === "click") {
        els.ripple.style.left = `${Math.round(payload.x)}px`;
        els.ripple.style.top = `${Math.round(payload.y)}px`;
        els.ripple.removeAttribute("data-pop");
        void els.ripple.offsetWidth;
        els.ripple.setAttribute("data-pop", "1");
      }
      clearTimeout(cursorHideTimer);
      cursorHideTimer = setTimeout(() => {
        if (els) els.cursor.setAttribute("data-show", "0");
      }, 1250);
    }
  }

  function hideTransientMarks() {
    if (!els) return;
    if (cursorHideTimer) { clearTimeout(cursorHideTimer); cursorHideTimer = null; }
    if (outlineHideTimer) { clearTimeout(outlineHideTimer); outlineHideTimer = null; }
    els.cursor.setAttribute("data-show", "0");
    els.outline.setAttribute("data-show", "0");
    els.ripple.removeAttribute("data-pop");
  }

  function setState(next) {
    if (destroyed || !next || typeof next !== "object") return;
    if (typeof next.mode === "string") {
      if (next.mode !== currentState.mode) {
        currentState.pendingResume = false;
        currentState.pendingStop = false;
        if (next.mode !== "acting") {
          // Leaving acting/human_control retracts halo, notch, cursor, outline and label at once.
          currentState.actionLabel = "";
          hideTransientMarks();
        }
      }
      currentState.mode = next.mode;
    }
    if (typeof next.taskId === "string") currentState.taskId = next.taskId;
    if (typeof next.taskKind === "string") currentState.taskKind = next.taskKind;
    if (typeof next.botName === "string" && next.botName) currentState.botName = next.botName;
    if (typeof next.botColor === "string") currentState.botColor = next.botColor;
    if (next.botAvatarDataUrl !== undefined) currentState.botAvatarDataUrl = next.botAvatarDataUrl;
    if (typeof next.actionLabel === "string") currentState.actionLabel = next.actionLabel;
    if (typeof next.recording === "boolean") currentState.recording = next.recording;
    if (next.pendingResume === false) currentState.pendingResume = false;
    if (next.pendingStop === false) currentState.pendingStop = false;
    if (next.labels && typeof next.labels === "object" && !Array.isArray(next.labels)) {
      const nextLabels = { ...currentState.labels };
      for (const key of Object.keys(DEFAULT_LABELS)) {
        if (typeof next.labels[key] === "string") nextLabels[key] = next.labels[key].slice(0, 240);
      }
      currentState.labels = nextLabels;
    }
    if (currentState.mode === "human_control") hideTransientMarks();
    render();
  }

  function destroy() {
    destroyed = true;
    clearTimeout(cursorHideTimer);
    clearTimeout(outlineHideTimer);
    if (observer) {
      observer.disconnect();
      observer = null;
    }
    if (host && host.parentNode) host.parentNode.removeChild(host);
    host = null;
    shadow = null;
    els = null;
    delete globalThis.__tbOverlay;
  }

  globalThis.__tbOverlay = { setState, showAction, destroy };
})();
