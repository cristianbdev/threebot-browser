import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { INITIAL_STATE, SwClient, type SwState, type SwTask } from "./swClient";
import {
  EMBED_PROTOCOL_VERSION,
  originOf,
  parseThreebotMessage,
  postToThreebot,
  type EmbedTheme,
  type ThreebotContext,
} from "./embedBridge";

// Side Panel shell v0.5.0: theme-synced with Threebot chat, 1-row quiet strip at rest,
// 2-row flexible control bar during tasks, simultaneous recording indicator (video-only),
// inline diagnosis/settings drawer (no duplicate `...` colliding with Threebot header),
// and dedicated WCAG 2.2 status-message live region without stealing focus.

interface EmbedStatus {
  ok?: boolean;
  dnrReady: boolean;
  dnrReason?: string | null;
  threebotPaired: boolean;
  panelTabId: number | null;
  compatAllTabs: boolean;
}

const LAST_THEME_STORAGE_KEY = "tbLastEmbedTheme";

function randomVerificationCode(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => alphabet[b % alphabet.length]).join("");
}

function parseDomainLines(text: string): string[] {
  return text.split(/[\n,]+/).map((s) => s.trim().toLowerCase()).filter(Boolean).slice(0, 200);
}

function formatDuration(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${min}:${String(sec).padStart(2, "0")}`;
}

function plural(n: number, one: string, many: string): string {
  return n === 1 ? `1 ${one}` : `${n} ${many}`;
}

function mcpDiagnosis(context: ThreebotContext | null, mcpSeenAt: Record<string, number>): { text: string; shortReason: string; ok: boolean } {
  const slug = context?.bot?.slug ?? "";
  const name = context?.bot?.name ?? "este Bot";
  const seenAt = slug ? mcpSeenAt[slug] : undefined;
  switch (context?.mcp ?? "unknown") {
    case "registered":
      return seenAt
        ? {
            text: `mybrowser registrado para ${name} y confirmado en esta sesión (última actividad ${new Date(seenAt).toLocaleTimeString()}).`,
            shortReason: "",
            ok: true,
          }
        : {
            text: `mybrowser está registrado para ${name}, pero esta sesión aún no lo ha usado. Inicia un hilo fresco si no ve las herramientas.`,
            shortReason: "falta sesión fresca",
            ok: false,
          };
    case "disabled":
      return {
        text: `mybrowser está registrado para ${name} pero desactivado. Actívalo en Ajustes → Apps de ${name}.`,
        shortReason: "herramienta desactivada",
        ok: false,
      };
    case "missing":
      return {
        text: `mybrowser no está registrado para ${name}. Regístralo manualmente en el servidor (ver README).`,
        shortReason: "falta registrar herramienta",
        ok: false,
      };
    default:
      return {
        text: `No se pudo comprobar si ${name} tiene mybrowser en esta sesión.`,
        shortReason: "sin confirmar en esta sesión",
        ok: false,
      };
  }
}

type VisualTone = "neutral" | "ready" | "working" | "human" | "warning" | "stopping";

function StatusIcon({ tone }: { tone: VisualTone }) {
  switch (tone) {
    case "ready":
      return (
        <svg className="tb-icon" viewBox="0 0 16 16" aria-hidden="true">
          <path d="M3.2 8.4 6.5 11.7 12.8 4.8" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
    case "working":
      return (
        <svg className="tb-icon tb-icon-pulse" viewBox="0 0 16 16" aria-hidden="true">
          <circle cx="8" cy="8" r="5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeDasharray="18 8" />
          <circle cx="8" cy="8" r="2" fill="currentColor" />
        </svg>
      );
    case "human":
      return (
        <svg className="tb-icon" viewBox="0 0 16 16" aria-hidden="true">
          <path d="M5.5 8V4.2a.8.8 0 0 1 1.6 0V7m0-3.5a.8.8 0 0 1 1.6 0V7m0-2.8a.8.8 0 0 1 1.6 0V7.5m0-1.8a.8.8 0 0 1 1.6 0v3.8a4 4 0 0 1-4 4H7a3.5 3.5 0 0 1-3.1-1.9L2.6 9.1a.9.9 0 0 1 1.4-1l1.5 1.2V8Z" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
    case "warning":
      return (
        <svg className="tb-icon" viewBox="0 0 16 16" aria-hidden="true">
          <path d="M8 2.4 14 13H2L8 2.4Z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
          <path d="M8 6.2v3.3M8 11.3v.4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
        </svg>
      );
    case "stopping":
      return (
        <svg className="tb-icon" viewBox="0 0 16 16" aria-hidden="true">
          <rect x="4" y="4" width="8" height="8" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.7" />
        </svg>
      );
    default:
      return (
        <svg className="tb-icon" viewBox="0 0 16 16" aria-hidden="true">
          <circle cx="8" cy="8" r="5" fill="none" stroke="currentColor" strokeWidth="1.6" />
          <path d="M8 5.4v2.9l2 1.2" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
      );
  }
}

function SettingsIcon() {
  return (
    <svg className="tb-icon" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M2.5 4.5h7M12 4.5h1.5M2.5 8h2M7 8h6.5M2.5 11.5h5M10 11.5h3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      <circle cx="10.75" cy="4.5" r="1.4" fill="none" stroke="currentColor" strokeWidth="1.4" />
      <circle cx="5.75" cy="8" r="1.4" fill="none" stroke="currentColor" strokeWidth="1.4" />
      <circle cx="8.75" cy="11.5" r="1.4" fill="none" stroke="currentColor" strokeWidth="1.4" />
    </svg>
  );
}

function ChevronIcon({ open }: { open: boolean }) {
  return (
    <svg className={`tb-chevron ${open ? "tb-chevron-open" : ""}`} viewBox="0 0 16 16" aria-hidden="true">
      <path d="M4.5 6.2 8 9.8l3.5-3.6" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function RecIcon() {
  return (
    <svg className="tb-icon tb-icon-rec" viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
      <circle cx="8" cy="8" r="2.7" fill="currentColor" />
    </svg>
  );
}

function taskStateLabel(task: SwTask): string {
  if (task.stopping) return "Deteniendo…";
  switch (task.state) {
    case "active": return "trabajando";
    case "standby": return "en espera";
    case "human_control": return "tú tienes el control";
    case "paused_offline": return "sin conexión";
    default: return "finalizada";
  }
}

export function App() {
  const clientRef = useRef<SwClient | null>(null);
  if (!clientRef.current) clientRef.current = new SwClient();
  const client = clientRef.current;
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const contextRef = useRef<ThreebotContext | null>(null);
  const settingsBtnRef = useRef<HTMLButtonElement | null>(null);
  const settingsDrawerRef = useRef<HTMLElement | null>(null);

  const [sw, setSw] = useState<SwState>(INITIAL_STATE);
  const [frameKey, setFrameKey] = useState(0);
  const [context, setContext] = useState<ThreebotContext | null>(null);
  const [cachedTheme, setCachedTheme] = useState<EmbedTheme | null>(null);
  const [embedStatus, setEmbedStatus] = useState<EmbedStatus | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [detailOpen, setDetailOpen] = useState(false);
  const [pairFormOpen, setPairFormOpen] = useState(false);
  const [pairUrl, setPairUrl] = useState(INITIAL_STATE.bridgeWssUrl);
  const [pairCode, setPairCode] = useState("");
  const [pairError, setPairError] = useState<string | null>(null);
  const [botInput, setBotInput] = useState("");
  const [approvingCode, setApprovingCode] = useState<string | null>(null);
  const [setupMode, setSetupMode] = useState<"local" | "remote">("local");
  const [localProbe, setLocalProbe] = useState<"checking" | "found" | "missing">("checking");
  const [remoteThreebotInput, setRemoteThreebotInput] = useState("");
  const [remoteBridgeInput, setRemoteBridgeInput] = useState("");
  const [setupError, setSetupError] = useState<string | null>(null);
  const [manualPairOpen, setManualPairOpen] = useState(false);
  const [manualPairToken, setManualPairToken] = useState("");
  const [alwaysOpenForId, setAlwaysOpenForId] = useState<string | null>(null);
  const [alwaysScope, setAlwaysScope] = useState<"origin" | "all" | "">("");
  const [blockedText, setBlockedText] = useState("");
  const [sensitiveText, setSensitiveText] = useState("");
  const [compatText, setCompatText] = useState(false);
  const [localStoppingIds, setLocalStoppingIds] = useState<Record<string, boolean>>({});
  const [localStoppingAll, setLocalStoppingAll] = useState(false);
  const [localStoppingRecIds, setLocalStoppingRecIds] = useState<Record<string, boolean>>({});
  const [actionFeedback, setActionFeedback] = useState<string | null>(null);
  const [statusAnnouncement, setStatusAnnouncement] = useState("");
  const [nowTick, setNowTick] = useState(() => Date.now());

  const threebotOrigin = useMemo(() => originOf(sw.threebotUrl), [sw.threebotUrl]);
  const iframeSrc = useMemo(() => (threebotOrigin ? `${threebotOrigin}/?embed=sidepanel` : ""), [threebotOrigin]);
  const iframeAllowed = Boolean(sw.threebotPaired && embedStatus?.dnrReady);

  useEffect(() => { contextRef.current = context; }, [context]);

  // Restore last synced Threebot theme immediately on panel mount to avoid light/dark flash.
  useEffect(() => {
    try {
      chrome.storage?.local?.get(LAST_THEME_STORAGE_KEY).then((res) => {
        const stored = res?.[LAST_THEME_STORAGE_KEY];
        if (stored && typeof stored === "object" && typeof (stored as EmbedTheme).dark === "boolean") {
          setCachedTheme(stored as EmbedTheme);
        }
      }).catch(() => {});
    } catch { /* non-extension context */ }
  }, []);

  useEffect(() => {
    if (!context?.theme) return;
    setCachedTheme(context.theme);
    try {
      chrome.storage?.local?.set({ [LAST_THEME_STORAGE_KEY]: context.theme }).catch(() => {});
    } catch { /* ignore */ }
  }, [context?.theme]);

  useEffect(() => {
    if (sw.threebotPaired) {
      setApprovingCode(null);
      setManualPairOpen(false);
      setManualPairToken("");
    }
  }, [sw.threebotPaired]);

  // Keep remote URL inputs aligned with saved config when switching modes or reloading.
  useEffect(() => {
    if (!remoteThreebotInput && sw.threebotUrl && !sw.threebotUrl.includes("127.0.0.1") && !sw.threebotUrl.includes("localhost")) {
      setRemoteThreebotInput(sw.threebotUrl);
      setSetupMode("remote");
    }
    if (!remoteBridgeInput && sw.bridgeWssUrl && !sw.bridgeWssUrl.includes("127.0.0.1") && !sw.bridgeWssUrl.includes("localhost")) {
      setRemoteBridgeInput(sw.bridgeWssUrl);
    }
  }, [sw.threebotUrl, sw.bridgeWssUrl]);

  // First-run local detection (non-blocking: remote mode stays immediately selectable).
  const probeLocalThreebot = useCallback(async () => {
    setLocalProbe("checking");
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 900);
    try {
      const res = await fetch("http://127.0.0.1:3780/api/health", { signal: ctrl.signal, cache: "no-store" });
      setLocalProbe(res.ok ? "found" : "missing");
    } catch {
      setLocalProbe("missing");
    } finally {
      clearTimeout(timer);
    }
  }, []);

  useEffect(() => {
    if (!sw.threebotPaired) void probeLocalThreebot();
  }, [sw.threebotPaired, probeLocalThreebot]);

  // Sync live bot name/color/avatar to SW so the in-page overlay matches the active Bot.
  useEffect(() => {
    if (context?.bot) {
      void client.request({ type: "syncBotMeta", bot: context.bot }).catch(() => {});
    }
  }, [client, context?.bot?.slug, context?.bot?.name, context?.bot?.color, context?.bot?.avatarUrl]);

  useEffect(() => {
    if (sw.paired && sw.wsState === "connected") setPairFormOpen(false);
  }, [sw.paired, sw.wsState]);

  // Load/reload the iframe exactly once when approval + DNR become ready.
  const bumpedForPairRef = useRef(false);
  useEffect(() => {
    if (!sw.threebotPaired) { bumpedForPairRef.current = false; return; }
    if (embedStatus?.dnrReady && !bumpedForPairRef.current) {
      bumpedForPairRef.current = true;
      setFrameKey((k) => k + 1);
    }
  }, [sw.threebotPaired, embedStatus?.dnrReady]);

  useEffect(() => {
    client.connect();
    const off = client.onState((state) => {
      setSw(state);
      setPairUrl((prev) => (prev === INITIAL_STATE.bridgeWssUrl && state.bridgeWssUrl ? state.bridgeWssUrl : prev));
    });
    void client.request({ type: "getState" }).then((res) => { if (res?.state) setSw(res.state); }).catch(() => {});
    return () => { off(); };
  }, [client]);

  useEffect(() => {
    setBlockedText(sw.blockedDomains.join("\n"));
    setSensitiveText(sw.sensitiveDomains.join("\n"));
    setCompatText(sw.compatAllTabs);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sw.blockedDomains.join(","), sw.sensitiveDomains.join(","), sw.compatAllTabs]);

  // Clear local optimistic stopping flags once tasks disappear from SW state.
  useEffect(() => {
    const liveIds = new Set(sw.tasks.map((t) => t.taskId));
    setLocalStoppingIds((prev) => {
      const next: Record<string, boolean> = {};
      let changed = false;
      for (const [id, v] of Object.entries(prev)) {
        if (v && liveIds.has(id)) next[id] = true;
        else changed = true;
      }
      return changed ? next : prev;
    });
    if (sw.tasks.length === 0) setLocalStoppingAll(false);
    const liveRecIds = new Set(sw.tasks.filter((t) => t.recording).map((t) => t.taskId));
    setLocalStoppingRecIds((prev) => {
      const next: Record<string, boolean> = {};
      let changed = false;
      for (const [id, v] of Object.entries(prev)) {
        if (v && liveRecIds.has(id)) next[id] = true;
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [sw.tasks]);

  // Live timer ONLY while recording (never inside aria-live).
  const activeRecordingTask = useMemo(() => sw.tasks.find((t) => Boolean(t.recording)) ?? null, [sw.tasks]);
  useEffect(() => {
    if (!activeRecordingTask?.recording) return;
    setNowTick(Date.now());
    const id = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(id);
  }, [activeRecordingTask?.recording?.recordingId]);

  // Surface registration (D5) + DNR status.
  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const current = await chrome.tabs.getCurrent().catch(() => undefined);
        if (current && typeof current.id === "number") {
          await client.request({ type: "registerPanelSurface", surface: "tab", tabId: current.id });
        } else {
          await client.request({ type: "registerPanelSurface", surface: "sidePanel" });
        }
      } catch { /* SW retries */ }
      try {
        const status = await client.request<EmbedStatus & { ok: boolean }>({ type: "getEmbedStatus" });
        if (live && status?.ok) setEmbedStatus(status);
      } catch { /* keep previous */ }
    })();
    return () => { live = false; };
  }, [client, sw.threebotPaired, sw.compatAllTabs, sw.panelTabId]);

  // Keyboard Esc closes inline settings drawer and returns focus cleanly to trigger button.
  useEffect(() => {
    if (!settingsOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setSettingsOpen(false);
        settingsBtnRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [settingsOpen]);

  const swRef = useRef(sw);
  useEffect(() => { swRef.current = sw; }, [sw]);

  const postActiveTab = useCallback(async () => {
    const iframe = iframeRef.current;
    if (!iframe?.contentWindow || !threebotOrigin) return;
    const ctx = contextRef.current;
    const active = await client.request<any>({ type: "getActiveTab" }).catch(() => null);
    const botSlug = ctx?.bot?.slug ?? "";
    const botEnabled = Boolean(
      botSlug && (swRef.current.allowAllBots ? !swRef.current.blockedBots.includes(botSlug) : swRef.current.enabledBots.includes(botSlug)),
    );
    const bridgeUp = swRef.current.wsState === "connected";
    let shareable = false;
    let reason: string | undefined;
    if (!active?.ok) { reason = "not_http"; }
    else if (active.blocked) { reason = "blocked"; }
    else if (!active.origin) { reason = "not_http"; }
    else if (!botEnabled) { reason = "bot_not_enabled"; }
    else if (!bridgeUp) { reason = "bridge_offline"; }
    else { shareable = true; }
    postToThreebot(iframe.contentWindow, threebotOrigin, {
      v: EMBED_PROTOCOL_VERSION, type: "ext:activeTab",
      tabId: active?.ok ? active.tabId : -1,
      origin: active?.ok ? active.origin : "",
      host: active?.ok ? active.host : "",
      titleUntrusted: active?.ok ? active.titleUntrusted : "",
      shareable,
      ...(reason ? { reason } : {}),
    });
  }, [client, threebotOrigin]);

  const postTasks = useCallback(() => {
    const iframe = iframeRef.current;
    if (!iframe?.contentWindow || !threebotOrigin) return;
    postToThreebot(iframe.contentWindow, threebotOrigin, {
      v: EMBED_PROTOCOL_VERSION, type: "ext:tasks",
      tasks: swRef.current.tasks.map((t) => ({
        taskId: t.taskId, bot: t.botSlug, kind: t.kind,
        host: t.tabs[0]?.host ?? t.lockedOrigin ?? "", state: t.state,
      })),
    });
  }, [threebotOrigin]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const iframe = iframeRef.current;
      if (!iframe?.contentWindow || event.source !== iframe.contentWindow) return;
      if (!threebotOrigin || event.origin !== threebotOrigin) return;
      const msg = parseThreebotMessage(event.data);
      if (!msg) return;
      if (msg.type === "threebot:ready") {
        postActiveTab();
        postTasks();
      } else if (msg.type === "threebot:context") {
        setContext({ bot: msg.bot, threadId: msg.threadId, mcp: msg.mcp, ...(msg.theme ? { theme: msg.theme } : {}) });
      } else if (msg.type === "threebot:share-request") {
        void (async () => {
          const gesture = (navigator as Navigator & { userActivation?: { isActive: boolean } }).userActivation?.isActive === true;
          const res = await client.request<any>({
            type: "shareTab",
            request: {
              id: msg.id, gesture, bot: msg.bot, threadId: msg.threadId,
              tabId: msg.tabId, expectedOrigin: msg.expectedOrigin, clientMessageId: msg.clientMessageId,
            },
          }).catch(() => ({ ok: false, error: "bridge_offline" }));
          postToThreebot(iframe.contentWindow, threebotOrigin, {
            v: EMBED_PROTOCOL_VERSION, type: "ext:share-result", id: msg.id,
            ok: res?.ok === true,
            ...(res?.taskId ? { taskId: res.taskId } : {}),
            ...(res?.origin ? { origin: res.origin } : {}),
            ...(res?.error ? { error: res.error } : {}),
            ...(res?.currentOrigin ? { currentOrigin: res.currentOrigin } : {}),
          });
        })();
      } else if (msg.type === "threebot:share-cancel") {
        void client.request({ type: "shareCancel", taskId: msg.taskId }).catch(() => {});
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [client, threebotOrigin, postActiveTab, postTasks]);

  useEffect(() => {
    if (!sw.threebotPaired && !embedStatus) return;
    void postActiveTab();
  }, [context, sw.allowAllBots, sw.enabledBots.join(","), sw.blockedBots.join(","), sw.wsState, embedStatus, postActiveTab]);

  useEffect(() => {
    const timer = setInterval(() => { void postActiveTab(); }, 2500);
    return () => clearInterval(timer);
  }, [postActiveTab]);

  useEffect(() => { postTasks(); }, [sw.tasks, postTasks]);

  const onIframeLoad = useCallback(() => {
    const iframe = iframeRef.current;
    if (!iframe?.contentWindow || !threebotOrigin) return;
    postToThreebot(iframe.contentWindow, threebotOrigin, {
      v: EMBED_PROTOCOL_VERSION, type: "ext:hello",
      extensionVersion: chrome.runtime.getManifest().version ?? "",
      protocol: EMBED_PROTOCOL_VERSION,
    });
  }, [threebotOrigin]);

  const requestOriginAccess = async (origin: string): Promise<boolean> => {
    if (!origin) return false;
    if (/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(origin)) return true;
    if (typeof chrome === "undefined" || !chrome.permissions?.request) return true;
    try {
      return await chrome.permissions.request({ origins: [`${origin}/*`] });
    } catch {
      return false;
    }
  };

  const authorizeHostPermission = async () => {
    setSetupError(null);
    if (!threebotOrigin) return;
    const granted = await requestOriginAccess(threebotOrigin);
    if (!granted) {
      setSetupError(`El navegador no concedió acceso a ${threebotOrigin}.`);
      return;
    }
    const res = await client.request<any>({ type: "recheckPermissions" }).catch(() => null);
    if (res?.dnrReady) {
      const next = await client.request<EmbedStatus>({ type: "getEmbedStatus" }).catch(() => null);
      if (next?.ok) setEmbedStatus(next);
      setFrameKey((k) => k + 1);
      setStatusAnnouncement("Permiso de origen concedido.");
    }
  };

  const approveInThreebot = useCallback(async (overrideUrl?: string, overrideBridge?: string) => {
    setSetupError(null);
    const targetUrl = (overrideUrl ?? sw.threebotUrl).trim();
    const targetOrigin = originOf(targetUrl);
    if (!targetOrigin || (!targetOrigin.startsWith("https://") && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(targetOrigin))) {
      setSetupError("Introduce una URL válida (https:// para servidor remoto o http://127.0.0.1:3780 para local).");
      return;
    }
    const targetBridge = (overrideBridge ?? sw.bridgeWssUrl).trim();
    if (overrideBridge && targetBridge && !/^wss:\/\/.+|^ws:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//i.test(targetBridge)) {
      setSetupError("URL del bridge inválida (usa wss://… para remoto o ws://127.0.0.1:3791/ws para local).");
      return;
    }
    // Request optional host permission DIRECTLY inside the user click gesture (Vera P1).
    const granted = await requestOriginAccess(targetOrigin);
    if (!granted) {
      setSetupError(`Debes conceder permiso de acceso a ${targetOrigin} para continuar.`);
      return;
    }
    if (overrideUrl || overrideBridge) {
      await client.request({
        type: "updateSettings",
        threebotUrl: targetUrl.endsWith("/") ? targetUrl : `${targetUrl}/`,
        ...(targetBridge ? { bridgeWssUrl: targetBridge } : {}),
      }).catch(() => {});
      if (targetBridge) setPairUrl(targetBridge);
    }
    const nonce = crypto.randomUUID();
    const code = randomVerificationCode();
    setApprovingCode(code);
    await client.request({ type: "beginThreebotPairing", nonce }).catch(() => {});
    const extId = chrome.runtime.id;
    const url = `${targetOrigin}/?pair-browser=1#ext=${extId}&n=${encodeURIComponent(nonce)}&c=${code}`;
    await chrome.tabs.create({ url }).catch(() => {});
  }, [client, sw.threebotUrl, sw.bridgeWssUrl]);

  const submitManualPairToken = async () => {
    setSetupError(null);
    const res = await client.request<any>({ type: "completeManualThreebotPair", token: manualPairToken.trim() }).catch(() => null);
    if (!res?.ok) {
      setSetupError(res?.error || "No se pudo validar el token manual.");
      return;
    }
    setManualPairToken("");
    setManualPairOpen(false);
    setStatusAnnouncement("Navegador autorizado en Threebot.");
  };

  const doPairBridge = async () => {
    setPairError(null);
    try {
      const res = await client.request<any>({
        type: "pair", bridgeWssUrl: pairUrl.trim(), code: pairCode.trim(),
        deviceName: sw.deviceName || "Threebot Browser",
      });
      if (!res?.ok) setPairError(res?.error || "No se pudo vincular el navegador con el servidor.");
      else {
        setPairCode("");
        setPairFormOpen(false);
        setStatusAnnouncement("Navegador vinculado con el servidor.");
      }
    } catch {
      setPairError("No se pudo vincular el navegador con el servidor.");
    }
  };

  const toggleBot = async (slug: string) => {
    const currentlyAllowed = sw.allowAllBots ? !sw.blockedBots.includes(slug) : sw.enabledBots.includes(slug);
    await client.request({ type: currentlyAllowed ? "disableBot" : "enableBot", botSlug: slug }).catch(() => {});
  };

  const saveDomainSettings = async () => {
    await client.request({
      type: "updateSettings",
      blockedDomains: parseDomainLines(blockedText),
      sensitiveDomains: parseDomainLines(sensitiveText),
      compatAllTabs: compatText,
    }).catch(() => {});
    setStatusAnnouncement("Ajustes del navegador guardados.");
  };

  const handleStopTask = async (taskId: string) => {
    if (localStoppingIds[taskId]) return;
    setActionFeedback(null);
    setLocalStoppingIds((prev) => ({ ...prev, [taskId]: true }));
    setStatusAnnouncement("Deteniendo tarea…");
    try {
      const res = await client.request<any>({ type: "stopTask", taskId });
      if (!res?.ok) {
        setLocalStoppingIds((prev) => { const n = { ...prev }; delete n[taskId]; return n; });
        setActionFeedback("No se pudo confirmar el cierre de la tarea. Reintenta.");
        setStatusAnnouncement("No se pudo detener la tarea.");
      } else {
        setStatusAnnouncement("Tarea detenida.");
      }
    } catch {
      setLocalStoppingIds((prev) => { const n = { ...prev }; delete n[taskId]; return n; });
      setActionFeedback("Error al detener la tarea. Reintenta.");
      setStatusAnnouncement("No se pudo detener la tarea.");
    }
  };

  const handleStopAll = async () => {
    if (localStoppingAll) return;
    setActionFeedback(null);
    setLocalStoppingAll(true);
    setStatusAnnouncement("Deteniendo todas las tareas…");
    try {
      await client.request({ type: "stopAll" });
      setStatusAnnouncement("Todas las tareas fueron detenidas.");
    } catch {
      setLocalStoppingAll(false);
      setActionFeedback("No se pudieron detener todas las tareas. Reintenta.");
    }
  };

  const handleTakeOver = async (taskId: string) => {
    setActionFeedback(null);
    try {
      await client.request({ type: "takeOver", taskId });
      setStatusAnnouncement("Tú tienes el control de la tarea.");
    } catch {
      setActionFeedback("No se pudo tomar el control. Reintenta.");
    }
  };

  const handleHandBack = async (taskId: string) => {
    setActionFeedback(null);
    try {
      await client.request({ type: "handBack", taskId });
      setStatusAnnouncement("Control devuelto al asistente.");
    } catch {
      setActionFeedback("No se pudo devolver el control. Reintenta.");
    }
  };

  const handleStopRecording = async (taskId: string) => {
    if (localStoppingRecIds[taskId]) return;
    setLocalStoppingRecIds((prev) => ({ ...prev, [taskId]: true }));
    setStatusAnnouncement("Deteniendo grabación…");
    try {
      await client.request({ type: "stopRecording", taskId });
      setStatusAnnouncement("Grabación detenida.");
    } catch {
      setLocalStoppingRecIds((prev) => { const n = { ...prev }; delete n[taskId]; return n; });
      setActionFeedback("No se pudo detener la grabación. Reintenta.");
    }
  };

  const handleRetryConnection = async () => {
    setActionFeedback(null);
    await client.request({ type: "retryConnection" }).catch(() => {});
  };

  // ---------------------------------------------------------------- derived state (strict separation of connection, permission, task & recording)

  const diagMcp = mcpDiagnosis(context, sw.mcpSeenAt);
  const currentBotName = context?.bot?.name ?? null;
  const currentBotSlug = context?.bot?.slug ?? "";
  const currentBotEnabled = Boolean(
    currentBotSlug && (sw.allowAllBots ? !sw.blockedBots.includes(currentBotSlug) : sw.enabledBots.includes(currentBotSlug)),
  );
  const serverConnected = sw.paired && sw.wsState === "connected";
  const serverRevoked = sw.wsState === "revoked";
  const serverReconnecting = sw.paired && (sw.wsState === "reconnecting" || sw.wsState === "connecting");
  const serverUnavailable = sw.paired && !serverConnected && !serverReconnecting;

  // All 3+1 conditions must be confirmed simultaneously before promising that the bot can use the browser.
  const canBotUseBrowser = Boolean(
    sw.threebotPaired && serverConnected && context !== null && currentBotEnabled && diagMcp.ok,
  );

  const liveTasks = sw.tasks;
  const taskCount = liveTasks.length;
  const totalTabs = liveTasks.reduce((sum, t) => sum + Math.max(1, t.tabs.length), 0);
  const singleTask = taskCount === 1 ? liveTasks[0]! : null;

  const isTaskStopping = (t: SwTask) => Boolean(t.stopping || localStoppingIds[t.taskId] || localStoppingAll);
  const effectiveStates = new Set(liveTasks.map((t) => (isTaskStopping(t) ? "stopping" : t.state)));
  const hasMixedStates = taskCount > 1 && effectiveStates.size > 1;
  const anyHumanControl = liveTasks.some((t) => t.state === "human_control");

  let stripTone: VisualTone = "neutral";
  let stripHeadline = "";
  let stripSubnote: string | null = null;

  if (taskCount > 0) {
    if (singleTask) {
      const botLabel = context?.bot?.slug === singleTask.botSlug && currentBotName ? currentBotName : singleTask.botSlug;
      const tabLabel = plural(Math.max(1, singleTask.tabs.length), "pestaña", "pestañas");
      if (isTaskStopping(singleTask)) {
        stripTone = "stopping";
        stripHeadline = "Deteniendo…";
      } else if (singleTask.state === "human_control") {
        stripTone = "human";
        stripHeadline = `Tú tienes el control · ${tabLabel}`;
        if (!serverConnected) stripSubnote = "Sin conexión con el servidor; mantienes el control.";
      } else if (singleTask.state === "active") {
        stripTone = "working";
        stripHeadline = `${botLabel} está trabajando · ${tabLabel}`;
      } else if (singleTask.state === "paused_offline") {
        stripTone = "warning";
        stripHeadline = serverReconnecting
          ? `Tarea en pausa · reconectando (${tabLabel})`
          : `Tarea en pausa · sin conexión (${tabLabel})`;
      } else {
        stripTone = "neutral";
        stripHeadline = `La tarea está en espera · ${tabLabel}`;
      }
    } else {
      const counts = `${plural(taskCount, "tarea", "tareas")} · ${plural(totalTabs, "pestaña", "pestañas")}`;
      if (localStoppingAll || liveTasks.every((t) => isTaskStopping(t))) {
        stripTone = "stopping";
        stripHeadline = "Deteniendo…";
      } else if (hasMixedStates) {
        stripTone = anyHumanControl ? "human" : "working";
        stripHeadline = `${counts} · estados distintos`;
      } else if (effectiveStates.has("human_control")) {
        stripTone = "human";
        stripHeadline = `Tú tienes el control · ${counts}`;
      } else if (effectiveStates.has("active")) {
        stripTone = "working";
        stripHeadline = `Trabajando · ${counts}`;
      } else if (effectiveStates.has("paused_offline")) {
        stripTone = "warning";
        stripHeadline = `En pausa · sin conexión · ${counts}`;
      } else {
        stripTone = "neutral";
        stripHeadline = `En espera · ${counts}`;
      }
    }
  } else if (!sw.threebotPaired) {
    stripTone = "warning";
    stripHeadline = "Autoriza este navegador en Threebot";
  } else if (!sw.paired) {
    stripTone = "warning";
    stripHeadline = "Puedes chatear · Falta vincular el navegador con el servidor";
  } else if (serverRevoked) {
    stripTone = "warning";
    stripHeadline = "Puedes chatear · Este navegador fue revocado";
  } else if (serverReconnecting) {
    stripTone = "neutral";
    stripHeadline = "Puedes chatear · Reconectando el control del navegador…";
  } else if (serverUnavailable) {
    stripTone = "warning";
    stripHeadline = "Puedes chatear · El control del navegador no está disponible";
  } else if (context === null) {
    stripTone = "neutral";
    stripHeadline = "Comprobando disponibilidad…";
  } else if (canBotUseBrowser && currentBotName) {
    stripTone = "ready";
    stripHeadline = `${currentBotName} puede usar el navegador`;
  } else {
    stripTone = "warning";
    const who = currentBotName ?? "Este asistente";
    stripHeadline = `Navegador conectado · ${who} aún no puede usarlo`;
    stripSubnote = !currentBotEnabled
      ? "Habilítalo en este navegador para darle acceso."
      : diagMcp.shortReason
        ? `Motivo: ${diagMcp.shortReason}.`
        : null;
  }

  // Announce meaningful transitions to screen readers once (never flapping reconnects or timer ticks).
  const prevHeadlineRef = useRef<string>("");
  const prevRecordingRef = useRef<string | null>(null);
  useEffect(() => {
    const recId = activeRecordingTask?.recording?.recordingId ?? null;
    if (recId && prevRecordingRef.current !== recId) {
      setStatusAnnouncement("Grabación iniciada, sin audio.");
    } else if (!recId && prevRecordingRef.current) {
      setStatusAnnouncement("Grabación detenida.");
    }
    prevRecordingRef.current = recId;
  }, [activeRecordingTask?.recording?.recordingId]);

  useEffect(() => {
    const prev = prevHeadlineRef.current;
    prevHeadlineRef.current = stripHeadline;
    if (!prev || prev === stripHeadline) return;
    // Skip noisy intermediate checking/reconnecting flashes.
    if (/Comprobando|Reconectando/i.test(stripHeadline)) return;
    setStatusAnnouncement(stripHeadline);
  }, [stripHeadline]);

  // Theme variables synced from Threebot (or cached from last session); falls back to CSS media query.
  const effectiveTheme = context?.theme ?? cachedTheme;
  const rootThemeClass = effectiveTheme ? (effectiveTheme.dark ? "tb-theme-dark" : "tb-theme-light") : "tb-theme-auto";
  const rootThemeStyle = useMemo<CSSProperties>(() => {
    if (!effectiveTheme) return {};
    const vars: Record<string, string> = {};
    if (effectiveTheme.bg) vars["--tb-bg"] = effectiveTheme.bg;
    if (effectiveTheme.elevated) vars["--tb-elevated"] = effectiveTheme.elevated;
    if (effectiveTheme.card) vars["--tb-card"] = effectiveTheme.card;
    if (effectiveTheme.fg) vars["--tb-fg"] = effectiveTheme.fg;
    if (effectiveTheme.muted) vars["--tb-muted"] = effectiveTheme.muted;
    if (effectiveTheme.border) vars["--tb-border"] = effectiveTheme.border;
    if (effectiveTheme.borderStrong) vars["--tb-border-strong"] = effectiveTheme.borderStrong;
    if (effectiveTheme.danger) vars["--tb-danger"] = effectiveTheme.danger;
    if (effectiveTheme.success) vars["--tb-success"] = effectiveTheme.success;
    return vars as CSSProperties;
  }, [effectiveTheme]);

  const connectionDiagLabel = serverConnected
    ? "Conectado al servidor"
    : serverRevoked
      ? "Dispositivo revocado"
      : !sw.paired
        ? "Sin vincular"
        : serverReconnecting
          ? "Reconectando…"
          : "Sin conexión";

  const showTaskActionRow = taskCount > 0;
  const showQuickConnectAction =
    sw.threebotPaired && taskCount === 0 && (
      !sw.paired
      || serverRevoked
      || serverUnavailable
      || (serverConnected && context !== null && !canBotUseBrowser)
    );

  const recording = activeRecordingTask?.recording ?? null;
  const recordingStopping = Boolean(
    activeRecordingTask && (recording?.stopping || localStoppingRecIds[activeRecordingTask.taskId]),
  );

  return (
    <div className={`tb-root ${rootThemeClass}`} style={rootThemeStyle}>
      {/* Dedicated WCAG 2.2 status-message live region (never moves focus; excludes recording clock). */}
      <div className="tb-sr-only" role="status" aria-live="polite" aria-atomic="true">
        {statusAnnouncement}
      </div>

      {/* Unified top browser status region (1 quiet row at rest; 2 flexible rows during active tasks). */}
      <header className={`tb-strip tb-tone-${stripTone}`} aria-label="Estado del control del navegador">
        <div className="tb-strip-row">
          {taskCount > 0 ? (
            <button
              type="button"
              className="tb-strip-toggle"
              aria-expanded={detailOpen}
              aria-controls="tb-task-detail"
              onClick={() => setDetailOpen((v) => !v)}
            >
              <StatusIcon tone={stripTone} />
              <span className="tb-strip-text">{stripHeadline}</span>
              <ChevronIcon open={detailOpen} />
            </button>
          ) : (
            <div className="tb-strip-static">
              <StatusIcon tone={stripTone} />
              <span className="tb-strip-text">{stripHeadline}</span>
            </div>
          )}

          <button
            ref={settingsBtnRef}
            type="button"
            className={`tb-icon-btn ${settingsOpen ? "tb-icon-btn-active" : ""}`}
            aria-label="Ajustes del navegador"
            aria-expanded={settingsOpen}
            aria-controls="tb-settings-panel"
            title="Ajustes del navegador"
            onClick={() => setSettingsOpen((v) => !v)}
          >
            <SettingsIcon />
          </button>
        </div>

        {stripSubnote && (
          <p className="tb-strip-subnote">{stripSubnote}</p>
        )}

        {/* Quick next-step action when disconnected, unlinked, or bot not ready (only 1 clear step). */}
        {showQuickConnectAction && (
          <div className="tb-action-row">
            {!sw.paired && (
              <button type="button" className="tb-btn tb-btn-primary" onClick={() => setPairFormOpen((v) => !v)}>
                {pairFormOpen ? "Ocultar formulario" : "Vincular navegador"}
              </button>
            )}
            {sw.paired && serverRevoked && (
              <button type="button" className="tb-btn tb-btn-primary" onClick={() => setPairFormOpen(true)}>
                Volver a vincular
              </button>
            )}
            {sw.paired && serverUnavailable && !serverRevoked && (
              <button type="button" className="tb-btn" onClick={() => void handleRetryConnection()}>
                Reintentar conexión
              </button>
            )}
            {serverConnected && context !== null && !canBotUseBrowser && (
              currentBotSlug && !currentBotEnabled ? (
                <button type="button" className="tb-btn tb-btn-primary" onClick={() => void toggleBot(currentBotSlug)}>
                  Habilitar {currentBotName ?? currentBotSlug}
                </button>
              ) : (
                <button type="button" className="tb-btn" onClick={() => setSettingsOpen(true)}>
                  Ver diagnóstico
                </button>
              )
            )}
          </div>
        )}

        {/* Active task controls (Row 2, flexible wrap at 360-420 px, exact singular/plural wording). */}
        {showTaskActionRow && (
          <div className="tb-action-row">
            {singleTask ? (
              <>
                {singleTask.state !== "human_control" ? (
                  <button
                    type="button"
                    className="tb-btn"
                    aria-disabled={isTaskStopping(singleTask) || undefined}
                    onClick={() => { if (!isTaskStopping(singleTask)) void handleTakeOver(singleTask.taskId); }}
                  >
                    Tomar control
                  </button>
                ) : (
                  <button
                    type="button"
                    className="tb-btn tb-btn-primary"
                    aria-disabled={isTaskStopping(singleTask) || undefined}
                    onClick={() => { if (!isTaskStopping(singleTask)) void handleHandBack(singleTask.taskId); }}
                  >
                    Devolver control
                  </button>
                )}
                <button
                  type="button"
                  className="tb-btn tb-btn-danger"
                  aria-disabled={isTaskStopping(singleTask) || undefined}
                  onClick={() => { if (!isTaskStopping(singleTask)) void handleStopTask(singleTask.taskId); }}
                >
                  {isTaskStopping(singleTask) ? "Deteniendo…" : "Detener tarea"}
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="tb-btn"
                  aria-expanded={detailOpen}
                  aria-controls="tb-task-detail"
                  onClick={() => setDetailOpen((v) => !v)}
                >
                  {detailOpen ? "Ocultar detalle" : "Ver tareas"}
                </button>
                <button
                  type="button"
                  className="tb-btn tb-btn-danger"
                  aria-disabled={localStoppingAll || undefined}
                  onClick={() => { if (!localStoppingAll) void handleStopAll(); }}
                >
                  {localStoppingAll ? "Deteniendo…" : `Detener todo (${taskCount})`}
                </button>
              </>
            )}
          </div>
        )}

        {/* Simultaneous recording indicator: orthogonal to control state, always visible while recording. */}
        {activeRecordingTask && recording && (
          <div className="tb-rec-bar" aria-label="Grabación de pantalla activa">
            <div className="tb-rec-info">
              <RecIcon />
              <span>
                {recordingStopping ? "Deteniendo grabación…" : "Grabando · sin audio · "}
                {!recordingStopping && (
                  <time className="tb-rec-clock">{formatDuration(nowTick - recording.startedAt)}</time>
                )}
              </span>
            </div>
            <button
              type="button"
              className="tb-btn tb-btn-danger"
              aria-disabled={recordingStopping || undefined}
              onClick={() => { if (!recordingStopping) void handleStopRecording(activeRecordingTask.taskId); }}
            >
              {recordingStopping ? "Deteniendo…" : "Detener grabación"}
            </button>
          </div>
        )}

        {actionFeedback && (
          <p className="tb-error" role="alert">{actionFeedback}</p>
        )}

        {/* Expanded per-task detail (sites, tabs, individual actions). */}
        {taskCount > 0 && detailOpen && (
          <div id="tb-task-detail" className="tb-detail">
            {liveTasks.map((task) => {
              const stopping = isTaskStopping(task);
              const host = task.tabs[0]?.host || task.lockedOrigin || "Sin sitio";
              const tabCountLabel = plural(Math.max(1, task.tabs.length), "pestaña", "pestañas");
              return (
                <div key={task.taskId} className="tb-detail-card">
                  <div className="tb-detail-meta">
                    <span className="tb-detail-title">
                      {task.botSlug} · {host}
                    </span>
                    <span className="tb-detail-sub">
                      {task.kind === "shared" ? "Pestaña compartida" : "Grupo propio"} · {tabCountLabel} · {taskStateLabel(task)}
                    </span>
                    {task.state === "human_control" && (
                      <span className="tb-detail-note">
                        El asistente no puede actuar hasta que le devuelvas el control.
                      </span>
                    )}
                    {task.tabs.length > 1 && (
                      <ul className="tb-detail-tabs">
                        {task.tabs.map((tb) => (
                          <li key={tb.tabId}>{tb.host || tb.origin || `Pestaña ${tb.tabId}`}</li>
                        ))}
                      </ul>
                    )}
                  </div>
                  {taskCount > 1 && (
                    <div className="tb-action-row">
                      {task.state !== "human_control" ? (
                        <button
                          type="button"
                          className="tb-btn"
                          aria-disabled={stopping || undefined}
                          onClick={() => { if (!stopping) void handleTakeOver(task.taskId); }}
                        >
                          Tomar control ({host})
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="tb-btn tb-btn-primary"
                          aria-disabled={stopping || undefined}
                          onClick={() => { if (!stopping) void handleHandBack(task.taskId); }}
                        >
                          Devolver control ({host})
                        </button>
                      )}
                      <button
                        type="button"
                        className="tb-btn tb-btn-danger"
                        aria-disabled={stopping || undefined}
                        onClick={() => { if (!stopping) void handleStopTask(task.taskId); }}
                      >
                        {stopping ? "Deteniendo…" : `Detener (${host})`}
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </header>

      {/* Host permission missing recovery (e.g. after upgrade or manual permission revoke in Chrome). */}
      {sw.threebotPaired && (sw.hostPermissionMissing || embedStatus?.dnrReason === "host_permission_missing") && (
        <section className="tb-assistant" aria-label="Permiso de acceso requerido">
          <div className="tb-card">
            <p className="tb-card-title"><strong>Falta permiso del navegador para {threebotOrigin}</strong></p>
            <p className="tb-hint">
              Tu navegador sigue emparejado, pero necesita permiso de sitio para cargar Threebot en este panel.
            </p>
            {setupError && <p className="tb-error" role="alert">{setupError}</p>}
            <button type="button" className="tb-btn tb-btn-primary" onClick={() => void authorizeHostPermission()}>
              Autorizar acceso a {threebotOrigin}
            </button>
          </div>
        </section>
      )}

      {/* Step 1 only: Threebot server selection (local vs remote) & browser authorization card. */}
      {!sw.threebotPaired && (
        <section className="tb-assistant" aria-label="Conectar Threebot">
          <div className="tb-card">
            <p className="tb-card-title"><strong>Paso 1 · Conectar con Threebot</strong></p>
            <div className="tb-mode-tabs" role="tablist" aria-label="Ubicación de Threebot">
              <button
                type="button"
                role="tab"
                aria-selected={setupMode === "local"}
                className={`tb-btn${setupMode === "local" ? " tb-btn-primary" : ""}`}
                onClick={() => { setSetupMode("local"); setSetupError(null); }}
              >
                En este equipo
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={setupMode === "remote"}
                className={`tb-btn${setupMode === "remote" ? " tb-btn-primary" : ""}`}
                onClick={() => { setSetupMode("remote"); setSetupError(null); }}
              >
                Otro servidor
              </button>
            </div>

            {setupMode === "local" ? (
              <>
                <p className="tb-hint">
                  {localProbe === "checking" && "Buscando Threebot en este equipo (http://127.0.0.1:3780)…"}
                  {localProbe === "found" && "Threebot encontrado en http://127.0.0.1:3780. Autoriza este navegador una sola vez."}
                  {localProbe === "missing" && "No se detectó Threebot en http://127.0.0.1:3780. Ábrelo localmente o cambia a «Otro servidor»."}
                </p>
                <div className="tb-action-row">
                  <button
                    type="button"
                    className="tb-btn tb-btn-primary"
                    onClick={() => void approveInThreebot("http://127.0.0.1:3780/", "ws://127.0.0.1:3791/ws")}
                  >
                    Autorizar en Threebot local
                  </button>
                  {localProbe === "missing" && (
                    <button type="button" className="tb-btn" onClick={() => void probeLocalThreebot()}>
                      Reintentar
                    </button>
                  )}
                </div>
              </>
            ) : (
              <>
                <p className="tb-hint">
                  Indica las URLs de tu servidor remoto (por ejemplo Tailscale Serve o dominio HTTPS propio).
                </p>
                <label className="tb-field">URL de Threebot (HTTPS)
                  <input
                    value={remoteThreebotInput}
                    onChange={(e) => setRemoteThreebotInput(e.target.value)}
                    placeholder="https://my-server.ts.net:10005/"
                  />
                </label>
                <label className="tb-field">URL del bridge (WSS)
                  <input
                    value={remoteBridgeInput}
                    onChange={(e) => setRemoteBridgeInput(e.target.value)}
                    placeholder="wss://my-server.ts.net:10007/ws"
                  />
                </label>
                <button
                  type="button"
                  className="tb-btn tb-btn-primary"
                  disabled={!remoteThreebotInput.trim()}
                  onClick={() => void approveInThreebot(remoteThreebotInput, remoteBridgeInput || undefined)}
                >
                  Autorizar en Threebot
                </button>
              </>
            )}

            {approvingCode && (
              <>
                <p className="tb-code" role="status">
                  Código de verificación: <strong>{approvingCode}</strong> — comprueba que coincide antes de pulsar Permitir.
                </p>
                <button
                  type="button"
                  className="tb-btn-link"
                  onClick={() => setManualPairOpen((v) => !v)}
                >
                  {manualPairOpen ? "Ocultar token manual" : "¿Dominio propio? Pegar token manual"}
                </button>
                {manualPairOpen && (
                  <div className="tb-always-step">
                    <label className="tb-field">Token de un solo uso (tbpair1.…)
                      <input
                        value={manualPairToken}
                        onChange={(e) => setManualPairToken(e.target.value)}
                        placeholder="tbpair1.…"
                        autoComplete="off"
                      />
                    </label>
                    <button
                      type="button"
                      className="tb-btn tb-btn-primary"
                      disabled={!manualPairToken.trim()}
                      onClick={() => void submitManualPairToken()}
                    >
                      Completar autorización
                    </button>
                  </div>
                )}
              </>
            )}
            {setupError && <p className="tb-error" role="alert">{setupError}</p>}
          </div>
        </section>
      )}

      {/* Step 2 inline form: only when Threebot is paired AND user needs initial linking (or after explicit revocation). */}
      {sw.threebotPaired && (!sw.paired || serverRevoked) && pairFormOpen && (
        <section className="tb-assistant" aria-label="Vincular navegador con el servidor">
          <div className="tb-card">
            <p className="tb-card-title"><strong>Vincular navegador con el servidor</strong></p>
            <p className="tb-hint">
              Genera un código de un solo uso en el servidor con <code>node bridge/cli.mts pair --ttl 24h</code> y pégalo aquí. La vigencia solo aplica para canjear el código una vez; después el navegador queda vinculado hasta revocarlo.
            </p>
            <label className="tb-field">Servidor (WSS)
              <input value={pairUrl} onChange={(e) => setPairUrl(e.target.value)} />
            </label>
            <label className="tb-field">Código de vinculación
              <input value={pairCode} onChange={(e) => setPairCode(e.target.value)} autoComplete="off" />
            </label>
            {pairError && <p className="tb-error" role="alert">{pairError}</p>}
            <div className="tb-action-row">
              <button type="button" className="tb-btn tb-btn-primary" disabled={!pairCode.trim()} onClick={() => void doPairBridge()}>
                Vincular navegador
              </button>
              <button type="button" className="tb-btn" onClick={() => setPairFormOpen(false)}>
                Cancelar
              </button>
            </div>
          </div>
        </section>
      )}

      {/* Inline disclosure panel for 3+1 diagnosis & browser settings (in document flow; does not trap focus over iframe). */}
      {settingsOpen && (
        <section
          id="tb-settings-panel"
          ref={settingsDrawerRef}
          className="tb-settings-panel"
          aria-label="Diagnóstico y ajustes del navegador"
        >
          <div className="tb-menu-head">
            <strong>Diagnóstico y ajustes</strong>
            <button
              type="button"
              className="tb-btn"
              onClick={() => { setSettingsOpen(false); settingsBtnRef.current?.focus(); }}
            >
              Cerrar
            </button>
          </div>

          <ol className="tb-diag">
            <li>
              <span>{sw.threebotPaired ? "✓" : "○"} 1 · Navegador autorizado en Threebot</span>
              {!sw.threebotPaired && <button type="button" className="tb-btn" onClick={() => void approveInThreebot()}>Autorizar en Threebot</button>}
              {sw.threebotPaired && (
                <button type="button" className="tb-btn" onClick={() => { setApprovingCode(null); void client.request({ type: "forgetThreebotDevice" }).catch(() => {}); }}>
                  Olvidar en este navegador
                </button>
              )}
              {sw.threebotPaired && (
                <span className="tb-hint">Para revocarlo también en el servidor: Ajustes → Acceso remoto → Navegadores emparejados.</span>
              )}
            </li>
            <li>
              <span>{serverConnected ? "✓" : "○"} 2 · Conexión con el servidor — {connectionDiagLabel}{sw.wsError ? ` (${sw.wsError})` : ""}</span>
              {!sw.paired && (
                <button type="button" className="tb-btn" onClick={() => { setSettingsOpen(false); setPairFormOpen(true); }}>
                  Vincular navegador
                </button>
              )}
              {sw.paired && !serverConnected && !serverRevoked && (
                <button type="button" className="tb-btn" onClick={() => void handleRetryConnection()}>
                  Reintentar conexión
                </button>
              )}
              {sw.paired && (
                <button type="button" className="tb-btn" onClick={() => void client.request({ type: "forgetPairing" }).catch(() => {})}>
                  Olvidar vinculación
                </button>
              )}
            </li>
            <li>
              <span>{context?.bot && currentBotEnabled ? "✓" : "○"} 3 · Asistente permitido en este navegador{currentBotName ? ` — ${currentBotName}` : ""}</span>
              {context?.bot && (
                <button type="button" className="tb-btn" onClick={() => void toggleBot(context.bot!.slug)}>
                  {currentBotEnabled ? "Bloquear" : "Permitir"}
                </button>
              )}
            </li>
            <li>
              <span>{diagMcp.ok ? "✓" : "○"} 4 · Herramienta mybrowser — {diagMcp.text}</span>
            </li>
          </ol>

          <h3>Bots bloqueados</h3>
          <p className="tb-hint">
            Todos los bots con la herramienta mybrowser configurada pueden usar este navegador por defecto. Bloquea aquí cualquiera que quieras excluir.
          </p>
          {sw.blockedBots.length === 0 && <p className="tb-hint">Ningún bot bloqueado.</p>}
          <ul className="tb-bot-list">
            {sw.blockedBots.map((slug) => (
              <li key={slug}>
                <span>{slug}</span>
                <button type="button" className="tb-btn" onClick={() => void toggleBot(slug)}>Desbloquear</button>
              </li>
            ))}
          </ul>
          <div className="tb-row">
            <input value={botInput} onChange={(e) => setBotInput(e.target.value)} placeholder="slug-del-bot" aria-label="Identificador del bot a bloquear" />
            <button
              type="button"
              className="tb-btn"
              disabled={!/^[a-z0-9._-]+$/i.test(botInput.trim())}
              onClick={() => {
                const slug = botInput.trim();
                void client.request({ type: "disableBot", botSlug: slug }).catch(() => {});
                setBotInput("");
              }}
            >
              Bloquear
            </button>
          </div>

          <h3>Permisos guardados (JS y archivos)</h3>
          <p className="tb-hint">Los dominios sensibles siempre piden confirmación 1 a 1 aunque exista un permiso guardado.</p>
          {sw.savedGrants.length === 0 ? (
            <p className="tb-hint">No hay permisos guardados.</p>
          ) : (
            <>
              <ul className="tb-grant-list">
                {sw.savedGrants.map((g) => (
                  <li key={g.id}>
                    <span className="tb-grant-meta">
                      <strong>{g.botSlug}</strong> · {g.action === "evaluate" ? "Ejecutar código" : "Subir archivos"} · {g.scope === "all" ? "Todos los sitios" : (g.origin || "Sitio")}
                    </span>
                    <button
                      type="button"
                      className="tb-btn"
                      onClick={() => {
                        void client.request({ type: "revokeGrant", id: g.id }).catch(() => {});
                        setStatusAnnouncement("Permiso guardado revocado.");
                      }}
                    >
                      Revocar
                    </button>
                  </li>
                ))}
              </ul>
              <button
                type="button"
                className="tb-btn tb-btn-danger"
                onClick={() => {
                  void client.request({ type: "revokeAllGrants" }).catch(() => {});
                  setStatusAnnouncement("Todos los permisos guardados fueron revocados.");
                }}
              >
                Revocar todos
              </button>
            </>
          )}

          <h3>Dominios (vacíos por defecto)</h3>
          <p className="tb-hint">Vacío = sin bloqueos ni confirmaciones extra por dominio. Se mantiene siempre el bloqueo de esquemas internos del navegador.</p>
          <label className="tb-field">Bloqueados (uno por línea)
            <textarea value={blockedText} onChange={(e) => setBlockedText(e.target.value)} rows={2} />
          </label>
          <label className="tb-field">Sensibles — piden confirmación y bloquean capturas/grabación (uno por línea)
            <textarea value={sensitiveText} onChange={(e) => setSensitiveText(e.target.value)} rows={2} />
          </label>
          <label className="tb-check">
            <input type="checkbox" checked={compatText} onChange={(e) => setCompatText(e.target.checked)} />
            Modo compatibilidad: autenticar todas las pestañas de Threebot de este perfil
          </label>
          {compatText && (
            <p className="tb-warn" role="alert">
              Riesgo: sin acotar por pestaña, cualquier pestaña de Threebot de este perfil quedará autenticada con la credencial del dispositivo. Actívalo solo si tu navegador no puede acotar por panel.
            </p>
          )}
          <div className="tb-action-row">
            <button type="button" className="tb-btn tb-btn-primary" onClick={() => void saveDomainSettings()}>
              Guardar ajustes
            </button>
          </div>
        </section>
      )}

      <main className="tb-frame-wrap">
        {iframeAllowed && iframeSrc ? (
          <iframe
            key={frameKey}
            ref={iframeRef}
            className="tb-frame"
            src={iframeSrc}
            title="Chat de Threebot"
            onLoad={onIframeLoad}
          />
        ) : (
          <p className="tb-hint tb-frame-wait">
            {sw.threebotPaired ? "Cargando Threebot…" : "Autoriza este navegador arriba para abrir Threebot."}
          </p>
        )}
      </main>

      {sw.pendingConfirmations.map((conf) => {
        const canPersist = Boolean(conf.grantAction && !conf.sensitive);
        const showingAlways = canPersist && alwaysOpenForId === conf.id;
        const respondConfirm = (decision: "denied" | "allowed" | "task" | "always_origin" | "always_all") => {
          setAlwaysOpenForId(null);
          setAlwaysScope("");
          void client.request({ type: "confirmResult", id: conf.id, decision, approved: decision !== "denied" }).catch(() => {});
        };
        return (
          <div key={conf.id} className="tb-confirm" role="alertdialog" aria-modal="true" aria-label="Confirmación requerida">
            <p>
              <strong>{conf.botSlug}</strong> quiere: {conf.actionLabel}
              {conf.host ? ` en ${conf.host}` : ""}
            </p>
            {conf.detail && (
              <pre className="tb-confirm-detail">
                {conf.detail.replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`)}
              </pre>
            )}
            {!showingAlways ? (
              <>
                <div className="tb-action-row">
                  <button type="button" className="tb-btn" onClick={() => respondConfirm("denied")}>
                    Denegar
                  </button>
                  <button type="button" className="tb-btn tb-btn-primary" onClick={() => respondConfirm("allowed")}>
                    Esta vez
                  </button>
                </div>
                {canPersist && (
                  <>
                    <button type="button" className="tb-btn tb-btn-full" onClick={() => respondConfirm("task")}>
                      Permitir durante esta tarea
                    </button>
                    <button
                      type="button"
                      className="tb-btn-link"
                      onClick={() => { setAlwaysOpenForId(conf.id); setAlwaysScope(""); }}
                    >
                      Permitir siempre…
                    </button>
                  </>
                )}
              </>
            ) : (
              <div className="tb-always-step">
                <p>
                  <strong>
                    Permitir siempre a {conf.botSlug} ({conf.grantAction === "evaluate" ? "ejecutar código" : "subir archivos"})
                  </strong>
                </p>
                <label className="tb-radio-row">
                  <input
                    type="radio"
                    name={`always-scope-${conf.id}`}
                    checked={alwaysScope === "origin"}
                    onChange={() => setAlwaysScope("origin")}
                  />
                  <span>Solo en {conf.host || conf.origin}</span>
                </label>
                {conf.grantAction !== "upload" && (
                  <label className="tb-radio-row">
                    <input
                      type="radio"
                      name={`always-scope-${conf.id}`}
                      checked={alwaysScope === "all"}
                      onChange={() => setAlwaysScope("all")}
                    />
                    <span>En todos los sitios (excepto dominios sensibles)</span>
                  </label>
                )}
                <p className="tb-hint">
                  Los dominios sensibles siempre requieren confirmación. Puedes revocar este permiso en cualquier momento en «···».
                </p>
                <div className="tb-action-row">
                  <button
                    type="button"
                    className="tb-btn"
                    onClick={() => { setAlwaysOpenForId(null); setAlwaysScope(""); }}
                  >
                    Cancelar
                  </button>
                  <button
                    type="button"
                    className="tb-btn tb-btn-primary"
                    disabled={!alwaysScope}
                    onClick={() => respondConfirm(alwaysScope === "origin" ? "always_origin" : "always_all")}
                  >
                    Guardar permiso y permitir
                  </button>
                </div>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
