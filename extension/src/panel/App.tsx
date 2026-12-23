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
import {
  encodeSetupCode,
  isLoopbackHost,
  normalizeBridgeWssUrl,
  normalizeShortCode,
  normalizeThreebotUrl,
  parseSetupCode,
} from "../../../shared/setup-code.mts";
import {
  MCP_REVEAL_MAX_MS,
  MCP_SECRET_TTL_MS,
  deriveSetupComplete,
  expireMcpSecretIfDue,
  isBotAllowed,
  markMcpCardRegistered,
  maskMcpCardOnHidden,
  mcpDiagnosis,
  normalizeManualSlug,
} from "./panel-logic.mts";

// Side Panel shell v0.9.0: single "code-first" connection screen (local probe only adds
// shortcuts), SW-owned approval attempt, compact non-destructive MCP guide, neutral
// permission modal, and live MCP diagnosis synced with Threebot.

interface EmbedStatus {
  ok?: boolean;
  dnrReady: boolean;
  dnrReason?: string | null;
  threebotPaired: boolean;
  panelTabId: number | null;
  compatAllTabs: boolean;
}

const LAST_THEME_STORAGE_KEY = "tbLastEmbedTheme";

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

// ---------------------------------------------------------------- v0.9.0 onboarding / local probe / MCP help

interface LocalBridgeProbe {
  ok: true;
  wssUrl: string;
  threebotUrl: string | null;
  setupPending: boolean;
}

interface LocalThreebotProbe {
  ok: true;
  url: string;
  version: string;
}

interface LocalProbeState {
  phase: "checking" | "ready" | "missing";
  bridge: LocalBridgeProbe | null;
  threebot: LocalThreebotProbe | null;
}

type WizardView = "code" | "approve";

interface ReadyCodeInput {
  kind: "ready";
  source: "setup" | "short";
  threebotUrl: string;
  bridgeWssUrl: string;
  code: string;
  exp: number | null;
  expectedThreebotOrigin: string;
  sameHost: boolean;
  hostsDiffer: boolean;
  reinforcedWarning: boolean;
  expiresInMin: number | null;
}

interface PendingCodeInput {
  kind: "empty" | "invalid" | "expired" | "short_no_local" | "short_checking";
  error: string | null;
}

type CodeInputState = ReadyCodeInput | PendingCodeInput;

interface McpConfigData {
  botSlug: string;
  serverName: string;
  transport: string;
  mcpUrl: string;
  mcpUrlScope: string;
  headerName: string;
  headerValue: string | null;
}

type McpCheckState = "idle" | "checking" | "registered" | "missing" | "disabled" | "disabled_help" | "unknown";

interface McpCardState {
  mode: "embed" | "manual";
  slug: string;
  name: string | null;
  loading: boolean;
  data: McpConfigData | null;
  errorCode: string | null;
  errorMessage: string | null;
  revealed: boolean;
  copiedField: "name" | "type" | "url" | "headerName" | "value" | null;
  copyStatus: string;
  checkState: McpCheckState;
  checkMessage: string;
  manualSlugInput: string;
  manualError: string | null;
  fetchedAt: number | null;
  secretState: "live" | "expired";
  success: boolean;
}

const PROBE_TIMEOUT_MS = 1500;
const MCP_COPY_RESET_MS = 2000;

function hostLabel(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    return u.host || u.hostname;
  } catch {
    return rawUrl;
  }
}

function hostnameLabel(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return rawUrl.toLowerCase();
  }
}

async function fetchJsonWithTimeout(url: string, timeoutMs: number): Promise<{ status: number | null; json: any | null }> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal, cache: "no-store", credentials: "omit" });
    let json: any = null;
    try { json = await res.json(); } catch { json = null; }
    return { status: res.status, json };
  } catch {
    return { status: null, json: null };
  } finally {
    clearTimeout(timer);
  }
}

async function probeBridgeOnHost(host: string): Promise<LocalBridgeProbe | null> {
  const res = await fetchJsonWithTimeout(`http://${host}:3791/health`, PROBE_TIMEOUT_MS);
  if (res.status === 200 && res.json && res.json.ok === true && res.json.protocol === 2) {
    let threebotUrl: string | null = null;
    if (typeof res.json.threebotUrl === "string") {
      const checked = normalizeThreebotUrl(res.json.threebotUrl);
      if (checked.ok) threebotUrl = checked.url;
    }
    return {
      ok: true,
      wssUrl: `ws://${host}:3791/ws`,
      threebotUrl,
      setupPending: res.json.setupPending === true,
    };
  }
  return null;
}

async function probeBridge(): Promise<LocalBridgeProbe | null> {
  return (await probeBridgeOnHost("127.0.0.1")) ?? (await probeBridgeOnHost("localhost"));
}

async function probeThreebotAt(baseUrl: string): Promise<LocalThreebotProbe | null> {
  const origin = originOf(baseUrl);
  if (!origin) return null;
  const res = await fetchJsonWithTimeout(`${origin}/api/health`, PROBE_TIMEOUT_MS);
  if (res.status === 200 && res.json && res.json.ok === true && typeof res.json.version === "string") {
    return { ok: true, url: `${origin}/`, version: res.json.version };
  }
  return null;
}

async function probeThreebotDefault(): Promise<LocalThreebotProbe | null> {
  return (await probeThreebotAt("http://127.0.0.1:3780/")) ?? (await probeThreebotAt("http://localhost:3780/"));
}

async function probeLocalServices(): Promise<{ bridge: LocalBridgeProbe | null; threebot: LocalThreebotProbe | null }> {
  // Ada §4: parallel probes, localhost fallback, 1.5 s timeout, JSON shape validation.
  const [bridgeResult, threebotResult] = await Promise.allSettled([probeBridge(), probeThreebotDefault()]);
  const bridge = bridgeResult.status === "fulfilled" ? bridgeResult.value : null;
  let threebot = threebotResult.status === "fulfilled" ? threebotResult.value : null;
  if (bridge?.threebotUrl) {
    const checked = normalizeThreebotUrl(bridge.threebotUrl);
    if (checked.ok && isLoopbackHost(new URL(checked.url).hostname)) {
      // Bridge-announced loopback Threebot URL (covers custom ports).
      threebot = await probeThreebotAt(checked.url);
    }
  }
  return { bridge, threebot };
}

async function probeEmbedCapability(threebotUrl: string): Promise<"present" | "absent"> {
  const origin = originOf(threebotUrl);
  if (!origin) return "absent";
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 4000);
  try {
    const res = await fetch(`${origin}/api/browser-devices/self`, {
      method: "GET",
      credentials: "omit",
      cache: "no-store",
      signal: ctrl.signal,
    });
    if (res.status === 401) return "present";
    if (res.status === 200) {
      try { await res.json(); return "present"; } catch { return "absent"; }
    }
    return "absent";
  } catch {
    return "absent";
  } finally {
    clearTimeout(timer);
  }
}

function permissionOriginsForThreebot(threebotUrl: string): string[] | null {
  let u: URL;
  try { u = new URL(threebotUrl); } catch { return null; }
  if (u.hostname === "127.0.0.1" || u.hostname === "localhost") return null;
  const wsScheme = u.protocol === "https:" ? "wss:" : "ws:";
  return [`${u.protocol}//${u.host}/*`, `${wsScheme}//${u.host}/*`];
}

function isFamiliarSetupPair(threebotUrl: string, bridgeWssUrl: string): boolean {
  let t: URL;
  let b: URL;
  try {
    t = new URL(threebotUrl);
    b = new URL(bridgeWssUrl);
  } catch {
    return false;
  }
  const th = t.hostname.toLowerCase();
  const bh = b.hostname.toLowerCase();
  // ARGUS-45: only loopback is local. A *.ts.net host can be exposed by anyone via
  // Funnel, so remote hosts always keep the reinforced warning + reminder.
  return isLoopbackHost(th) && isLoopbackHost(bh);
}

function evaluateCodeInput(raw: string, probe: LocalProbeState): CodeInputState {
  const s = raw.trim();
  if (!s) return { kind: "empty", error: null };
  if (s.startsWith("tbsetup1.")) {
    const parsed = parseSetupCode(s, Date.now());
    if (!parsed.ok) {
      if (parsed.error === "expired") {
        return { kind: "expired", error: "Este código ya no sirve. Genera uno nuevo y vuelve a intentarlo." };
      }
      return { kind: "invalid", error: "Este código no parece válido. Copia el que empieza por tbsetup1." };
    }
    const v = parsed.value;
    const hostsDiffer = !v.sameHost;
    const familiar = !hostsDiffer && isFamiliarSetupPair(v.threebotUrl, v.bridgeWssUrl);
    return {
      kind: "ready",
      source: "setup",
      threebotUrl: v.threebotUrl,
      bridgeWssUrl: v.bridgeWssUrl,
      code: v.code,
      exp: v.exp,
      expectedThreebotOrigin: originOf(v.threebotUrl),
      sameHost: v.sameHost,
      hostsDiffer,
      reinforcedWarning: !familiar,
      expiresInMin: Math.max(0, Math.ceil((v.exp * 1000 - Date.now()) / 60000)),
    };
  }
  const shortCode = normalizeShortCode(s);
  if (shortCode) {
    if (probe.phase === "checking") {
      return { kind: "short_checking", error: "Buscando Threebot en este equipo…" };
    }
    if (!probe.bridge) {
      return { kind: "short_no_local", error: "Pega el código que empieza por tbsetup1." };
    }
    const threebotUrl = probe.bridge.threebotUrl || probe.threebot?.url || "http://127.0.0.1:3780/";
    const checkedThreebot = normalizeThreebotUrl(threebotUrl);
    if (!checkedThreebot.ok) {
      return { kind: "invalid", error: "Este código no parece válido. Copia el que empieza por tbsetup1." };
    }
    const tName = hostnameLabel(checkedThreebot.url);
    const bName = hostnameLabel(probe.bridge.wssUrl);
    const bothLoop = isLoopbackHost(tName) && isLoopbackHost(bName);
    const hostsDiffer = tName !== bName && !bothLoop;
    return {
      kind: "ready",
      source: "short",
      threebotUrl: checkedThreebot.url,
      bridgeWssUrl: probe.bridge.wssUrl,
      code: shortCode,
      exp: null,
      expectedThreebotOrigin: originOf(checkedThreebot.url),
      sameHost: !hostsDiffer,
      hostsDiffer,
      reinforcedWarning: hostsDiffer || !isFamiliarSetupPair(checkedThreebot.url, probe.bridge.wssUrl),
      expiresInMin: null,
    };
  }
  return { kind: "invalid", error: "Este código no parece válido. Copia el que empieza por tbsetup1." };
}

function mcpConfigErrorMessage(code: string, slug: string, name: string | null): string {
  const who = name || slug;
  switch (code) {
    case "bot_revoked":
      return "Este Bot fue desactivado en el servidor; reactívalo allí.";
    case "bot_not_enabled":
      return `${who} está bloqueado en este navegador. Actívalo en los ajustes del navegador y vuelve a intentarlo.`;
    case "scope_missing":
      return "Este navegador no tiene permiso para el control.";
    case "operation_not_allowed":
      return `Actualiza el puente para ver los datos aquí; mientras tanto: npm run bot-token -- ${slug}`;
    case "rate_limited":
      return "Demasiadas solicitudes. Espera un momento e inténtalo de nuevo.";
    case "invalid_arguments":
      return "Identificador de Bot inválido.";
    case "no_gesture":
      return "No se pudo verificar el clic. Inténtalo de nuevo.";
    case "device_offline":
    case "timeout":
    case "offline":
      return "No pudimos obtener estos datos automáticamente. Consulta la configuración del servidor.";
    default:
      return "No pudimos obtener estos datos automáticamente. Consulta la configuración del servidor.";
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
    case "active": return task.acting ? "trabajando" : "en espera";
    case "standby": return task.acting ? "trabajando" : "en espera";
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
  const rootRef = useRef<HTMLDivElement | null>(null);
  const mcpTitleRef = useRef<HTMLHeadingElement | null>(null);

  const [sw, setSw] = useState<SwState>(INITIAL_STATE);
  const swRef = useRef(sw);
  useEffect(() => { swRef.current = sw; }, [sw]);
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
  const [setupError, setSetupError] = useState<string | null>(null);
  const [manualPairOpen, setManualPairOpen] = useState(false);
  const [manualPairToken, setManualPairToken] = useState("");
  // v0.9.0 single code-first onboarding + SW-owned approval attempt
  const [wizardView, setWizardView] = useState<WizardView>("code");
  const [onboardingOverride, setOnboardingOverride] = useState(false);
  const [myAttemptId, setMyAttemptId] = useState<string | null>(null);
  const [approvalUrl, setApprovalUrl] = useState<string | null>(null);
  const [localProbe, setLocalProbe] = useState<LocalProbeState>({ phase: "checking", bridge: null, threebot: null });
  const [codeInput, setCodeInput] = useState("");
  const [activating, setActivating] = useState(false);
  const [commandCopied, setCommandCopied] = useState<"idle" | "copied" | "failed">("idle");
  const [noCodeOpen, setNoCodeOpen] = useState(false);
  const [manualAdvancedOpen, setManualAdvancedOpen] = useState(false);
  const [manualAdvancedThreebot, setManualAdvancedThreebot] = useState("");
  const [manualAdvancedBridge, setManualAdvancedBridge] = useState("");
  const [manualAdvancedCode, setManualAdvancedCode] = useState("");
  const [manualAdvancedError, setManualAdvancedError] = useState<string | null>(null);
  // v0.9.0 MCP config guide card (secret lives only in React state, never storage/logs)
  const [mcpCard, setMcpCard] = useState<McpCardState | null>(null);
  const [manualBotSlug, setManualBotSlug] = useState("");
  const [alwaysOpenForId, setAlwaysOpenForId] = useState<string | null>(null);
  const [alwaysScope, setAlwaysScope] = useState<"origin" | "all" | "">("");
  const [confirmMoreOpen, setConfirmMoreOpen] = useState(false);
  const [confirmDetailOpen, setConfirmDetailOpen] = useState(false);
  const confirmBackdropRef = useRef<HTMLDivElement | null>(null);
  const confirmCardRef = useRef<HTMLDivElement | null>(null);
  const confirmDenyRef = useRef<HTMLButtonElement | null>(null);
  const confirmPrevFocusRef = useRef<HTMLElement | null>(null);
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
  const setupComplete = deriveSetupComplete(sw.paired, sw.threebotPaired, sw.embedMode);
  const connectedNoEmbed = setupComplete && !sw.threebotPaired && sw.embedMode === "absent";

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

  // v0.9.0 approval attempt (SW-owned): the view derives from attemptId + status,
  // never from the boolean `threebotPaired` (fixes the re-authorization freeze).
  useEffect(() => {
    const approval = sw.threebotApproval;
    if (!myAttemptId || !approval) return;
    if (approval.attemptId !== myAttemptId) return;
    if (approval.status === "approved") {
      setStatusAnnouncement("Chat integrado listo.");
      setMyAttemptId(null);
      setApprovalUrl(null);
      setWizardView("code");
      setOnboardingOverride(false);
      bumpedForPairRef.current = false;
    }
  }, [myAttemptId, sw.threebotApproval?.attemptId, sw.threebotApproval?.status]);

  // Reset transient onboarding/approval states when pairing is forgotten.
  useEffect(() => {
    if (sw.paired) return;
    setMyAttemptId(null);
    setApprovalUrl(null);
    setWizardView("code");
    setOnboardingOverride(false);
  }, [sw.paired]);

  // v0.9.0 reliable local detection (Ada §4): parallel probes, localhost fallback,
  // 1.5 s timeout, one automatic retry after 2 s, re-probe on focus/visibilitychange.
  const localProbeSeq = useRef(0);
  const localRetryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const runLocalProbeRef = useRef<(retry?: boolean) => Promise<void>>(async () => {});
  const runLocalProbe = useCallback(async (retry = false) => {
    const seq = ++localProbeSeq.current;
    if (localRetryTimer.current) {
      clearTimeout(localRetryTimer.current);
      localRetryTimer.current = null;
    }
    setLocalProbe((prev) => ({ ...prev, phase: "checking" }));
    const result = await probeLocalServices();
    if (seq !== localProbeSeq.current) return;
    if (!result.bridge && !result.threebot && !retry) {
      // Do not declare "not found" until the automatic retry is exhausted.
      localRetryTimer.current = setTimeout(() => {
        localRetryTimer.current = null;
        void runLocalProbeRef.current(true);
      }, 2000);
      return;
    }
    setLocalProbe({
      phase: result.bridge || result.threebot ? "ready" : "missing",
      bridge: result.bridge,
      threebot: result.threebot,
    });
  }, []);
  runLocalProbeRef.current = runLocalProbe;

  const approvalFlowActive = wizardView === "approve" && Boolean(myAttemptId) && sw.threebotApproval?.status !== "approved";
  const onboardingActive = !setupComplete || onboardingOverride || approvalFlowActive;
  const showOnboarding = approvalFlowActive || (onboardingActive && sw.tasks.length === 0);

  useEffect(() => {
    if (!showOnboarding || wizardView === "approve") return;
    void runLocalProbeRef.current();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showOnboarding, wizardView]);

  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === "visible" && onboardingActive && wizardView !== "approve") {
        void runLocalProbeRef.current();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      if (localRetryTimer.current) {
        clearTimeout(localRetryTimer.current);
        localRetryTimer.current = null;
      }
    };
  }, [onboardingActive, wizardView]);

  // Persist Embed v3 capability on each panel opening (non-blocking): absent/upstream
  // reaches setupComplete without an embedded chat; present offers the approval step.
  useEffect(() => {
    if (!sw.paired) return;
    let cancelled = false;
    void (async () => {
      const mode = await probeEmbedCapability(sw.threebotUrl);
      if (cancelled) return;
      if (swRef.current.embedMode === mode) return;
      await client.request({ type: "setEmbedMode", embedMode: mode }).catch(() => {});
    })();
    return () => { cancelled = true; };
  }, [client, sw.paired, sw.threebotUrl]);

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

  const postActiveTab = useCallback(async () => {
    const iframe = iframeRef.current;
    if (!iframe?.contentWindow || !threebotOrigin) return;
    const ctx = contextRef.current;
    const active = await client.request<any>({ type: "getActiveTab" }).catch(() => null);
    const botSlug = ctx?.bot?.slug ?? "";
    const botEnabled = isBotAllowed(
      swRef.current.allowAllBots,
      swRef.current.blockedBots,
      swRef.current.enabledBots,
      botSlug,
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
        const raw = event.data as { bot?: { slug?: unknown } } | null;
        if (msg.bot === null && raw && typeof raw.bot === "object" && raw.bot !== null && typeof raw.bot.slug === "string") {
          void client.request({
            type: "logPanelEvent",
            message: `Se descartó un Bot con slug no canónico: ${raw.bot.slug.slice(0, 64)}`,
          }).catch(() => {});
        }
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

  // Retry ext:hello while the iframe is allowed but Threebot has not yet replied with
  // threebot:context (initBrowserEmbed() awaits /api/browser-devices/self asynchronously,
  // so the single onLoad hello can arrive before Threebot installs its message listener).
  useEffect(() => {
    if (!iframeAllowed || !iframeSrc || context !== null || !threebotOrigin) return;
    let attempts = 0;
    const sendHello = () => {
      const iframe = iframeRef.current;
      if (!iframe?.contentWindow) return;
      postToThreebot(iframe.contentWindow, threebotOrigin, {
        v: EMBED_PROTOCOL_VERSION, type: "ext:hello",
        extensionVersion: chrome.runtime.getManifest().version ?? "",
        protocol: EMBED_PROTOCOL_VERSION,
      });
    };
    const timer = setInterval(() => {
      attempts += 1;
      sendHello();
      if (attempts >= 12) clearInterval(timer);
    }, 750);
    return () => clearInterval(timer);
  }, [iframeAllowed, iframeSrc, context, threebotOrigin]);

  const onIframeLoad = useCallback(() => {
    const iframe = iframeRef.current;
    if (!iframe?.contentWindow || !threebotOrigin) return;
    postToThreebot(iframe.contentWindow, threebotOrigin, {
      v: EMBED_PROTOCOL_VERSION, type: "ext:hello",
      extensionVersion: chrome.runtime.getManifest().version ?? "",
      protocol: EMBED_PROTOCOL_VERSION,
    });
  }, [threebotOrigin]);

  const activatingRef = useRef(false);
  const mcpOpenerRef = useRef<HTMLElement | null>(null);
  const mcpCopyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mcpCheckTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mcpSecretTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mcpRevealTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wizardTitleRef = useRef<HTMLHeadingElement | null>(null);
  const commandResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const requestOriginAccess = async (origin: string): Promise<boolean> => {
    if (!origin) return false;
    let u: URL;
    try { u = new URL(origin); } catch { return false; }
    if (u.hostname === "127.0.0.1" || u.hostname === "localhost") return true;
    if (typeof chrome === "undefined" || !chrome.permissions?.request) return true;
    const wsScheme = u.protocol === "https:" ? "wss:" : "ws:";
    try {
      // ADA-09: request https:// and its ws(s) twin in a single permissions.request call.
      return await chrome.permissions.request({ origins: [`${u.protocol}//${u.host}/*`, `${wsScheme}//${u.host}/*`] });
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

  const beginThreebotApproval = useCallback(async (): Promise<boolean> => {
    setSetupError(null);
    const res = await client.request<any>({ type: "beginThreebotPairing" }).catch(() => null);
    if (!res?.ok) {
      const code = typeof res?.error === "string" ? res.error : "";
      const map: Record<string, string> = {
        host_permission_missing: "Permite el acceso a Threebot para continuar. Puedes volver a intentarlo.",
        not_paired: "Primero vincula el navegador con el servidor.",
        embed_absent: "Esta versión de Threebot no permite abrir el chat aquí.",
        invalid_threebot_url: "La dirección de Threebot no es válida.",
      };
      setSetupError(map[code] || "No pudimos iniciar la autorización en Threebot.");
      return false;
    }
    setMyAttemptId(typeof res.attemptId === "string" ? res.attemptId : null);
    setApprovalUrl(typeof res.approvalUrl === "string" ? res.approvalUrl : null);
    setWizardView("approve");
    if (typeof res.approvalUrl === "string" && res.approvalUrl) {
      await chrome.tabs.create({ url: res.approvalUrl }).catch(() => {});
    }
    return true;
  }, [client]);

  const authorizeEmbed = useCallback(async (): Promise<boolean> => {
    setSetupError(null);
    if (!threebotOrigin) return false;
    const granted = await requestOriginAccess(threebotOrigin);
    if (!granted) {
      setSetupError("Permite el acceso a Threebot para continuar. Puedes volver a intentarlo.");
      return false;
    }
    await client.request({ type: "recheckPermissions" }).catch(() => {});
    return beginThreebotApproval();
  }, [beginThreebotApproval, client, threebotOrigin]);

  const copyText = async (text: string): Promise<boolean> => {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  };

  const copySetupCommand = async () => {
    const ok = await copyText("npm run pair");
    setCommandCopied(ok ? "copied" : "failed");
    setStatusAnnouncement(ok ? "Copiado ✓" : "No se pudo copiar. Selecciona y copia el comando");
    if (commandResetTimerRef.current) clearTimeout(commandResetTimerRef.current);
    if (ok) {
      commandResetTimerRef.current = setTimeout(() => {
        commandResetTimerRef.current = null;
        setCommandCopied("idle");
      }, MCP_COPY_RESET_MS);
    }
  };

  const activatePreview = useCallback(async (preview: ReadyCodeInput) => {
    if (activatingRef.current) return;
    activatingRef.current = true;
    setSetupError(null);
    setActivating(true);
    try {
      // 1. FIRST await of the click: optional host permissions (https://T + wss://T in one
      // call), omitted for loopback where fixed host_permissions already cover it.
      const origins = permissionOriginsForThreebot(preview.threebotUrl);
      if (origins) {
        let granted = false;
        try {
          granted = await chrome.permissions.request({ origins });
        } catch {
          granted = false;
        }
        if (!granted) {
          setSetupError("Permite el acceso a Threebot para continuar. Puedes volver a intentarlo.");
          return;
        }
      }
      // 2. Connect the bridge FIRST (it cross-checks expectedThreebotOrigin).
      const res = await client.request<any>({
        type: "pair",
        bridgeWssUrl: preview.bridgeWssUrl,
        code: preview.code,
        deviceName: swRef.current.deviceName || "Threebot Browser",
        expectedThreebotOrigin: preview.expectedThreebotOrigin,
      }).catch(() => null);
      if (!res?.ok) {
        const rawError = typeof res?.error === "string" ? res.error : "";
        let message = rawError;
        if (!rawError || /No se puede conectar al bridge|timeout/i.test(rawError)) {
          message = "No pudimos conectar. Comprueba que Threebot Browser está abierto en el otro equipo y vuelve a intentarlo.";
        } else if (/Código (caducado|inválido)|quemado/i.test(rawError)) {
          message = "Este código ya no sirve. Genera uno nuevo y vuelve a intentarlo.";
        }
        setSetupError(message);
        return;
      }
      // 3. Embed v3 capability probe + persisted embedMode (ADA-16): present opens the
      // automatic approval step; absent reaches setupComplete without embedded chat.
      const embed = await probeEmbedCapability(preview.threebotUrl);
      await client.request({ type: "setEmbedMode", embedMode: embed }).catch(() => {});
      if (embed === "present") {
        setCodeInput("");
        await beginThreebotApproval();
        setStatusAnnouncement("Navegador conectado. Continúa en Threebot para autorizar el chat.");
      } else {
        setCodeInput("");
        setWizardView("code");
        setOnboardingOverride(false);
        setStatusAnnouncement("Navegador conectado. Esta versión de Threebot no permite abrir el chat aquí.");
      }
    } finally {
      activatingRef.current = false;
      setActivating(false);
    }
  }, [client, beginThreebotApproval]);

  const activateSetup = async () => {
    if (activatingRef.current) return;
    const preview = evaluateCodeInput(codeInput, localProbe);
    if (preview.kind !== "ready") {
      setSetupError(preview.kind === "short_checking"
        ? "Comprobando el puente en este computador…"
        : (preview.error || "Revisa el código y pega el texto completo"));
      return;
    }
    await activatePreview(preview);
  };

  const activateManualAdvanced = async () => {
    setManualAdvancedError(null);
    const short = normalizeShortCode(manualAdvancedCode);
    if (!short) {
      setManualAdvancedError("Revisa el código y pega el texto completo");
      return;
    }
    let encoded: string;
    try {
      encoded = encodeSetupCode({
        threebotUrl: manualAdvancedThreebot.trim(),
        bridgeWssUrl: manualAdvancedBridge.trim(),
        code: short,
        exp: Math.floor(Date.now() / 1000) + 3600,
      });
    } catch (err) {
      const code = err instanceof Error ? err.message : "invalid";
      const map: Record<string, string> = {
        mixed_loopback: "Threebot y el puente deben estar los dos en este computador o los dos en un servidor remoto.",
        threebot_scheme: "Introduce una dirección web válida que empiece por https://",
        threebot_path: "Introduce una dirección web válida que empiece por https://",
        threebot_invalid: "Introduce una dirección web válida que empiece por https://",
        bridge_scheme: "URL del puente inválida (usa wss://… o ws://127.0.0.1:3791/ws).",
        bridge_path: "URL del puente inválida (debe terminar en /ws).",
        bridge_invalid: "URL del puente inválida (usa wss://… o ws://127.0.0.1:3791/ws).",
      };
      setManualAdvancedError(map[code] || "Revisa la configuración manual.");
      return;
    }
    const parsed = parseSetupCode(encoded, Date.now());
    if (!parsed.ok) {
      setManualAdvancedError("Revisa la configuración manual.");
      return;
    }
    const v = parsed.value;
    const hostsDiffer = !v.sameHost;
    await activatePreview({
      kind: "ready",
      source: "setup",
      threebotUrl: v.threebotUrl,
      bridgeWssUrl: v.bridgeWssUrl,
      code: v.code,
      exp: v.exp,
      expectedThreebotOrigin: originOf(v.threebotUrl),
      sameHost: v.sameHost,
      hostsDiffer,
      reinforcedWarning: hostsDiffer || !isFamiliarSetupPair(v.threebotUrl, v.bridgeWssUrl),
      expiresInMin: 60,
    });
  };

  const resolveThreebotUrlChange = async (accept: boolean) => {
    await client.request({ type: "resolveThreebotUrlChange", accept }).catch(() => {});
    setStatusAnnouncement(accept ? "Dirección de Threebot actualizada." : "Se mantuvo la dirección actual de Threebot.");
  };

  // ---------------------------------------------------------------- v0.9.0 MCP config guide (compact, non-destructive)

  const clearMcpTimers = () => {
    if (mcpCopyTimerRef.current) { clearTimeout(mcpCopyTimerRef.current); mcpCopyTimerRef.current = null; }
    if (mcpCheckTimerRef.current) { clearTimeout(mcpCheckTimerRef.current); mcpCheckTimerRef.current = null; }
    if (mcpSecretTimerRef.current) { clearTimeout(mcpSecretTimerRef.current); mcpSecretTimerRef.current = null; }
    if (mcpRevealTimerRef.current) { clearTimeout(mcpRevealTimerRef.current); mcpRevealTimerRef.current = null; }
  };

  const closeMcpCard = useCallback((announce?: string) => {
    clearMcpTimers();
    setMcpCard(null);
    if (announce) setStatusAnnouncement(announce);
    const opener = mcpOpenerRef.current;
    mcpOpenerRef.current = null;
    if (opener && document.contains(opener) && document.visibilityState === "visible") {
      try { opener.focus(); } catch { /* ignore */ }
    } else {
      try { settingsBtnRef.current?.focus(); } catch { /* ignore */ }
    }
  }, []);

  // 10-minute TTL clears ONLY the secret value; the card and other fields stay mounted.
  useEffect(() => {
    if (!mcpCard?.data?.headerValue || mcpCard.fetchedAt === null) return;
    const remaining = Math.max(0, mcpCard.fetchedAt + MCP_SECRET_TTL_MS - Date.now());
    const run = () => {
      mcpSecretTimerRef.current = null;
      setMcpCard((cur) => expireMcpSecretIfDue(cur, Date.now()));
      setStatusAnnouncement("El valor privado se ocultó por seguridad.");
    };
    if (remaining <= 0) { run(); return; }
    mcpSecretTimerRef.current = setTimeout(run, remaining + 25);
    return () => {
      if (mcpSecretTimerRef.current) {
        clearTimeout(mcpSecretTimerRef.current);
        mcpSecretTimerRef.current = null;
      }
    };
  }, [mcpCard?.data?.headerValue, mcpCard?.fetchedAt]);

  // Only the user closes the guide (Cerrar or Esc). visibilitychange: hidden masks
  // the secret value and cancels reveal; it never clears headerValue or unmounts the card.
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState !== "hidden") return;
      if (mcpRevealTimerRef.current) {
        clearTimeout(mcpRevealTimerRef.current);
        mcpRevealTimerRef.current = null;
      }
      setMcpCard((cur) => maskMcpCardOnHidden(cur));
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);

  // Escape closes the MCP guide (unless a permission modal is active).
  useEffect(() => {
    if (!mcpCard) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || document.querySelector(".tb-confirm-backdrop")) return;
      e.preventDefault();
      closeMcpCard();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [mcpCard, closeMcpCard]);

  // Focus the guide title when opened.
  useEffect(() => {
    if (mcpCard) mcpTitleRef.current?.focus();
  }, [Boolean(mcpCard)]);

  // Live confirmation for the same bot while the card is open -> success state,
  // secret cleared immediately, card remains until the user closes it.
  const prevContextMcpRef = useRef<{ slug: string | null; mcp: string | null }>({ slug: null, mcp: null });
  useEffect(() => {
    const slug = context?.bot?.slug ?? null;
    const mcp = context?.mcp ?? null;
    const prev = prevContextMcpRef.current;
    prevContextMcpRef.current = { slug, mcp };
    if (slug && mcp === "registered" && !(prev.slug === slug && prev.mcp === "registered")) {
      setMcpCard((cur) => markMcpCardRegistered(cur, slug, mcp));
    }
  }, [context?.bot?.slug, context?.mcp]);

  const botAllowedOnDevice = (slug: string, state: SwState): boolean =>
    isBotAllowed(state.allowAllBots, state.blockedBots, state.enabledBots, slug);

  const fetchMcpConfigFor = useCallback(async (mode: "embed" | "manual", slug: string, name: string | null, gesture: boolean) => {
    setMcpCard((cur) => (cur && cur.slug === slug && cur.mode === mode
      ? { ...cur, loading: true, errorCode: null, errorMessage: null, manualError: null, checkState: "idle", checkMessage: "" }
      : cur));
    if (!gesture) {
      setMcpCard((cur) => (cur && cur.slug === slug && cur.mode === mode
        ? { ...cur, loading: false, errorCode: "no_gesture", errorMessage: mcpConfigErrorMessage("no_gesture", slug, name) }
        : cur));
      return;
    }
    const res = await client.request<any>({ type: "requestBotMcpConfig", botSlug: slug, gesture: true }).catch(() => null);
    setMcpCard((cur) => {
      if (!cur || cur.slug !== slug || cur.mode !== mode) return cur;
      if (!res) {
        return { ...cur, loading: false, errorCode: "offline", errorMessage: mcpConfigErrorMessage("offline", slug, name) };
      }
      if (res.ok === true && typeof res.headerValue === "string" && typeof res.mcpUrl === "string") {
        return {
          ...cur,
          loading: false,
          errorCode: null,
          errorMessage: null,
          fetchedAt: Date.now(),
          secretState: "live",
          success: false,
          revealed: false,
          data: {
            botSlug: typeof res.botSlug === "string" ? res.botSlug : slug,
            serverName: typeof res.serverName === "string" ? res.serverName : "mybrowser",
            transport: typeof res.transport === "string" ? res.transport : "http",
            mcpUrl: res.mcpUrl,
            mcpUrlScope: typeof res.mcpUrlScope === "string" ? res.mcpUrlScope : "bridge-host",
            headerName: typeof res.headerName === "string" ? res.headerName : "Authorization",
            headerValue: res.headerValue,
          },
        };
      }
      const code = typeof res?.error?.code === "string" ? res.error.code : "unknown";
      return { ...cur, loading: false, errorCode: code, errorMessage: mcpConfigErrorMessage(code, slug, name) };
    });
  }, [client]);

  const userGestureActive = (): boolean =>
    (navigator as Navigator & { userActivation?: { isActive?: boolean } }).userActivation?.isActive === true;

  const openEmbedMcpCard = (opener?: HTMLElement | null) => {
    const bot = contextRef.current?.bot;
    if (!bot) return;
    // Fix the slug at open time; later iframe context changes never retarget this card.
    const slug = bot.slug;
    const name = bot.name;
    const gesture = userGestureActive();
    mcpOpenerRef.current = opener ?? null;
    setMcpCard({
      mode: "embed", slug, name, loading: true, data: null, errorCode: null, errorMessage: null,
      revealed: false, copiedField: null, copyStatus: "", checkState: "idle", checkMessage: "",
      manualSlugInput: slug, manualError: null, fetchedAt: null, secretState: "live", success: false,
    });
    void fetchMcpConfigFor("embed", slug, name, gesture);
  };

  const openManualMcpCard = (opener?: HTMLElement | null, initialSlug?: string, autoFetch = false) => {
    const raw = (initialSlug ?? "").trim();
    const norm = normalizeManualSlug(raw);
    const slug = norm.slug ?? "";
    const gesture = userGestureActive();
    const allowed = slug ? botAllowedOnDevice(slug, swRef.current) : false;
    mcpOpenerRef.current = opener ?? null;
    setMcpCard({
      mode: "manual", slug, name: null,
      loading: autoFetch && Boolean(slug) && allowed && gesture,
      data: null, errorCode: null, errorMessage: null,
      revealed: false, copiedField: null, copyStatus: "", checkState: "idle", checkMessage: "",
      manualSlugInput: raw, manualError: null, fetchedAt: null, secretState: "live", success: false,
    });
    if (autoFetch && slug && allowed && gesture) {
      void fetchMcpConfigFor("manual", slug, null, true);
    }
  };

  const unblockManualBot = async () => {
    if (!mcpCard || mcpCard.mode !== "manual") return;
    const norm = normalizeManualSlug(mcpCard.manualSlugInput);
    if (!norm.slug) {
      setMcpCard((cur) => (cur ? { ...cur, manualError: "Identificador de Bot inválido." } : cur));
      return;
    }
    await client.request({ type: "enableBot", botSlug: norm.slug }).catch(() => {});
    setMcpCard((cur) => (cur ? { ...cur, slug: norm.slug!, manualError: null } : cur));
  };

  const submitManualMcp = async () => {
    if (!mcpCard || mcpCard.mode !== "manual") return;
    const norm = normalizeManualSlug(mcpCard.manualSlugInput);
    const slug = norm.slug;
    if (!slug) {
      setMcpCard((cur) => (cur ? { ...cur, manualError: "Identificador de Bot inválido." } : cur));
      return;
    }
    const gesture = userGestureActive();
    if (!botAllowedOnDevice(slug, swRef.current)) {
      setMcpCard((cur) => (cur ? { ...cur, slug, manualError: "Este Bot está bloqueado en este navegador." } : cur));
      return;
    }
    setMcpCard((cur) => (cur ? { ...cur, slug, name: null, manualSlugInput: slug, manualError: null, errorCode: null, errorMessage: null } : cur));
    await fetchMcpConfigFor("manual", slug, null, gesture);
  };

  const toggleMcpReveal = () => {
    const card = mcpCard;
    if (!card?.data?.headerValue) return;
    if (mcpRevealTimerRef.current) {
      clearTimeout(mcpRevealTimerRef.current);
      mcpRevealTimerRef.current = null;
    }
    if (card.revealed) {
      setMcpCard({ ...card, revealed: false });
      return;
    }
    setMcpCard({ ...card, revealed: true });
    mcpRevealTimerRef.current = setTimeout(() => {
      mcpRevealTimerRef.current = null;
      setMcpCard((cur) => maskMcpCardOnHidden(cur));
    }, MCP_REVEAL_MAX_MS);
  };

  const copyMcpField = async (field: "name" | "type" | "url" | "headerName" | "value", value: string) => {
    let ok = false;
    try {
      await navigator.clipboard.writeText(value);
      ok = true;
    } catch {
      ok = false;
    }
    if (mcpCopyTimerRef.current) clearTimeout(mcpCopyTimerRef.current);
    setMcpCard((cur) => (cur ? { ...cur, copiedField: ok ? field : null, copyStatus: ok ? "Copiado ✓" : "No se pudo copiar. Inténtalo de nuevo" } : cur));
    setStatusAnnouncement(ok ? "Copiado ✓" : "No se pudo copiar. Inténtalo de nuevo");
    if (ok) {
      mcpCopyTimerRef.current = setTimeout(() => {
        mcpCopyTimerRef.current = null;
        setMcpCard((cur) => (cur ? { ...cur, copiedField: null } : cur));
      }, MCP_COPY_RESET_MS);
    }
  };

  const checkMcpAdded = () => {
    if (!mcpCard) return;
    const slug = mcpCard.slug;
    const name = mcpCard.name || slug;
    if (mcpCheckTimerRef.current) clearTimeout(mcpCheckTimerRef.current);
    setMcpCard((cur) => (cur ? { ...cur, checkState: "checking", checkMessage: "Comprobando…" } : cur));
    mcpCheckTimerRef.current = setTimeout(() => {
      mcpCheckTimerRef.current = null;
      setMcpCard((cur) => {
        if (!cur) return cur;
        const ctx = contextRef.current;
        if (!ctx || ctx.bot?.slug !== slug) {
          return { ...cur, checkState: "unknown", checkMessage: "No pudimos comprobarlo ahora. Inténtalo de nuevo." };
        }
        if (ctx.mcp === "registered") {
          const seen = Boolean(swRef.current.mcpSeenAt[slug]);
          return {
            ...cur,
            checkState: "registered",
            checkMessage: seen ? `${name} está configurado.` : `Configurado. Si ${name} no ve las herramientas, inicia un chat nuevo.`,
          };
        }
        if (ctx.mcp === "missing") {
          return { ...cur, checkState: "missing", checkMessage: "Aún no encontramos la configuración. Comprueba los campos y que guardaste los cambios." };
        }
        if (ctx.mcp === "disabled") {
          return { ...cur, checkState: "disabled", checkMessage: `El navegador está desactivado para ${name}` };
        }
        return { ...cur, checkState: "unknown", checkMessage: "No pudimos comprobarlo ahora. Inténtalo de nuevo." };
      });
    }, 450);
  };

  useEffect(() => {
    wizardTitleRef.current?.focus();
  }, [wizardView]);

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
    const currentlyAllowed = isBotAllowed(sw.allowAllBots, sw.blockedBots, sw.enabledBots, slug);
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
    currentBotSlug && isBotAllowed(sw.allowAllBots, sw.blockedBots, sw.enabledBots, currentBotSlug),
  );
  const serverConnected = sw.paired && sw.wsState === "connected";
  const serverRevoked = sw.wsState === "revoked";
  const serverReconnecting = sw.paired && (sw.wsState === "reconnecting" || sw.wsState === "connecting");
  const serverUnavailable = sw.paired && !serverConnected && !serverReconnecting;
  const mcpFeatureAvailable = sw.welcomeFeatures.includes("bot.mcpConfig");
  const showMcpActivateCta = Boolean(
    serverConnected && context?.bot && currentBotEnabled && context.mcp === "missing" && mcpFeatureAvailable,
  );

  // All conditions confirmed simultaneously before promising that the bot can use the browser.
  // mcpSeenAt never degrades registered -> ready (it is only a chat-session hint in diagnosis).
  const canBotUseBrowser = Boolean(
    sw.threebotPaired && serverConnected && context !== null && context.bot !== null && currentBotEnabled && diagMcp.ok,
  );

  const liveTasks = sw.tasks;
  const taskCount = liveTasks.length;
  const totalTabs = liveTasks.reduce((sum, t) => sum + Math.max(1, t.tabs.length), 0);
  const singleTask = taskCount === 1 ? liveTasks[0]! : null;

  const isTaskStopping = (t: SwTask) => Boolean(t.stopping || localStoppingIds[t.taskId] || localStoppingAll);
  const derivedTaskState = (t: SwTask): string => {
    if (isTaskStopping(t)) return "stopping";
    if (t.state === "human_control" || t.state === "paused_offline" || t.state === "ended") return t.state;
    return t.acting ? "active" : "standby";
  };
  const effectiveStates = new Set(liveTasks.map(derivedTaskState));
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
      } else if (singleTask.state === "paused_offline") {
        stripTone = "warning";
        stripHeadline = serverReconnecting
          ? `Tarea en pausa · reconectando (${tabLabel})`
          : `Tarea en pausa · sin conexión (${tabLabel})`;
      } else if (singleTask.acting) {
        stripTone = "working";
        stripHeadline = `${botLabel} está trabajando · ${tabLabel}`;
      } else if (singleTask.state === "active") {
        stripTone = "neutral";
        stripHeadline = singleTask.kind === "shared"
          ? `Compartida con ${botLabel} · en espera`
          : `${botLabel} · en espera · ${tabLabel}`;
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
  } else if (sw.embedMode === "present" && !sw.threebotPaired) {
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
    stripHeadline = connectedNoEmbed ? "Navegador conectado" : "Comprobando disponibilidad…";
  } else if (context.bot === null) {
    stripTone = "neutral";
    stripHeadline = "Navegador conectado · Elige un asistente";
    stripSubnote = null;
  } else if (!currentBotEnabled) {
    stripTone = "warning";
    stripHeadline = `${currentBotName ?? currentBotSlug} está bloqueado en este navegador`;
    stripSubnote = "Permítelo en este navegador para darle acceso.";
  } else if (diagMcp.ok) {
    stripTone = "ready";
    stripHeadline = diagMcp.headline;
  } else if (context.mcp === "missing") {
    stripTone = "warning";
    stripHeadline = diagMcp.headline;
    stripSubnote = !mcpFeatureAvailable
      ? `Actualiza el puente para ver los datos aquí; mientras tanto: npm run bot-token -- ${currentBotSlug}.`
      : null;
  } else if (context.mcp === "disabled") {
    stripTone = "warning";
    stripHeadline = diagMcp.headline;
    stripSubnote = `Actívalo en Ajustes → Apps de ${currentBotName ?? currentBotSlug}.`;
  } else {
    stripTone = "neutral";
    stripHeadline = diagMcp.headline;
    stripSubnote = null;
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
    taskCount === 0 && !showOnboarding && (
      !sw.paired
      || serverRevoked
      || serverUnavailable
      || (serverConnected && Boolean(context?.bot) && !canBotUseBrowser)
    );

  const retryMcpCheck = () => {
    setFrameKey((k) => k + 1);
    setStatusAnnouncement("Comprobando de nuevo…");
  };

  const recording = activeRecordingTask?.recording ?? null;
  const recordingStopping = Boolean(
    activeRecordingTask && (recording?.stopping || localStoppingRecIds[activeRecordingTask.taskId]),
  );
  const codeState = useMemo(() => evaluateCodeInput(codeInput, localProbe), [codeInput, localProbe]);
  const approvalPhase = approvalFlowActive
    ? (!sw.threebotApproval || sw.threebotApproval.attemptId !== myAttemptId ? "superseded" : sw.threebotApproval.status)
    : null;
  const approvalCode = approvalFlowActive && sw.threebotApproval?.attemptId === myAttemptId
    ? (sw.threebotApproval?.verificationCode ?? "")
    : "";
  const manualSlugNorm = normalizeManualSlug(manualBotSlug);
  const botInputNorm = normalizeManualSlug(botInput);
  const mcpCardManualNorm = mcpCard?.mode === "manual" ? normalizeManualSlug(mcpCard.manualSlugInput) : { slug: null, changed: false };
  const activeConfirm = sw.pendingConfirmations[0] ?? null;

  // Permission modal focus/focus-trap/background-inert contract (Iris §4).
  useEffect(() => {
    if (!activeConfirm) return;
    confirmPrevFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setConfirmMoreOpen(false);
    setConfirmDetailOpen(false);
    setAlwaysOpenForId(null);
    setAlwaysScope("");
    return () => {
      const prev = confirmPrevFocusRef.current;
      confirmPrevFocusRef.current = null;
      if (prev && document.contains(prev) && !prev.inert) {
        try { prev.focus(); } catch { /* ignore */ }
      } else {
        try { settingsBtnRef.current?.focus(); } catch { /* ignore */ }
      }
    };
  }, [activeConfirm?.id]);

  useEffect(() => {
    if (!activeConfirm) return;
    const showingAlways = alwaysOpenForId === activeConfirm.id;
    if (!showingAlways) {
      confirmDenyRef.current?.focus();
    } else {
      const first = confirmCardRef.current?.querySelector<HTMLElement>(".tb-always-step button:not([disabled])");
      first?.focus();
    }
  }, [activeConfirm?.id, alwaysOpenForId]);

  useEffect(() => {
    if (!activeConfirm) return;
    const root = rootRef.current;
    const modal = confirmBackdropRef.current;
    if (!root || !modal) return;
    const changed: Array<[HTMLElement, boolean]> = [];
    for (const child of Array.from(root.children)) {
      if (!(child instanceof HTMLElement)) continue;
      if (child === modal || child.classList.contains("tb-sr-only")) continue;
      changed.push([child, child.inert]);
      child.inert = true;
    }
    return () => {
      for (const [el, wasInert] of changed) el.inert = wasInert;
    };
  }, [activeConfirm?.id]);

  useEffect(() => {
    if (!activeConfirm) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        const id = activeConfirm.id;
        setAlwaysOpenForId(null);
        setAlwaysScope("");
        setConfirmMoreOpen(false);
        setConfirmDetailOpen(false);
        void client.request({ type: "confirmResult", id, decision: "denied", approved: false }).catch(() => {});
        return;
      }
      if (e.key !== "Tab") return;
      const card = confirmCardRef.current;
      if (!card) return;
      const focusables = Array.from(card.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), [href], select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      )).filter((el) => !el.hasAttribute("hidden") && el.getAttribute("aria-hidden") !== "true" && el.offsetParent !== null);
      if (focusables.length === 0) {
        e.preventDefault();
        return;
      }
      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      const active = document.activeElement;
      if (!card.contains(active)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      } else if (e.shiftKey && active === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [activeConfirm?.id, client]);

  return (
    <div ref={rootRef} className={`tb-root ${rootThemeClass}`} style={rootThemeStyle}>
      {/* Dedicated WCAG 2.2 status-message live region (never moves focus; excludes recording clock). */}
      <div className="tb-sr-only" role="status" aria-live="polite" aria-atomic="true">
        {statusAnnouncement}
      </div>

      {/* v0.8.0 onboarding: clean single column, no red warning strip nor bottom repetition. */}
      {showOnboarding ? (
        <header className="tb-strip tb-strip-onboarding" aria-label="Estado del control del navegador">
          <div className="tb-strip-row">
            <span className="tb-onboarding-brand">Threebot Browser</span>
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
        </header>
      ) : (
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
            {serverConnected && context?.bot && !canBotUseBrowser && (
              showMcpActivateCta ? (
                <button
                  type="button"
                  className="tb-btn tb-btn-primary"
                  onClick={(e) => openEmbedMcpCard(e.currentTarget)}
                >
                  Activar en {currentBotName ?? currentBotSlug}
                </button>
              ) : currentBotSlug && !currentBotEnabled ? (
                <button type="button" className="tb-btn tb-btn-primary" onClick={() => void toggleBot(currentBotSlug)}>
                  Permitir
                </button>
              ) : context.mcp === "unknown" ? (
                <button type="button" className="tb-btn" onClick={retryMcpCheck}>
                  Reintentar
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
      )}

      {/* ADA-08: explicit confirmation when the bridge later announces a different threebotUrl. */}
      {sw.threebotUrlChanged && sw.threebotUrlSuggestion && (
        <section className="tb-card tb-url-change" role="alert" aria-label="Confirmar nueva dirección de Threebot">
          <p className="tb-card-title"><strong>El puente indica otra dirección de Threebot</strong></p>
          <p className="tb-hint">Dirección actual: {sw.threebotUrl}</p>
          <p className="tb-hint">Dirección nueva: {sw.threebotUrlSuggestion}</p>
          <p className="tb-hint">
            Si aceptas, se cerrará la autorización actual del panel y se pedirá autorizar el nuevo servidor de Threebot.
          </p>
          <div className="tb-action-row">
            <button type="button" className="tb-btn tb-btn-primary" onClick={() => void resolveThreebotUrlChange(true)}>
              Usar nueva dirección
            </button>
            <button type="button" className="tb-btn" onClick={() => void resolveThreebotUrlChange(false)}>
              Mantener actual
            </button>
          </div>
        </section>
      )}

      {/* v0.9.0 compact MCP config guide card (in normal flow; secret only in React state). */}
      {mcpCard && (() => {
        const titleBot = mcpCard.name || mcpCard.slug || "un Bot";
        const d = mcpCard.data;
        const hasSecret = typeof d?.headerValue === "string" && d.headerValue.length > 0;
        return (
        <section id="tb-mcp-guide" className="tb-settings-panel tb-mcp-card" aria-labelledby="tb-mcp-title">
          <div className="tb-menu-head">
            <h2 id="tb-mcp-title" ref={mcpTitleRef} tabIndex={-1} className="tb-mcp-title">
              Configurar navegador para {titleBot}
            </h2>
            <button type="button" className="tb-btn tb-mcp-close" aria-label="Cerrar guía" title="Cerrar guía" onClick={() => closeMcpCard()}>
              ×
            </button>
          </div>
          {mcpCard.mode === "manual" && !mcpCard.success && (
            <div className="tb-mcp-manual">
              <div className="tb-row">
                <input
                  value={mcpCard.manualSlugInput}
                  onChange={(e) => setMcpCard((cur) => (cur ? { ...cur, manualSlugInput: e.target.value, manualError: null } : cur))}
                  placeholder="slug-del-bot"
                  aria-label="Identificador del Bot (slug)"
                  autoComplete="off"
                />
                {mcpCardManualNorm.slug && !botAllowedOnDevice(mcpCardManualNorm.slug, sw) ? (
                  <button type="button" className="tb-btn tb-btn-primary" onClick={() => void unblockManualBot()}>
                    Permitir y ver datos
                  </button>
                ) : (
                  <button type="button" className="tb-btn tb-btn-primary" disabled={!mcpCardManualNorm.slug} onClick={() => void submitManualMcp()}>
                    Ver datos MCP
                  </button>
                )}
              </div>
              {mcpCardManualNorm.changed && mcpCardManualNorm.slug && (
                <p className="tb-hint">Se usará <strong>{mcpCardManualNorm.slug}</strong>.</p>
              )}
              {mcpCard.manualError && <p className="tb-error" role="alert">{mcpCard.manualError}</p>}
            </div>
          )}
          {mcpCard.success ? (
            <div className="tb-mcp-success" role="status">
              <p><strong>✓ ¡Listo! {titleBot} ya puede usar el navegador</strong></p>
              <button type="button" className="tb-btn tb-btn-primary" onClick={() => closeMcpCard()}>
                Cerrar
              </button>
            </div>
          ) : (
            <>
              {mcpCard.loading && <p className="tb-hint" role="status">Obteniendo datos MCP…</p>}
              {mcpCard.errorMessage && <p className="tb-error" role="alert">{mcpCard.errorMessage}</p>}
              {d && (
                <>
                  <ol className="tb-mcp-steps">
                    <li>En Threebot abre Ajustes → Apps de {titleBot}.</li>
                    <li>Añade mybrowser con estos datos.</li>
                  </ol>
                  <div className="tb-mcp-table" role="table" aria-label="Datos MCP del Bot">
                    <div className="tb-mcp-row" role="row">
                      <span className="tb-mcp-label" role="rowheader">Etiqueta</span>
                      <span className="tb-mcp-value" role="cell" title={d.serverName}>{d.serverName}</span>
                      <button type="button" className="tb-btn" aria-label="Copiar etiqueta" onClick={() => void copyMcpField("name", d.serverName)}>
                        {mcpCard.copiedField === "name" ? "Copiado ✓" : "Copiar"}
                      </button>
                    </div>
                    <div className="tb-mcp-row" role="row">
                      <span className="tb-mcp-label" role="rowheader">Tipo</span>
                      <span className="tb-mcp-value" role="cell">URL</span>
                      <button type="button" className="tb-btn" aria-label="Copiar tipo" onClick={() => void copyMcpField("type", "URL")}>
                        {mcpCard.copiedField === "type" ? "Copiado ✓" : "Copiar"}
                      </button>
                    </div>
                    <div className="tb-mcp-row" role="row">
                      <span className="tb-mcp-label" role="rowheader">Dirección</span>
                      <span className="tb-mcp-value" role="cell" title={d.mcpUrl}>{d.mcpUrl}</span>
                      <button type="button" className="tb-btn" aria-label="Copiar URL" onClick={() => void copyMcpField("url", d.mcpUrl)}>
                        {mcpCard.copiedField === "url" ? "Copiado ✓" : "Copiar"}
                      </button>
                    </div>
                    <div className="tb-mcp-row" role="row">
                      <span className="tb-mcp-label" role="rowheader">Encabezado</span>
                      <span className="tb-mcp-value" role="cell">{d.headerName}</span>
                      <button type="button" className="tb-btn" aria-label="Copiar nombre del encabezado" onClick={() => void copyMcpField("headerName", d.headerName)}>
                        {mcpCard.copiedField === "headerName" ? "Copiado ✓" : "Copiar"}
                      </button>
                    </div>
                    <div className="tb-mcp-row" role="row">
                      <span className="tb-mcp-label" role="rowheader">Valor</span>
                      <span className="tb-mcp-value" role="cell">
                        {hasSecret ? (mcpCard.revealed ? d.headerValue : "Bearer ••••••••") : "Valor oculto"}
                      </span>
                      <span className="tb-mcp-actions">
                        {hasSecret && (
                          <button type="button" className="tb-btn" aria-label={mcpCard.revealed ? "Ocultar valor" : "Mostrar valor"} onClick={toggleMcpReveal}>
                            {mcpCard.revealed ? "Ocultar" : "Mostrar"}
                          </button>
                        )}
                        <button
                          type="button"
                          className="tb-btn"
                          aria-label="Copiar valor secreto"
                          disabled={!hasSecret}
                          onClick={() => { if (d.headerValue) void copyMcpField("value", d.headerValue); }}
                        >
                          {mcpCard.copiedField === "value" ? "Copiado ✓" : "Copiar"}
                        </button>
                      </span>
                    </div>
                  </div>
                  {!hasSecret && (
                    <div className="tb-mcp-expired">
                      <p className="tb-hint" role="status">El valor privado se ocultó por seguridad.</p>
                      <button
                        type="button"
                        className="tb-btn tb-btn-primary"
                        onClick={() => {
                          const gesture = userGestureActive();
                          void fetchMcpConfigFor(mcpCard.mode, mcpCard.slug, mcpCard.name, gesture);
                        }}
                      >
                        Renovar valor secreto
                      </button>
                    </div>
                  )}
                  {d.mcpUrlScope === "bridge-host" && (
                    <p className="tb-hint tb-mcp-scope">Esta dirección es la del servidor, es correcta aunque veas 127.0.0.1.</p>
                  )}
                  <div className="tb-mcp-foot">
                    <span className="tb-hint" role="status">
                      {mcpCard.checkState === "checking" ? "Comprobando…" : (mcpCard.checkMessage || "Esperando a que guardes en Threebot…")}
                    </span>
                    <button type="button" className="tb-btn" aria-label="Ya lo agregué, comprobar" onClick={() => checkMcpAdded()}>
                      {mcpCard.checkState === "checking" ? "Comprobando…" : "Comprobar"}
                    </button>
                  </div>
                  {mcpCard.checkState === "disabled" && (
                    <button
                      type="button"
                      className="tb-btn"
                      onClick={() => setMcpCard((cur) => (cur ? { ...cur, checkState: "disabled_help", checkMessage: `En Threebot, abre Ajustes → Apps de ${cur.name || cur.slug} y activa la herramienta mybrowser.` } : cur))}
                    >
                      Ver cómo activarlo
                    </button>
                  )}
                  <div className="tb-sr-only" role="status" aria-live="polite">{mcpCard.copyStatus}</div>
                </>
              )}
            </>
          )}
        </section>
        );
      })()}

      {/* Host permission missing recovery (e.g. after upgrade or manual permission revoke in Chrome). */}
      {!showOnboarding && sw.threebotPaired && (sw.hostPermissionMissing || embedStatus?.dnrReason === "host_permission_missing") && (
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

      {/* v0.9.0 single code-first onboarding + SW-owned approval step. */}
      {showOnboarding && (
        <main className="tb-onboarding" aria-label="Conectar Threebot">
          <div className="tb-onboarding-inner">
            <img className="tb-onboarding-icon" src="icons/icon128.png" alt="" width={40} height={40} />

            {approvalFlowActive ? (
              <>
                <p className="tb-onboarding-progress">Paso 2 de 2</p>
                {approvalPhase === "pending" ? (
                  <>
                    <h1 ref={wizardTitleRef} tabIndex={-1} className="tb-onboarding-title">
                      Autoriza este navegador en Threebot
                    </h1>
                    <p className="tb-onboarding-lead">En Threebot, compara el código y selecciona Permitir.</p>
                    <p className="tb-code" role="status">
                      Código de verificación: <strong>{approvalCode || "…"}</strong>
                    </p>
                    <p className="tb-onboarding-lead" role="status">Esperando autorización…</p>
                    {setupError && <p className="tb-error" role="alert">{setupError}</p>}
                    <div className="tb-onboarding-actions">
                      <button
                        type="button"
                        className="tb-btn tb-btn-primary tb-btn-block"
                        onClick={() => { if (approvalUrl) void chrome.tabs.create({ url: approvalUrl }).catch(() => {}); }}
                      >
                        Volver a abrir Threebot
                      </button>
                      <button
                        type="button"
                        className="tb-btn tb-btn-block"
                        onClick={() => {
                          const attemptId = myAttemptId;
                          setSetupError(null);
                          setMyAttemptId(null);
                          setApprovalUrl(null);
                          setWizardView("code");
                          setManualPairOpen(false);
                          setManualPairToken("");
                          if (attemptId) void client.request({ type: "cancelThreebotPairing", attemptId }).catch(() => {});
                        }}
                      >
                        Volver
                      </button>
                    </div>
                    <button
                      type="button"
                      className="tb-btn-link tb-onboarding-link"
                      onClick={() => setManualPairOpen((v) => !v)}
                    >
                      {manualPairOpen ? "Ocultar token manual" : "¿Dominio propio? Pegar token manual"}
                    </button>
                    {manualPairOpen && (
                      <div className="tb-onboarding-advanced">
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
                          className="tb-btn tb-btn-primary tb-btn-block"
                          disabled={!manualPairToken.trim()}
                          onClick={() => void submitManualPairToken()}
                        >
                          Completar autorización
                        </button>
                      </div>
                    )}
                  </>
                ) : (
                  <>
                    <h1 ref={wizardTitleRef} tabIndex={-1} className="tb-onboarding-title">
                      La autorización no se completó
                    </h1>
                    <p className="tb-onboarding-lead">
                      La autorización no se completó ({
                        approvalPhase === "expired" ? "caducó"
                          : approvalPhase === "cancelled" ? "se canceló"
                            : "se abrió otra"
                      }).
                    </p>
                    {setupError && <p className="tb-error" role="alert">{setupError}</p>}
                    <div className="tb-onboarding-actions">
                      <button
                        type="button"
                        className="tb-btn tb-btn-primary tb-btn-block"
                        onClick={() => {
                          setSetupError(null);
                          setMyAttemptId(null);
                          setApprovalUrl(null);
                          setWizardView("code");
                          void authorizeEmbed();
                        }}
                      >
                        Volver a intentarlo
                      </button>
                    </div>
                  </>
                )}
              </>
            ) : (
              <>
                <h1 ref={wizardTitleRef} tabIndex={-1} className="tb-onboarding-title">Conecta tu navegador</h1>
                {localProbe.phase === "checking" ? (
                  <>
                    <p className="tb-onboarding-lead">Pega el código de conexión de Threebot.</p>
                    <p className="tb-hint" role="status">Buscando Threebot en este equipo…</p>
                  </>
                ) : localProbe.bridge ? (
                  <p className="tb-onboarding-lead">
                    Encontramos Threebot en este equipo. Escribe el código que muestra o pega el código de conexión.
                  </p>
                ) : (
                  <p className="tb-onboarding-lead">Pega el código de conexión de Threebot.</p>
                )}
                <label className="tb-field">Código de conexión
                  <input
                    type="text"
                    value={codeInput}
                    onChange={(e) => { setCodeInput(e.target.value); setSetupError(null); }}
                    placeholder="tbsetup1.…"
                    autoComplete="off"
                    spellCheck={false}
                    aria-describedby="tb-code-help tb-code-error"
                  />
                </label>
                <p id="tb-code-help" className="tb-hint">
                  {localProbe.bridge
                    ? "El puente de este equipo también acepta el código corto local."
                    : "En la carpeta de Threebot Browser ejecuta npm run pair y pega el código que empieza por tbsetup1."}
                </p>
                {codeState.kind === "ready" && (
                  <div className="tb-setup-preview" aria-label="Confirmar conexión">
                    <p className="tb-setup-host"><span>Threebot:</span> <strong>{hostLabel(codeState.threebotUrl)}</strong></p>
                    <p className="tb-setup-host"><span>Puente:</span> <strong>{hostLabel(codeState.bridgeWssUrl)}</strong></p>
                    {codeState.expiresInMin !== null && (
                      <p className="tb-hint">Caduca en {codeState.expiresInMin} min.</p>
                    )}
                    <p className="tb-hint">Pega solo códigos generados en tu propio servidor.</p>
                    {codeState.hostsDiffer && (
                      <p className="tb-warn">
                        Threebot y el puente están en direcciones distintas. Es válido si usas, por ejemplo, Cloudflare para Threebot y Tailscale para el puente.
                      </p>
                    )}
                    {codeState.reinforcedWarning && (
                      <p className="tb-warn tb-warn-strong" role="alert">
                        Aviso: estos hosts no están en este computador; cualquier dirección remota (también *.ts.net) puede pertenecer a otra persona. Pega solo códigos generados en tu propio servidor.
                      </p>
                    )}
                  </div>
                )}
                {codeState.kind !== "ready" && codeState.kind !== "empty" && (
                  <p id="tb-code-error" className="tb-error" role={codeState.kind === "short_checking" ? "status" : "alert"}>
                    {codeState.error}
                  </p>
                )}
                {setupError && <p className="tb-error" role="alert">{setupError}</p>}
                <button
                  type="button"
                  className="tb-btn tb-btn-primary tb-btn-block"
                  disabled={codeState.kind !== "ready" || activating}
                  onClick={() => void activateSetup()}
                >
                  {activating ? "Conectando…" : (setupError ? "Reintentar" : "Conectar")}
                </button>
                {sw.paired && sw.embedMode === "present" && !sw.threebotPaired && (
                  <button
                    type="button"
                    className="tb-btn tb-btn-block"
                    onClick={() => void authorizeEmbed()}
                  >
                    Continuar autorización en Threebot
                  </button>
                )}
                <button
                  type="button"
                  className="tb-btn-link tb-onboarding-link"
                  aria-expanded={noCodeOpen}
                  aria-controls="tb-no-code"
                  onClick={() => setNoCodeOpen((v) => !v)}
                >
                  ¿Dónde obtengo el código?
                </button>
                {noCodeOpen && (
                  <div id="tb-no-code" className="tb-onboarding-advanced">
                    <p className="tb-hint">
                      En la carpeta de Threebot Browser, ejecuta este comando y pega el código que empieza por tbsetup1. No lo compartas.
                    </p>
                    <div className="tb-command-row">
                      <code className="tb-command">npm run pair</code>
                      <button type="button" className="tb-btn" onClick={() => void copySetupCommand()}>
                        {commandCopied === "copied" ? "Copiado ✓" : "Copiar"}
                      </button>
                    </div>
                    {commandCopied === "failed" && (
                      <p className="tb-error" role="alert">No se pudo copiar. Selecciona y copia el comando</p>
                    )}
                  </div>
                )}
                <button
                  type="button"
                  className="tb-btn-link tb-onboarding-link"
                  aria-expanded={manualAdvancedOpen}
                  aria-controls="tb-manual-advanced"
                  onClick={() => setManualAdvancedOpen((v) => !v)}
                >
                  Configuración manual (avanzado)
                </button>
                {manualAdvancedOpen && (
                  <div id="tb-manual-advanced" className="tb-onboarding-advanced">
                    <label className="tb-field">URL de Threebot
                      <input
                        value={manualAdvancedThreebot}
                        onChange={(e) => { setManualAdvancedThreebot(e.target.value); setManualAdvancedError(null); }}
                        placeholder="https://tuservidor.ts.net/"
                      />
                    </label>
                    <label className="tb-field">URL del puente (WSS)
                      <input
                        value={manualAdvancedBridge}
                        onChange={(e) => { setManualAdvancedBridge(e.target.value); setManualAdvancedError(null); }}
                        placeholder="wss://tuservidor.ts.net:10007/ws"
                      />
                    </label>
                    <label className="tb-field">Código corto
                      <input
                        value={manualAdvancedCode}
                        onChange={(e) => { setManualAdvancedCode(e.target.value); setManualAdvancedError(null); }}
                        placeholder="ABCDE-FGHJK"
                        autoComplete="off"
                      />
                    </label>
                    {manualAdvancedError && <p className="tb-error" role="alert">{manualAdvancedError}</p>}
                    <button type="button" className="tb-btn tb-btn-block" disabled={activating} onClick={() => void activateManualAdvanced()}>
                      {activating ? "Conectando…" : "Conectar manualmente"}
                    </button>
                  </div>
                )}
              </>
            )}
          </div>
        </main>
      )}

      {/* Step 2 inline form: recovery when the device was explicitly revoked. */}
      {sw.paired && serverRevoked && pairFormOpen && (
        <section className="tb-assistant" aria-label="Vincular navegador con el servidor">
          <div className="tb-card">
            <p className="tb-card-title"><strong>Vincular navegador con el servidor</strong></p>
            <p className="tb-hint">
              Genera un código de un solo uso en el servidor con <code>npm run pair</code> y pégalo aquí. La vigencia solo aplica para canjear el código una vez; después el navegador queda vinculado hasta revocarlo.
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
              {!sw.threebotPaired && sw.embedMode !== "absent" && (
                <button type="button" className="tb-btn" onClick={() => void authorizeEmbed()}>Autorizar en Threebot</button>
              )}
              {sw.threebotPaired && (
                <button type="button" className="tb-btn" onClick={() => void authorizeEmbed()}>
                  Renovar autorización
                </button>
              )}
              {sw.threebotPaired && (
                <button type="button" className="tb-btn" onClick={() => { void client.request({ type: "forgetThreebotDevice" }).catch(() => {}); }}>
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
              <span>
                {context?.bot && currentBotEnabled ? "✓" : "○"} 3 · Asistente permitido en este navegador
                {context?.bot ? ` — ${currentBotName ?? currentBotSlug}` : " — Abre un asistente para comprobarlo"}
              </span>
              {context?.bot && (
                <button type="button" className="tb-btn" onClick={() => void toggleBot(context.bot!.slug)}>
                  {currentBotEnabled ? "Bloquear" : "Permitir"}
                </button>
              )}
            </li>
            <li>
              <span>
                {context?.bot && diagMcp.ok ? "✓" : "○"} 4 · Herramienta mybrowser —{" "}
                {context?.bot ? diagMcp.detail : "Abre un asistente para comprobarlo"}
              </span>
            </li>
          </ol>

          <h3>Datos MCP del Bot</h3>
          <p className="tb-hint">
            Copia los datos de mybrowser para un Bot (también disponible sin chat embebido en Threebot upstream).
          </p>
          {!mcpFeatureAvailable && (
            <p className="tb-hint">
              Actualiza el puente para ver los datos aquí; mientras tanto: <code>npm run bot-token -- &lt;slug&gt;</code>
            </p>
          )}
          {context?.bot && (
            <button
              type="button"
              className="tb-btn tb-btn-block"
              onClick={(e) => { setSettingsOpen(false); openEmbedMcpCard(e.currentTarget); }}
            >
              Ver / actualizar datos MCP de {currentBotName ?? context.bot.slug}
            </button>
          )}
          <div className="tb-row">
            <input
              value={manualBotSlug}
              onChange={(e) => setManualBotSlug(e.target.value)}
              placeholder="slug-del-bot"
              aria-label="Identificador del Bot para datos MCP"
            />
            <button
              type="button"
              className="tb-btn"
              disabled={!manualSlugNorm.slug || !mcpFeatureAvailable}
              onClick={(e) => { setSettingsOpen(false); openManualMcpCard(e.currentTarget, manualSlugNorm.slug!, true); }}
            >
              Ver datos MCP
            </button>
          </div>
          {manualSlugNorm.changed && manualSlugNorm.slug && (
            <p className="tb-hint">Se usará <strong>{manualSlugNorm.slug}</strong>.</p>
          )}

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
              disabled={!botInputNorm.slug}
              onClick={() => {
                if (!botInputNorm.slug) return;
                void client.request({ type: "disableBot", botSlug: botInputNorm.slug }).catch(() => {});
                setBotInput("");
              }}
            >
              Bloquear
            </button>
          </div>
          {botInputNorm.changed && botInputNorm.slug && (
            <p className="tb-hint">Se usará <strong>{botInputNorm.slug}</strong>.</p>
          )}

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

      {!showOnboarding && (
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
        ) : connectedNoEmbed ? (
          <section className="tb-card tb-no-embed" aria-label="Navegador conectado">
            <p className="tb-card-title"><strong>Navegador conectado</strong></p>
            <p className="tb-hint">Esta versión de Threebot no permite abrir el chat aquí.</p>
            <div className="tb-action-row">
              <button
                type="button"
                className="tb-btn tb-btn-primary"
                onClick={() => { void chrome.tabs.create({ url: sw.threebotUrl }).catch(() => {}); }}
              >
                Abrir Threebot
              </button>
              <button
                type="button"
                className="tb-btn"
                onClick={(e) => openManualMcpCard(e.currentTarget, "", false)}
              >
                Ver datos MCP
              </button>
              <button
                type="button"
                className="tb-btn"
                onClick={() => { setOnboardingOverride(true); setWizardView("code"); setSetupError(null); }}
              >
                Conectar otro servidor
              </button>
            </div>
          </section>
        ) : (
          <p className="tb-hint tb-frame-wait">
            {sw.threebotPaired ? "Cargando Threebot…" : "Autoriza este navegador arriba para abrir Threebot."}
          </p>
        )}
      </main>
      )}

      {activeConfirm && (() => {
        const conf = activeConfirm;
        const botLabel = context?.bot?.slug === conf.botSlug && currentBotName ? currentBotName : conf.botSlug;
        const canOriginScope = Boolean(conf.origin);
        const canAllScope = conf.grantAction !== "upload";
        const canPersist = Boolean(conf.grantAction && !conf.sensitive && (canOriginScope || canAllScope));
        const showingAlways = canPersist && alwaysOpenForId === conf.id;
        const actionSummary = conf.grantAction === "evaluate"
          ? "Ejecutar código"
          : conf.grantAction === "upload"
            ? "Subir archivos"
            : conf.actionLabel;
        // ARGUS-50: escape invisible/bidi/format/line-separator/Hangul-filler/tag code points.
        const detailEscaped = conf.detail
          ? conf.detail.replace(/[\p{Cf}\p{Zl}\p{Zp}\u115F\u1160\u3164\uFFA0]/gu, (ch) => {
              const cp = ch.codePointAt(0) ?? 0;
              return cp > 0xffff ? `\\u{${cp.toString(16)}}` : `\\u${cp.toString(16).padStart(4, "0")}`;
            })
          : "";
        // ARGUS-51: keep evaluate scripts expanded by default (ARGUS-26); user can still toggle.
        const detailVisible = conf.grantAction === "evaluate" ? !confirmDetailOpen : confirmDetailOpen;
        const respondConfirm = (decision: "denied" | "allowed" | "task" | "always_origin" | "always_all") => {
          setAlwaysOpenForId(null);
          setAlwaysScope("");
          setConfirmMoreOpen(false);
          setConfirmDetailOpen(false);
          void client.request({ type: "confirmResult", id: conf.id, decision, approved: decision !== "denied" }).catch(() => {});
        };
        return (
          <div className="tb-confirm-backdrop" ref={confirmBackdropRef}>
            <div
              ref={confirmCardRef}
              className="tb-confirm"
              role="alertdialog"
              aria-modal="true"
              aria-labelledby="tb-confirm-title"
              aria-describedby="tb-confirm-summary"
            >
              {!showingAlways ? (
                <>
                  <h2 id="tb-confirm-title" className="tb-confirm-title">Permiso para usar el navegador</h2>
                  <p id="tb-confirm-summary" className="tb-confirm-summary">
                    <strong>{botLabel}</strong> quiere {conf.actionLabel}
                    {conf.host ? <> en <strong>{conf.host}</strong></> : null}
                  </p>
                  {conf.detail && (
                    <>
                      <button
                        type="button"
                        className="tb-btn-link tb-confirm-disclosure"
                        aria-expanded={detailVisible}
                        aria-controls="tb-confirm-detail"
                        onClick={() => setConfirmDetailOpen((v) => !v)}
                      >
                        {detailVisible ? "⌃ Ocultar detalles" : "⌄ Ver detalles"}
                      </button>
                      {detailVisible && (
                        <pre id="tb-confirm-detail" className="tb-confirm-detail">{detailEscaped}</pre>
                      )}
                    </>
                  )}
                  <div className="tb-confirm-buttons">
                    <button ref={confirmDenyRef} type="button" className="tb-btn tb-confirm-deny" onClick={() => respondConfirm("denied")}>
                      Denegar
                    </button>
                    <button type="button" className="tb-btn tb-btn-primary" onClick={() => respondConfirm("allowed")}>
                      Permitir esta vez
                    </button>
                  </div>
                  {canPersist && (
                    <>
                      <button
                        type="button"
                        className="tb-btn-link tb-confirm-more"
                        aria-expanded={confirmMoreOpen}
                        aria-controls="tb-confirm-more-options"
                        onClick={() => setConfirmMoreOpen((v) => !v)}
                      >
                        ⌄ Más opciones de permiso
                      </button>
                      {confirmMoreOpen && (
                        <div id="tb-confirm-more-options" className="tb-confirm-more-options">
                          <div className="tb-confirm-option">
                            <button type="button" className="tb-btn tb-btn-block" onClick={() => respondConfirm("task")}>
                              Permitir durante esta tarea
                            </button>
                            <span className="tb-confirm-option-sub">Hasta que termine esta tarea</span>
                          </div>
                          <button
                            type="button"
                            className="tb-btn tb-btn-block"
                            onClick={() => { setConfirmMoreOpen(false); setAlwaysScope(""); setAlwaysOpenForId(conf.id); }}
                          >
                            Permitir siempre…
                          </button>
                        </div>
                      )}
                    </>
                  )}
                </>
              ) : (
                <div className="tb-always-step">
                  <h2 id="tb-confirm-title" className="tb-confirm-title">Permitir siempre a {botLabel}</h2>
                  <p id="tb-confirm-summary" className="tb-confirm-summary">{actionSummary} · {conf.origin || conf.host}</p>
                  <p className="tb-hint">Elige dónde se aplicará este permiso:</p>
                  {canOriginScope && (
                    <label className="tb-radio-row">
                      <input
                        type="radio"
                        name={`always-scope-${conf.id}`}
                        checked={alwaysScope === "origin"}
                        onChange={() => setAlwaysScope("origin")}
                      />
                      <span>Solo en {conf.origin}</span>
                    </label>
                  )}
                  {canAllScope && (
                    <label className="tb-radio-row">
                      <input
                        type="radio"
                        name={`always-scope-${conf.id}`}
                        checked={alwaysScope === "all"}
                        onChange={() => setAlwaysScope("all")}
                      />
                      <span>En todos los sitios <span className="tb-confirm-option-sub">Excepto sitios sensibles</span></span>
                    </label>
                  )}
                  <p className="tb-hint">Puedes revocarlo en el menú ···.</p>
                  <div className="tb-confirm-buttons">
                    <button
                      type="button"
                      className="tb-btn"
                      onClick={() => { setConfirmMoreOpen(false); setAlwaysOpenForId(null); setAlwaysScope(""); }}
                    >
                      Volver
                    </button>
                    <button
                      type="button"
                      className="tb-btn tb-btn-primary"
                      disabled={!alwaysScope}
                      onClick={() => respondConfirm(alwaysScope === "origin" ? "always_origin" : "always_all")}
                    >
                      Confirmar permiso
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        );
      })()}
    </div>
  );
}
