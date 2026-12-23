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
import {
  DEFAULT_LOCALE,
  LOCALE_LABELS,
  SUPPORTED_LOCALES,
  resolveLocale,
  t as translate,
} from "../../../shared/i18n/index.mts";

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

function countLabel(locale: string, keyBase: "count.tabs" | "count.tasks", count: number): string {
  return translate(locale, `${keyBase}.${count === 1 ? "one" : "other"}`, { count });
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

function evaluateCodeInput(raw: string, probe: LocalProbeState, locale: string = DEFAULT_LOCALE): CodeInputState {
  const s = raw.trim();
  if (!s) return { kind: "empty", error: null };
  if (s.startsWith("tbsetup1.")) {
    const parsed = parseSetupCode(s, Date.now());
    if (!parsed.ok) {
      if (parsed.error === "expired") {
        return { kind: "expired", error: translate(locale, "onboarding.codeExpired") };
      }
      return { kind: "invalid", error: translate(locale, "onboarding.codeInvalid") };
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
      return { kind: "short_checking", error: translate(locale, "onboarding.codeShortSearching") };
    }
    if (!probe.bridge) {
      return { kind: "short_no_local", error: translate(locale, "onboarding.codeShortNoLocal") };
    }
    const threebotUrl = probe.bridge.threebotUrl || probe.threebot?.url || "http://127.0.0.1:3780/";
    const checkedThreebot = normalizeThreebotUrl(threebotUrl);
    if (!checkedThreebot.ok) {
      return { kind: "invalid", error: translate(locale, "onboarding.codeInvalid") };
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
  return { kind: "invalid", error: translate(locale, "onboarding.codeInvalid") };
}

function mcpConfigErrorMessage(code: string, slug: string, name: string | null, locale: string = DEFAULT_LOCALE): string {
  const who = name || slug;
  switch (code) {
    case "bot_revoked":
      return translate(locale, "mcp.error.bot_revoked");
    case "bot_not_enabled":
      return translate(locale, "mcp.error.bot_not_enabled", { bot: who });
    case "scope_missing":
      return translate(locale, "mcp.error.scope_missing");
    case "operation_not_allowed":
      return translate(locale, "mcp.error.operation_not_allowed", { slug });
    case "rate_limited":
      return translate(locale, "mcp.error.rate_limited");
    case "invalid_arguments":
      return translate(locale, "mcp.error.invalid_arguments");
    case "no_gesture":
      return translate(locale, "mcp.error.no_gesture");
    case "device_offline":
    case "timeout":
    case "offline":
      return translate(locale, "mcp.error.offline");
    default:
      return translate(locale, "mcp.error.default");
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

function taskStateLabel(task: SwTask, locale: string = DEFAULT_LOCALE): string {
  if (task.stopping) return translate(locale, "taskState.stopping");
  switch (task.state) {
    case "active": return translate(locale, task.acting ? "taskState.working" : "taskState.waiting");
    case "standby": return translate(locale, task.acting ? "taskState.working" : "taskState.waiting");
    case "human_control": return translate(locale, "taskState.humanControl");
    case "paused_offline": return translate(locale, "taskState.offline");
    default: return translate(locale, "taskState.ended");
  }
}

export function App() {
  const clientRef = useRef<SwClient | null>(null);
  if (!clientRef.current) clientRef.current = new SwClient();
  const client = clientRef.current;
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const contextRef = useRef<ThreebotContext | null>(null);
  const rescueAttemptedRef = useRef(false);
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

  const activeLocale = resolveLocale({
    preference: sw.locale,
    embedLocale: context?.locale,
    browserLocale: typeof navigator !== "undefined" ? navigator.language : "en",
  });
  const t = useCallback(
    (key: string, params?: Record<string, string | number>) => translate(activeLocale, key, params),
    [activeLocale],
  );

  const threebotOrigin = useMemo(() => originOf(sw.threebotUrl), [sw.threebotUrl]);
  const iframeSrc = useMemo(() => (threebotOrigin ? `${threebotOrigin}/?embed=sidepanel` : ""), [threebotOrigin]);
  const iframeAllowed = Boolean(sw.threebotPaired && (sw.dnrReady || embedStatus?.dnrReady));
  const setupComplete = deriveSetupComplete(sw.paired, sw.threebotPaired, sw.embedMode);
  const connectedNoEmbed = setupComplete && !sw.threebotPaired && sw.embedMode === "absent";

  useEffect(() => { contextRef.current = context; }, [context]);

  useEffect(() => {
    try { document.documentElement.lang = activeLocale; } catch { /* non-DOM context */ }
  }, [activeLocale]);

  // Sync the resolved UI locale to the SW for notifications and overlay labels.
  useEffect(() => {
    void client.request({ type: "syncLocale", locale: activeLocale }).catch(() => {});
  }, [client, activeLocale]);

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
      setStatusAnnouncement(t("app.chatReady"));
      setMyAttemptId(null);
      setApprovalUrl(null);
      setWizardView("code");
      setOnboardingOverride(false);
      bumpedForPairRef.current = false;
    }
  }, [myAttemptId, sw.threebotApproval?.attemptId, sw.threebotApproval?.status, t]);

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

  // Single automatic rescue: if the iframe mounts before DNR is ready (or Threebot never
  // answers threebot:context), refresh getEmbedStatus and remount once after 3.5 s.
  useEffect(() => {
    if (context !== null) rescueAttemptedRef.current = false;
  }, [context !== null]);

  useEffect(() => {
    if (!iframeAllowed || !iframeSrc || context !== null || sw.embedMode !== "present") return;
    if (rescueAttemptedRef.current) return;
    const timer = setTimeout(() => {
      if (rescueAttemptedRef.current) return;
      rescueAttemptedRef.current = true;
      void (async () => {
        try {
          const status = await client.request<EmbedStatus & { ok?: boolean }>({ type: "getEmbedStatus" });
          if (status?.ok) setEmbedStatus(status);
        } catch { /* keep previous status */ }
        setFrameKey((k) => k + 1);
      })();
    }, 3500);
    return () => clearTimeout(timer);
  }, [iframeAllowed, iframeSrc, context, sw.embedMode, client]);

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
            message: t("app.discardedBotSlug", { slug: raw.bot.slug.slice(0, 64) }),
          }).catch(() => {});
        }
        setContext({
          bot: msg.bot, threadId: msg.threadId, mcp: msg.mcp,
          ...(msg.locale ? { locale: msg.locale } : {}),
          ...(msg.theme ? { theme: msg.theme } : {}),
        });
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
  }, [client, threebotOrigin, postActiveTab, postTasks, t]);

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
      setSetupError(t("onboarding.hostPermissionDenied", { origin: threebotOrigin }));
      return;
    }
    const res = await client.request<any>({ type: "recheckPermissions" }).catch(() => null);
    if (res?.dnrReady) {
      const next = await client.request<EmbedStatus>({ type: "getEmbedStatus" }).catch(() => null);
      if (next?.ok) setEmbedStatus(next);
      setFrameKey((k) => k + 1);
      setStatusAnnouncement(t("onboarding.permOriginGranted"));
    }
  };

  const beginThreebotApproval = useCallback(async (): Promise<boolean> => {
    setSetupError(null);
    const res = await client.request<any>({ type: "beginThreebotPairing" }).catch(() => null);
    if (!res?.ok) {
      const code = typeof res?.error === "string" ? res.error : "";
      const map: Record<string, string> = {
        host_permission_missing: t("onboarding.errorHostPermissionMissing"),
        not_paired: t("onboarding.errorNotPaired"),
        embed_absent: t("onboarding.errorEmbedAbsent"),
        invalid_threebot_url: t("onboarding.errorInvalidThreebotUrl"),
      };
      setSetupError(map[code] || t("onboarding.errorBeginApprovalFailed"));
      return false;
    }
    setMyAttemptId(typeof res.attemptId === "string" ? res.attemptId : null);
    setApprovalUrl(typeof res.approvalUrl === "string" ? res.approvalUrl : null);
    setWizardView("approve");
    if (typeof res.approvalUrl === "string" && res.approvalUrl) {
      await chrome.tabs.create({ url: res.approvalUrl }).catch(() => {});
    }
    return true;
  }, [client, t]);

  const authorizeEmbed = useCallback(async (): Promise<boolean> => {
    setSetupError(null);
    if (!threebotOrigin) return false;
    const granted = await requestOriginAccess(threebotOrigin);
    if (!granted) {
      setSetupError(t("onboarding.errorHostPermissionMissing"));
      return false;
    }
    await client.request({ type: "recheckPermissions" }).catch(() => {});
    return beginThreebotApproval();
  }, [beginThreebotApproval, client, threebotOrigin, t]);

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
    setStatusAnnouncement(ok ? t("common.copied") : t("onboarding.copyCommandFailed"));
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
          setSetupError(t("onboarding.errorHostPermissionMissing"));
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
        if (!rawError || /No se puede conectar al bridge|Could not connect to the bridge|timeout/i.test(rawError)) {
          message = t("onboarding.connectTimeout");
        } else if (/Código (caducado|inválido)|quemado|Code (expired|invalid|burned)/i.test(rawError)) {
          message = t("onboarding.connectCodeDead");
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
        setStatusAnnouncement(t("onboarding.connectedContinue"));
      } else {
        setCodeInput("");
        setWizardView("code");
        setOnboardingOverride(false);
        setStatusAnnouncement(t("onboarding.connectedNoEmbed"));
      }
    } finally {
      activatingRef.current = false;
      setActivating(false);
    }
  }, [client, beginThreebotApproval, t]);

  const activateSetup = async () => {
    if (activatingRef.current) return;
    const preview = evaluateCodeInput(codeInput, localProbe, activeLocale);
    if (preview.kind !== "ready") {
      setSetupError(preview.kind === "short_checking"
        ? t("onboarding.checkingBridge")
        : (preview.error || t("onboarding.checkCode")));
      return;
    }
    await activatePreview(preview);
  };

  const activateManualAdvanced = async () => {
    setManualAdvancedError(null);
    const short = normalizeShortCode(manualAdvancedCode);
    if (!short) {
      setManualAdvancedError(t("onboarding.checkCode"));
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
        mixed_loopback: t("onboarding.errorMixedLoopback"),
        threebot_scheme: t("onboarding.errorThreebotScheme"),
        threebot_path: t("onboarding.errorThreebotScheme"),
        threebot_invalid: t("onboarding.errorThreebotScheme"),
        bridge_scheme: t("onboarding.errorBridgeScheme"),
        bridge_path: t("onboarding.errorBridgePath"),
        bridge_invalid: t("onboarding.errorBridgeScheme"),
      };
      setManualAdvancedError(map[code] || t("onboarding.errorManual"));
      return;
    }
    const parsed = parseSetupCode(encoded, Date.now());
    if (!parsed.ok) {
      setManualAdvancedError(t("onboarding.errorManual"));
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
    setStatusAnnouncement(accept ? t("announce.urlUpdated") : t("announce.urlKept"));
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
      setStatusAnnouncement(t("mcp.secretHidden"));
    };
    if (remaining <= 0) { run(); return; }
    mcpSecretTimerRef.current = setTimeout(run, remaining + 25);
    return () => {
      if (mcpSecretTimerRef.current) {
        clearTimeout(mcpSecretTimerRef.current);
        mcpSecretTimerRef.current = null;
      }
    };
  }, [mcpCard?.data?.headerValue, mcpCard?.fetchedAt, t]);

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
        ? { ...cur, loading: false, errorCode: "no_gesture", errorMessage: mcpConfigErrorMessage("no_gesture", slug, name, activeLocale) }
        : cur));
      return;
    }
    const res = await client.request<any>({ type: "requestBotMcpConfig", botSlug: slug, gesture: true }).catch(() => null);
    setMcpCard((cur) => {
      if (!cur || cur.slug !== slug || cur.mode !== mode) return cur;
      if (!res) {
        return { ...cur, loading: false, errorCode: "offline", errorMessage: mcpConfigErrorMessage("offline", slug, name, activeLocale) };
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
      return { ...cur, loading: false, errorCode: code, errorMessage: mcpConfigErrorMessage(code, slug, name, activeLocale) };
    });
  }, [client, activeLocale]);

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
      setMcpCard((cur) => (cur ? { ...cur, manualError: t("mcp.invalidSlug") } : cur));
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
      setMcpCard((cur) => (cur ? { ...cur, manualError: t("mcp.invalidSlug") } : cur));
      return;
    }
    const gesture = userGestureActive();
    if (!botAllowedOnDevice(slug, swRef.current)) {
      setMcpCard((cur) => (cur ? { ...cur, slug, manualError: t("mcp.botBlocked") } : cur));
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
    setMcpCard((cur) => (cur ? { ...cur, copiedField: ok ? field : null, copyStatus: ok ? t("common.copied") : t("common.copyFailed") } : cur));
    setStatusAnnouncement(ok ? t("common.copied") : t("common.copyFailed"));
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
    setMcpCard((cur) => (cur ? { ...cur, checkState: "checking", checkMessage: t("common.checking") } : cur));
    mcpCheckTimerRef.current = setTimeout(() => {
      mcpCheckTimerRef.current = null;
      setMcpCard((cur) => {
        if (!cur) return cur;
        const ctx = contextRef.current;
        if (!ctx || ctx.bot?.slug !== slug) {
          return { ...cur, checkState: "unknown", checkMessage: t("mcp.checkUnknown") };
        }
        if (ctx.mcp === "registered") {
          const seen = Boolean(swRef.current.mcpSeenAt[slug]);
          return {
            ...cur,
            checkState: "registered",
            checkMessage: seen
              ? t("mcp.checkConfiguredSeen", { bot: name })
              : t("mcp.checkConfiguredUnseen", { bot: name }),
          };
        }
        if (ctx.mcp === "missing") {
          return { ...cur, checkState: "missing", checkMessage: t("mcp.checkMissing") };
        }
        if (ctx.mcp === "disabled") {
          return { ...cur, checkState: "disabled", checkMessage: t("mcp.checkDisabled", { bot: name }) };
        }
        return { ...cur, checkState: "unknown", checkMessage: t("mcp.checkUnknown") };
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
      setSetupError(res?.error || t("onboarding.manualTokenInvalid"));
      return;
    }
    setManualPairToken("");
    setManualPairOpen(false);
    setStatusAnnouncement(t("onboarding.browserAuthorized"));
  };

  const doPairBridge = async () => {
    setPairError(null);
    try {
      const res = await client.request<any>({
        type: "pair", bridgeWssUrl: pairUrl.trim(), code: pairCode.trim(),
        deviceName: sw.deviceName || "Threebot Browser",
      });
      if (!res?.ok) setPairError(res?.error || t("pair.errorDefault"));
      else {
        setPairCode("");
        setPairFormOpen(false);
        setStatusAnnouncement(t("pair.linked"));
      }
    } catch {
      setPairError(t("pair.errorDefault"));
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
    setStatusAnnouncement(t("diag.settingsSaved"));
  };

  const handleStopTask = async (taskId: string) => {
    if (localStoppingIds[taskId]) return;
    setActionFeedback(null);
    setLocalStoppingIds((prev) => ({ ...prev, [taskId]: true }));
    setStatusAnnouncement(t("announce.taskStopping"));
    try {
      const res = await client.request<any>({ type: "stopTask", taskId });
      if (!res?.ok) {
        setLocalStoppingIds((prev) => { const n = { ...prev }; delete n[taskId]; return n; });
        setActionFeedback(t("announce.taskStopUnconfirmed"));
        setStatusAnnouncement(t("announce.taskStopFailed"));
      } else {
        setStatusAnnouncement(t("announce.taskStopped"));
      }
    } catch {
      setLocalStoppingIds((prev) => { const n = { ...prev }; delete n[taskId]; return n; });
      setActionFeedback(t("announce.taskStopError"));
      setStatusAnnouncement(t("announce.taskStopFailed"));
    }
  };

  const handleStopAll = async () => {
    if (localStoppingAll) return;
    setActionFeedback(null);
    setLocalStoppingAll(true);
    setStatusAnnouncement(t("announce.stoppingAll"));
    try {
      await client.request({ type: "stopAll" });
      setStatusAnnouncement(t("announce.allStopped"));
    } catch {
      setLocalStoppingAll(false);
      setActionFeedback(t("announce.stopAllFailed"));
    }
  };

  const handleTakeOver = async (taskId: string) => {
    setActionFeedback(null);
    try {
      await client.request({ type: "takeOver", taskId });
      setStatusAnnouncement(t("announce.tookControl"));
    } catch {
      setActionFeedback(t("announce.takeOverFailed"));
    }
  };

  const handleHandBack = async (taskId: string) => {
    setActionFeedback(null);
    try {
      await client.request({ type: "handBack", taskId });
      setStatusAnnouncement(t("announce.controlReturned"));
    } catch {
      setActionFeedback(t("announce.handBackFailed"));
    }
  };

  const handleStopRecording = async (taskId: string) => {
    if (localStoppingRecIds[taskId]) return;
    setLocalStoppingRecIds((prev) => ({ ...prev, [taskId]: true }));
    setStatusAnnouncement(t("announce.stoppingRecording"));
    try {
      await client.request({ type: "stopRecording", taskId });
      setStatusAnnouncement(t("announce.recordingStopped"));
    } catch {
      setLocalStoppingRecIds((prev) => { const n = { ...prev }; delete n[taskId]; return n; });
      setActionFeedback(t("announce.recordingStopFailed"));
    }
  };

  const handleRetryConnection = async () => {
    setActionFeedback(null);
    await client.request({ type: "retryConnection" }).catch(() => {});
  };

  // ---------------------------------------------------------------- derived state (strict separation of connection, permission, task & recording)

  const diagMcp = mcpDiagnosis(context, sw.mcpSeenAt, activeLocale);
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
  let stripHeadlineNoisy = false;

  if (taskCount > 0) {
    if (singleTask) {
      const botLabel = context?.bot?.slug === singleTask.botSlug && currentBotName ? currentBotName : singleTask.botSlug;
      const tabLabel = countLabel(activeLocale, "count.tabs", Math.max(1, singleTask.tabs.length));
      if (isTaskStopping(singleTask)) {
        stripTone = "stopping";
        stripHeadline = t("common.stopping");
      } else if (singleTask.state === "human_control") {
        stripTone = "human";
        stripHeadline = t("strip.youControlTabs", { tabs: tabLabel });
        if (!serverConnected) stripSubnote = t("strip.humanControlOfflineSubnote");
      } else if (singleTask.state === "paused_offline") {
        stripTone = "warning";
        stripHeadline = serverReconnecting
          ? t("strip.pausedReconnecting", { tabs: tabLabel })
          : t("strip.pausedOffline", { tabs: tabLabel });
      } else if (singleTask.acting) {
        stripTone = "working";
        stripHeadline = t("strip.botWorking", { bot: botLabel, tabs: tabLabel });
      } else if (singleTask.state === "active") {
        stripTone = "neutral";
        stripHeadline = singleTask.kind === "shared"
          ? t("strip.sharedWithWaiting", { bot: botLabel })
          : t("strip.botWaitingTabs", { bot: botLabel, tabs: tabLabel });
      } else {
        stripTone = "neutral";
        stripHeadline = t("strip.taskWaiting", { tabs: tabLabel });
      }
    } else {
      const counts = t("strip.counts", {
        tasks: countLabel(activeLocale, "count.tasks", taskCount),
        tabs: countLabel(activeLocale, "count.tabs", totalTabs),
      });
      if (localStoppingAll || liveTasks.every((t) => isTaskStopping(t))) {
        stripTone = "stopping";
        stripHeadline = t("common.stopping");
      } else if (hasMixedStates) {
        stripTone = anyHumanControl ? "human" : "working";
        stripHeadline = t("strip.differentStates", { counts });
      } else if (effectiveStates.has("human_control")) {
        stripTone = "human";
        stripHeadline = t("strip.youHaveControlCounts", { counts });
      } else if (effectiveStates.has("active")) {
        stripTone = "working";
        stripHeadline = t("strip.workingCounts", { counts });
      } else if (effectiveStates.has("paused_offline")) {
        stripTone = "warning";
        stripHeadline = t("strip.pausedOfflineCounts", { counts });
      } else {
        stripTone = "neutral";
        stripHeadline = t("strip.waitingCounts", { counts });
      }
    }
  } else if (sw.embedMode === "present" && !sw.threebotPaired) {
    stripTone = "warning";
    stripHeadline = t("strip.authorizeInThreebot");
  } else if (!sw.paired) {
    stripTone = "warning";
    stripHeadline = t("strip.chatUnlinked");
  } else if (serverRevoked) {
    stripTone = "warning";
    stripHeadline = t("strip.chatRevoked");
  } else if (serverReconnecting) {
    stripTone = "neutral";
    stripHeadline = t("strip.chatReconnecting");
    stripHeadlineNoisy = true;
  } else if (serverUnavailable) {
    stripTone = "warning";
    stripHeadline = t("strip.chatUnavailable");
  } else if (context === null) {
    stripTone = "neutral";
    stripHeadline = connectedNoEmbed ? t("strip.connected") : t("strip.checkingAvailability");
    stripHeadlineNoisy = !connectedNoEmbed;
  } else if (context.bot === null) {
    stripTone = "neutral";
    stripHeadline = t("strip.connectedChooseAssistant");
    stripSubnote = null;
  } else if (!currentBotEnabled) {
    stripTone = "warning";
    stripHeadline = t("strip.botBlocked", { bot: currentBotName ?? currentBotSlug });
    stripSubnote = t("strip.botBlockedSubnote");
  } else if (diagMcp.ok) {
    stripTone = "ready";
    stripHeadline = diagMcp.headline;
  } else if (context.mcp === "missing") {
    stripTone = "warning";
    stripHeadline = diagMcp.headline;
    stripSubnote = !mcpFeatureAvailable
      ? t("strip.updateBridgeHint", { slug: currentBotSlug })
      : null;
  } else if (context.mcp === "disabled") {
    stripTone = "warning";
    stripHeadline = diagMcp.headline;
    stripSubnote = t("strip.enableInSettings", { bot: currentBotName ?? currentBotSlug });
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
      setStatusAnnouncement(t("announce.recordingStarted"));
    } else if (!recId && prevRecordingRef.current) {
      setStatusAnnouncement(t("announce.recordingStopped"));
    }
    prevRecordingRef.current = recId;
  }, [activeRecordingTask?.recording?.recordingId, t]);

  useEffect(() => {
    const prev = prevHeadlineRef.current;
    prevHeadlineRef.current = stripHeadline;
    if (!prev || prev === stripHeadline) return;
    // Skip noisy intermediate checking/reconnecting flashes.
    if (stripHeadlineNoisy) return;
    setStatusAnnouncement(stripHeadline);
  }, [stripHeadline, stripHeadlineNoisy]);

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
    ? t("diag.connectionConnected")
    : serverRevoked
      ? t("diag.connectionRevoked")
      : !sw.paired
        ? t("diag.connectionUnlinked")
        : serverReconnecting
          ? t("diag.connectionReconnecting")
          : t("diag.connectionOffline");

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
    setStatusAnnouncement(t("announce.checkingAgain"));
  };

  const recording = activeRecordingTask?.recording ?? null;
  const recordingStopping = Boolean(
    activeRecordingTask && (recording?.stopping || localStoppingRecIds[activeRecordingTask.taskId]),
  );
  const codeState = useMemo(() => evaluateCodeInput(codeInput, localProbe, activeLocale), [codeInput, localProbe, activeLocale]);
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
        <header className="tb-strip tb-strip-onboarding" aria-label={t("strip.ariaLabel")}>
          <div className="tb-strip-row">
            <span className="tb-onboarding-brand">Threebot Browser</span>
            <button
              ref={settingsBtnRef}
              type="button"
              className={`tb-icon-btn ${settingsOpen ? "tb-icon-btn-active" : ""}`}
              aria-label={t("strip.settingsAria")}
              aria-expanded={settingsOpen}
              aria-controls="tb-settings-panel"
              title={t("strip.settingsAria")}
              onClick={() => setSettingsOpen((v) => !v)}
            >
              <SettingsIcon />
            </button>
          </div>
        </header>
      ) : (
      <header className={`tb-strip tb-tone-${stripTone}`} aria-label={t("strip.ariaLabel")}>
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
            aria-label={t("strip.settingsAria")}
            aria-expanded={settingsOpen}
            aria-controls="tb-settings-panel"
            title={t("strip.settingsAria")}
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
                {pairFormOpen ? t("action.hideForm") : t("action.linkBrowser")}
              </button>
            )}
            {sw.paired && serverRevoked && (
              <button type="button" className="tb-btn tb-btn-primary" onClick={() => setPairFormOpen(true)}>
                {t("action.linkAgain")}
              </button>
            )}
            {sw.paired && serverUnavailable && !serverRevoked && (
              <button type="button" className="tb-btn" onClick={() => void handleRetryConnection()}>
                {t("action.retryConnection")}
              </button>
            )}
            {serverConnected && context?.bot && !canBotUseBrowser && (
              showMcpActivateCta ? (
                <button
                  type="button"
                  className="tb-btn tb-btn-primary"
                  onClick={(e) => openEmbedMcpCard(e.currentTarget)}
                >
                  {t("action.activateIn", { bot: currentBotName ?? currentBotSlug })}
                </button>
              ) : currentBotSlug && !currentBotEnabled ? (
                <button type="button" className="tb-btn tb-btn-primary" onClick={() => void toggleBot(currentBotSlug)}>
                  {t("action.allow")}
                </button>
              ) : context.mcp === "unknown" ? (
                <button type="button" className="tb-btn" onClick={retryMcpCheck}>
                  {t("action.retry")}
                </button>
              ) : (
                <button type="button" className="tb-btn" onClick={() => setSettingsOpen(true)}>
                  {t("action.viewDiagnosis")}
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
                    {t("action.takeControl")}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="tb-btn tb-btn-primary"
                    aria-disabled={isTaskStopping(singleTask) || undefined}
                    onClick={() => { if (!isTaskStopping(singleTask)) void handleHandBack(singleTask.taskId); }}
                  >
                    {t("action.handBack")}
                  </button>
                )}
                <button
                  type="button"
                  className="tb-btn tb-btn-danger"
                  aria-disabled={isTaskStopping(singleTask) || undefined}
                  onClick={() => { if (!isTaskStopping(singleTask)) void handleStopTask(singleTask.taskId); }}
                >
                  {isTaskStopping(singleTask) ? t("common.stopping") : t("action.stopTask")}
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
                  {detailOpen ? t("action.hideDetail") : t("action.viewTasks")}
                </button>
                <button
                  type="button"
                  className="tb-btn tb-btn-danger"
                  aria-disabled={localStoppingAll || undefined}
                  onClick={() => { if (!localStoppingAll) void handleStopAll(); }}
                >
                  {localStoppingAll ? t("common.stopping") : t("action.stopAll", { count: taskCount })}
                </button>
              </>
            )}
          </div>
        )}

        {/* Simultaneous recording indicator: orthogonal to control state, always visible while recording. */}
        {activeRecordingTask && recording && (
          <div className="tb-rec-bar" aria-label={t("strip.recordingAria")}>
            <div className="tb-rec-info">
              <RecIcon />
              <span>
                {recordingStopping ? t("action.stoppingRecording") : t("strip.recordingActivePrefix")}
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
              {recordingStopping ? t("common.stopping") : t("action.stopRecording")}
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
              const host = task.tabs[0]?.host || task.lockedOrigin || t("detail.noSite");
              const tabCountLabel = countLabel(activeLocale, "count.tabs", Math.max(1, task.tabs.length));
              return (
                <div key={task.taskId} className="tb-detail-card">
                  <div className="tb-detail-meta">
                    <span className="tb-detail-title">
                      {task.botSlug} · {host}
                    </span>
                    <span className="tb-detail-sub">
                      {task.kind === "shared" ? t("detail.sharedTab") : t("detail.ownGroup")} · {tabCountLabel} · {taskStateLabel(task, activeLocale)}
                    </span>
                    {task.state === "human_control" && (
                      <span className="tb-detail-note">
                        {t("detail.botCannotAct")}
                      </span>
                    )}
                    {task.tabs.length > 1 && (
                      <ul className="tb-detail-tabs">
                        {task.tabs.map((tb) => (
                          <li key={tb.tabId}>{tb.host || tb.origin || t("detail.tabFallback", { id: tb.tabId })}</li>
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
                          {t("action.takeControlHost", { host })}
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="tb-btn tb-btn-primary"
                          aria-disabled={stopping || undefined}
                          onClick={() => { if (!stopping) void handleHandBack(task.taskId); }}
                        >
                          {t("action.handBackHost", { host })}
                        </button>
                      )}
                      <button
                        type="button"
                        className="tb-btn tb-btn-danger"
                        aria-disabled={stopping || undefined}
                        onClick={() => { if (!stopping) void handleStopTask(task.taskId); }}
                      >
                        {stopping ? t("common.stopping") : t("action.stopHost", { host })}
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
        <section className="tb-card tb-url-change" role="alert" aria-label={t("urlChange.aria")}>
          <p className="tb-card-title"><strong>{t("urlChange.title")}</strong></p>
          <p className="tb-hint">{t("urlChange.current", { url: sw.threebotUrl })}</p>
          <p className="tb-hint">{t("urlChange.new", { url: sw.threebotUrlSuggestion })}</p>
          <p className="tb-hint">
            {t("urlChange.body")}
          </p>
          <div className="tb-action-row">
            <button type="button" className="tb-btn tb-btn-primary" onClick={() => void resolveThreebotUrlChange(true)}>
              {t("urlChange.useNew")}
            </button>
            <button type="button" className="tb-btn" onClick={() => void resolveThreebotUrlChange(false)}>
              {t("urlChange.keepCurrent")}
            </button>
          </div>
        </section>
      )}

      {/* v0.9.0 compact MCP config guide card (in normal flow; secret only in React state). */}
      {mcpCard && (() => {
        const titleBot = mcpCard.name || mcpCard.slug || t("mcp.aBot");
        const d = mcpCard.data;
        const hasSecret = typeof d?.headerValue === "string" && d.headerValue.length > 0;
        return (
        <section id="tb-mcp-guide" className="tb-settings-panel tb-mcp-card" aria-labelledby="tb-mcp-title">
          <div className="tb-menu-head">
            <h2 id="tb-mcp-title" ref={mcpTitleRef} tabIndex={-1} className="tb-mcp-title">
              {t("mcp.guideTitle", { bot: titleBot })}
            </h2>
            <button type="button" className="tb-btn tb-mcp-close" aria-label={t("mcp.closeAria")} title={t("mcp.closeAria")} onClick={() => closeMcpCard()}>
              ×
            </button>
          </div>
          {mcpCard.mode === "manual" && !mcpCard.success && (
            <div className="tb-mcp-manual">
              <div className="tb-row">
                <input
                  value={mcpCard.manualSlugInput}
                  onChange={(e) => setMcpCard((cur) => (cur ? { ...cur, manualSlugInput: e.target.value, manualError: null } : cur))}
                  placeholder={t("mcp.slugPlaceholder")}
                  aria-label={t("mcp.slugAria")}
                  autoComplete="off"
                />
                {mcpCardManualNorm.slug && !botAllowedOnDevice(mcpCardManualNorm.slug, sw) ? (
                  <button type="button" className="tb-btn tb-btn-primary" onClick={() => void unblockManualBot()}>
                    {t("mcp.allowAndView")}
                  </button>
                ) : (
                  <button type="button" className="tb-btn tb-btn-primary" disabled={!mcpCardManualNorm.slug} onClick={() => void submitManualMcp()}>
                    {t("mcp.viewData")}
                  </button>
                )}
              </div>
              {mcpCardManualNorm.changed && mcpCardManualNorm.slug && (
                <p className="tb-hint">{t("mcp.willUse", { slug: mcpCardManualNorm.slug })}</p>
              )}
              {mcpCard.manualError && <p className="tb-error" role="alert">{mcpCard.manualError}</p>}
            </div>
          )}
          {mcpCard.success ? (
            <div className="tb-mcp-success" role="status">
              <p><strong>{t("mcp.success", { bot: titleBot })}</strong></p>
              <button type="button" className="tb-btn tb-btn-primary" onClick={() => closeMcpCard()}>
                {t("common.close")}
              </button>
            </div>
          ) : (
            <>
              {mcpCard.loading && <p className="tb-hint" role="status">{t("mcp.loading")}</p>}
              {mcpCard.errorMessage && <p className="tb-error" role="alert">{mcpCard.errorMessage}</p>}
              {d && (
                <>
                  <ol className="tb-mcp-steps">
                    <li>{t("mcp.step1", { bot: titleBot })}</li>
                    <li>{t("mcp.step2")}</li>
                  </ol>
                  <div className="tb-mcp-table" role="table" aria-label={t("mcp.tableAria")}>
                    <div className="tb-mcp-row" role="row">
                      <span className="tb-mcp-label" role="rowheader">{t("mcp.rowLabel")}</span>
                      <span className="tb-mcp-value" role="cell" title={d.serverName}>{d.serverName}</span>
                      <button type="button" className="tb-btn" aria-label={t("mcp.copyLabelAria")} onClick={() => void copyMcpField("name", d.serverName)}>
                        {mcpCard.copiedField === "name" ? t("common.copied") : t("common.copy")}
                      </button>
                    </div>
                    <div className="tb-mcp-row" role="row">
                      <span className="tb-mcp-label" role="rowheader">{t("mcp.rowType")}</span>
                      <span className="tb-mcp-value" role="cell">URL</span>
                      <button type="button" className="tb-btn" aria-label={t("mcp.copyTypeAria")} onClick={() => void copyMcpField("type", "URL")}>
                        {mcpCard.copiedField === "type" ? t("common.copied") : t("common.copy")}
                      </button>
                    </div>
                    <div className="tb-mcp-row" role="row">
                      <span className="tb-mcp-label" role="rowheader">{t("mcp.rowUrl")}</span>
                      <span className="tb-mcp-value" role="cell" title={d.mcpUrl}>{d.mcpUrl}</span>
                      <button type="button" className="tb-btn" aria-label={t("mcp.copyUrlAria")} onClick={() => void copyMcpField("url", d.mcpUrl)}>
                        {mcpCard.copiedField === "url" ? t("common.copied") : t("common.copy")}
                      </button>
                    </div>
                    <div className="tb-mcp-row" role="row">
                      <span className="tb-mcp-label" role="rowheader">{t("mcp.rowHeader")}</span>
                      <span className="tb-mcp-value" role="cell">{d.headerName}</span>
                      <button type="button" className="tb-btn" aria-label={t("mcp.copyHeaderAria")} onClick={() => void copyMcpField("headerName", d.headerName)}>
                        {mcpCard.copiedField === "headerName" ? t("common.copied") : t("common.copy")}
                      </button>
                    </div>
                    <div className="tb-mcp-row" role="row">
                      <span className="tb-mcp-label" role="rowheader">{t("mcp.rowValue")}</span>
                      <span className="tb-mcp-value" role="cell">
                        {hasSecret ? (mcpCard.revealed ? d.headerValue : "Bearer ••••••••") : t("mcp.hiddenValue")}
                      </span>
                      <span className="tb-mcp-actions">
                        {hasSecret && (
                          <button type="button" className="tb-btn" aria-label={mcpCard.revealed ? t("mcp.hideValue") : t("mcp.showValue")} onClick={toggleMcpReveal}>
                            {mcpCard.revealed ? t("common.hide") : t("common.show")}
                          </button>
                        )}
                        <button
                          type="button"
                          className="tb-btn"
                          aria-label={t("mcp.copyValueAria")}
                          disabled={!hasSecret}
                          onClick={() => { if (d.headerValue) void copyMcpField("value", d.headerValue); }}
                        >
                          {mcpCard.copiedField === "value" ? t("common.copied") : t("common.copy")}
                        </button>
                      </span>
                    </div>
                  </div>
                  {!hasSecret && (
                    <div className="tb-mcp-expired">
                      <p className="tb-hint" role="status">{t("mcp.secretHidden")}</p>
                      <button
                        type="button"
                        className="tb-btn tb-btn-primary"
                        onClick={() => {
                          const gesture = userGestureActive();
                          void fetchMcpConfigFor(mcpCard.mode, mcpCard.slug, mcpCard.name, gesture);
                        }}
                      >
                        {t("mcp.renewSecret")}
                      </button>
                    </div>
                  )}
                  {d.mcpUrlScope === "bridge-host" && (
                    <p className="tb-hint tb-mcp-scope">{t("mcp.scopeNote")}</p>
                  )}
                  <div className="tb-mcp-foot">
                    <span className="tb-hint" role="status">
                      {mcpCard.checkState === "checking" ? t("common.checking") : (mcpCard.checkMessage || t("mcp.waitingSave"))}
                    </span>
                    <button type="button" className="tb-btn" aria-label={t("mcp.checkAria")} onClick={() => checkMcpAdded()}>
                      {mcpCard.checkState === "checking" ? t("common.checking") : t("mcp.checkButton")}
                    </button>
                  </div>
                  {mcpCard.checkState === "disabled" && (
                    <button
                      type="button"
                      className="tb-btn"
                      onClick={() => setMcpCard((cur) => (cur ? { ...cur, checkState: "disabled_help", checkMessage: t("mcp.disabledHelp", { bot: cur.name || cur.slug }) } : cur))}
                    >
                      {t("mcp.showHowToEnable")}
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
        <section className="tb-assistant" aria-label={t("hostPerm.aria")}>
          <div className="tb-card">
            <p className="tb-card-title"><strong>{t("hostPerm.title", { origin: threebotOrigin })}</strong></p>
            <p className="tb-hint">
              {t("hostPerm.body")}
            </p>
            {setupError && <p className="tb-error" role="alert">{setupError}</p>}
            <button type="button" className="tb-btn tb-btn-primary" onClick={() => void authorizeHostPermission()}>
              {t("hostPerm.authorize", { origin: threebotOrigin })}
            </button>
          </div>
        </section>
      )}

      {/* v0.9.0 single code-first onboarding + SW-owned approval step. */}
      {showOnboarding && (
        <main className="tb-onboarding" aria-label={t("onboarding.ariaConnect")}>
          <div className="tb-onboarding-inner">
            <img className="tb-onboarding-icon" src="icons/icon128.png" alt="" width={40} height={40} />

            {approvalFlowActive ? (
              <>
                <p className="tb-onboarding-progress">{t("onboarding.step2of2")}</p>
                {approvalPhase === "pending" ? (
                  <>
                    <h1 ref={wizardTitleRef} tabIndex={-1} className="tb-onboarding-title">
                      {t("onboarding.approvalTitle")}
                    </h1>
                    <p className="tb-onboarding-lead">{t("onboarding.approvalLead")}</p>
                    <p className="tb-code" role="status">
                      {t("onboarding.verificationCode")} <strong>{approvalCode || "…"}</strong>
                    </p>
                    <p className="tb-onboarding-lead" role="status">{t("onboarding.waitingAuthorization")}</p>
                    {setupError && <p className="tb-error" role="alert">{setupError}</p>}
                    <div className="tb-onboarding-actions">
                      <button
                        type="button"
                        className="tb-btn tb-btn-primary tb-btn-block"
                        onClick={() => { if (approvalUrl) void chrome.tabs.create({ url: approvalUrl }).catch(() => {}); }}
                      >
                        {t("onboarding.reopenThreebot")}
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
                        {t("onboarding.back")}
                      </button>
                    </div>
                    <button
                      type="button"
                      className="tb-btn-link tb-onboarding-link"
                      onClick={() => setManualPairOpen((v) => !v)}
                    >
                      {manualPairOpen ? t("onboarding.manualTokenHide") : t("onboarding.manualTokenToggle")}
                    </button>
                    {manualPairOpen && (
                      <div className="tb-onboarding-advanced">
                        <label className="tb-field">{t("onboarding.manualTokenLabel")}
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
                          {t("onboarding.completeAuthorization")}
                        </button>
                      </div>
                    )}
                  </>
                ) : (
                  <>
                    <h1 ref={wizardTitleRef} tabIndex={-1} className="tb-onboarding-title">
                      {t("onboarding.notCompletedTitle")}
                    </h1>
                    <p className="tb-onboarding-lead">
                      {t("onboarding.notCompletedBody", {
                        reason: approvalPhase === "expired"
                          ? t("onboarding.reasonExpired")
                          : approvalPhase === "cancelled"
                            ? t("onboarding.reasonCancelled")
                            : t("onboarding.reasonSuperseded"),
                      })}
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
                        {t("onboarding.tryAgain")}
                      </button>
                    </div>
                  </>
                )}
              </>
            ) : (
              <>
                <h1 ref={wizardTitleRef} tabIndex={-1} className="tb-onboarding-title">{t("onboarding.title")}</h1>
                {localProbe.phase === "checking" ? (
                  <>
                    <p className="tb-onboarding-lead">{t("onboarding.leadPaste")}</p>
                    <p className="tb-hint" role="status">{t("onboarding.searching")}</p>
                  </>
                ) : localProbe.bridge ? (
                  <p className="tb-onboarding-lead">
                    {t("onboarding.leadLocalFound")}
                  </p>
                ) : (
                  <p className="tb-onboarding-lead">{t("onboarding.leadPaste")}</p>
                )}
                <label className="tb-field">{t("onboarding.codeLabel")}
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
                    ? t("onboarding.helpLocalBridge")
                    : t("onboarding.helpRunPair")}
                </p>
                {codeState.kind === "ready" && (
                  <div className="tb-setup-preview" aria-label={t("onboarding.previewAria")}>
                    <p className="tb-setup-host"><span>{t("onboarding.previewThreebot")}</span> <strong>{hostLabel(codeState.threebotUrl)}</strong></p>
                    <p className="tb-setup-host"><span>{t("onboarding.previewBridge")}</span> <strong>{hostLabel(codeState.bridgeWssUrl)}</strong></p>
                    {codeState.expiresInMin !== null && (
                      <p className="tb-hint">{t("onboarding.expiresIn", { min: codeState.expiresInMin })}</p>
                    )}
                    <p className="tb-hint">{t("onboarding.pasteOwnCodes")}</p>
                    {codeState.hostsDiffer && (
                      <p className="tb-warn">
                        {t("onboarding.hostsDiffer")}
                      </p>
                    )}
                    {codeState.reinforcedWarning && (
                      <p className="tb-warn tb-warn-strong" role="alert">
                        {t("onboarding.reinforcedWarning")}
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
                  {activating ? t("common.connecting") : (setupError ? t("common.retry") : t("onboarding.connect"))}
                </button>
                {sw.paired && sw.embedMode === "present" && !sw.threebotPaired && (
                  <button
                    type="button"
                    className="tb-btn tb-btn-block"
                    onClick={() => void authorizeEmbed()}
                  >
                    {t("onboarding.continueAuth")}
                  </button>
                )}
                <button
                  type="button"
                  className="tb-btn-link tb-onboarding-link"
                  aria-expanded={noCodeOpen}
                  aria-controls="tb-no-code"
                  onClick={() => setNoCodeOpen((v) => !v)}
                >
                  {t("onboarding.whereCode")}
                </button>
                {noCodeOpen && (
                  <div id="tb-no-code" className="tb-onboarding-advanced">
                    <p className="tb-hint">
                      {t("onboarding.helpRunPairBody")}
                    </p>
                    <div className="tb-command-row">
                      <code className="tb-command">npm run pair</code>
                      <button type="button" className="tb-btn" onClick={() => void copySetupCommand()}>
                        {commandCopied === "copied" ? t("common.copied") : t("common.copy")}
                      </button>
                    </div>
                    {commandCopied === "failed" && (
                      <p className="tb-error" role="alert">{t("onboarding.copyCommandFailed")}</p>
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
                  {t("onboarding.manualAdvanced")}
                </button>
                {manualAdvancedOpen && (
                  <div id="tb-manual-advanced" className="tb-onboarding-advanced">
                    <label className="tb-field">{t("onboarding.manualThreebotUrl")}
                      <input
                        value={manualAdvancedThreebot}
                        onChange={(e) => { setManualAdvancedThreebot(e.target.value); setManualAdvancedError(null); }}
                        placeholder="https://tuservidor.ts.net/"
                      />
                    </label>
                    <label className="tb-field">{t("onboarding.manualBridgeUrl")}
                      <input
                        value={manualAdvancedBridge}
                        onChange={(e) => { setManualAdvancedBridge(e.target.value); setManualAdvancedError(null); }}
                        placeholder="wss://tuservidor.ts.net:10007/ws"
                      />
                    </label>
                    <label className="tb-field">{t("onboarding.manualShortCode")}
                      <input
                        value={manualAdvancedCode}
                        onChange={(e) => { setManualAdvancedCode(e.target.value); setManualAdvancedError(null); }}
                        placeholder="ABCDE-FGHJK"
                        autoComplete="off"
                      />
                    </label>
                    {manualAdvancedError && <p className="tb-error" role="alert">{manualAdvancedError}</p>}
                    <button type="button" className="tb-btn tb-btn-block" disabled={activating} onClick={() => void activateManualAdvanced()}>
                      {activating ? t("common.connecting") : t("onboarding.connectManual")}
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
        <section className="tb-assistant" aria-label={t("pair.aria")}>
          <div className="tb-card">
            <p className="tb-card-title"><strong>{t("pair.title")}</strong></p>
            <p className="tb-hint">
              {t("pair.hintBefore")} <code>npm run pair</code> {t("pair.hintAfter")}
            </p>
            <label className="tb-field">{t("pair.serverLabel")}
              <input value={pairUrl} onChange={(e) => setPairUrl(e.target.value)} />
            </label>
            <label className="tb-field">{t("pair.codeLabel")}
              <input value={pairCode} onChange={(e) => setPairCode(e.target.value)} autoComplete="off" />
            </label>
            {pairError && <p className="tb-error" role="alert">{pairError}</p>}
            <div className="tb-action-row">
              <button type="button" className="tb-btn tb-btn-primary" disabled={!pairCode.trim()} onClick={() => void doPairBridge()}>
                {t("pair.linkButton")}
              </button>
              <button type="button" className="tb-btn" onClick={() => setPairFormOpen(false)}>
                {t("common.cancel")}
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
          aria-label={t("diag.aria")}
        >
          <div className="tb-menu-head">
            <strong>{t("diag.title")}</strong>
            <button
              type="button"
              className="tb-btn"
              onClick={() => { setSettingsOpen(false); settingsBtnRef.current?.focus(); }}
            >
              {t("common.close")}
            </button>
          </div>

          <label className="tb-field tb-language-field">
            {t("language.label")}
            <select
              value={sw.locale}
              aria-label={t("language.label")}
              onChange={(e) => { void client.request({ type: "updateSettings", locale: e.target.value }).catch(() => {}); }}
            >
              <option value="auto">{t("language.auto")}</option>
              {SUPPORTED_LOCALES.map((loc) => (
                <option key={loc} value={loc}>{LOCALE_LABELS[loc]}</option>
              ))}
            </select>
          </label>

          <ol className="tb-diag">
            <li>
              <span>{sw.threebotPaired ? "✓" : "○"} {t("diag.step1")}</span>
              {!sw.threebotPaired && sw.embedMode !== "absent" && (
                <button type="button" className="tb-btn" onClick={() => void authorizeEmbed()}>{t("diag.authorizeInThreebot")}</button>
              )}
              {sw.threebotPaired && (
                <button type="button" className="tb-btn" onClick={() => void authorizeEmbed()}>
                  {t("diag.renewAuthorization")}
                </button>
              )}
              {sw.threebotPaired && (
                <button type="button" className="tb-btn" onClick={() => { void client.request({ type: "forgetThreebotDevice" }).catch(() => {}); }}>
                  {t("diag.forgetInBrowser")}
                </button>
              )}
              {sw.threebotPaired && (
                <span className="tb-hint">{t("diag.forgetHint")}</span>
              )}
            </li>
            <li>
              <span>{serverConnected ? "✓" : "○"} {t("diag.step2", { state: connectionDiagLabel })}{sw.wsError ? ` (${sw.wsError})` : ""}</span>
              {!sw.paired && (
                <button type="button" className="tb-btn" onClick={() => { setSettingsOpen(false); setPairFormOpen(true); }}>
                  {t("action.linkBrowser")}
                </button>
              )}
              {sw.paired && !serverConnected && !serverRevoked && (
                <button type="button" className="tb-btn" onClick={() => void handleRetryConnection()}>
                  {t("action.retryConnection")}
                </button>
              )}
              {sw.paired && (
                <button type="button" className="tb-btn" onClick={() => void client.request({ type: "forgetPairing" }).catch(() => {})}>
                  {t("diag.forgetPairing")}
                </button>
              )}
            </li>
            <li>
              <span>
                {context?.bot && currentBotEnabled ? "✓" : "○"} {t("diag.step3")}
                {context?.bot ? ` — ${currentBotName ?? currentBotSlug}` : t("diag.openAssistant")}
              </span>
              {context?.bot && (
                <button type="button" className="tb-btn" onClick={() => void toggleBot(context.bot!.slug)}>
                  {currentBotEnabled ? t("common.block") : t("common.allow")}
                </button>
              )}
            </li>
            <li>
              <span>
                {context?.bot && diagMcp.ok ? "✓" : "○"} {t("diag.step4", { detail: context?.bot ? diagMcp.detail : t("diag.openAssistantShort") })}
              </span>
            </li>
          </ol>

          <h3>{t("diag.mcpDataTitle")}</h3>
          <p className="tb-hint">
            {t("diag.mcpDataHint")}
          </p>
          {!mcpFeatureAvailable && (
            <p className="tb-hint">
              {t("diag.upgradeBridgeHint")}
            </p>
          )}
          {context?.bot && (
            <button
              type="button"
              className="tb-btn tb-btn-block"
              onClick={(e) => { setSettingsOpen(false); openEmbedMcpCard(e.currentTarget); }}
            >
              {t("diag.viewUpdateMcp", { bot: currentBotName ?? context.bot.slug })}
            </button>
          )}
          <div className="tb-row">
            <input
              value={manualBotSlug}
              onChange={(e) => setManualBotSlug(e.target.value)}
              placeholder={t("mcp.slugPlaceholder")}
              aria-label={t("diag.manualSlugAria")}
            />
            <button
              type="button"
              className="tb-btn"
              disabled={!manualSlugNorm.slug || !mcpFeatureAvailable}
              onClick={(e) => { setSettingsOpen(false); openManualMcpCard(e.currentTarget, manualSlugNorm.slug!, true); }}
            >
              {t("mcp.viewData")}
            </button>
          </div>
          {manualSlugNorm.changed && manualSlugNorm.slug && (
            <p className="tb-hint">{t("mcp.willUse", { slug: manualSlugNorm.slug })}</p>
          )}

          <h3>{t("diag.blockedBotsTitle")}</h3>
          <p className="tb-hint">
            {t("diag.blockedBotsHint")}
          </p>
          {sw.blockedBots.length === 0 && <p className="tb-hint">{t("diag.noBlockedBots")}</p>}
          <ul className="tb-bot-list">
            {sw.blockedBots.map((slug) => (
              <li key={slug}>
                <span>{slug}</span>
                <button type="button" className="tb-btn" onClick={() => void toggleBot(slug)}>{t("common.unblock")}</button>
              </li>
            ))}
          </ul>
          <div className="tb-row">
            <input value={botInput} onChange={(e) => setBotInput(e.target.value)} placeholder={t("mcp.slugPlaceholder")} aria-label={t("diag.blockBotAria")} />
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
              {t("common.block")}
            </button>
          </div>
          {botInputNorm.changed && botInputNorm.slug && (
            <p className="tb-hint">{t("mcp.willUse", { slug: botInputNorm.slug })}</p>
          )}

          <h3>{t("diag.savedGrantsTitle")}</h3>
          <p className="tb-hint">{t("diag.savedGrantsHint")}</p>
          {sw.savedGrants.length === 0 ? (
            <p className="tb-hint">{t("diag.noSavedGrants")}</p>
          ) : (
            <>
              <ul className="tb-grant-list">
                {sw.savedGrants.map((g) => (
                  <li key={g.id}>
                    <span className="tb-grant-meta">
                      <strong>{g.botSlug}</strong> · {g.action === "evaluate" ? t("action.evaluate") : t("action.upload")} · {g.scope === "all" ? t("diag.grants.allSites") : (g.origin || t("diag.grants.site"))}
                    </span>
                    <button
                      type="button"
                      className="tb-btn"
                      onClick={() => {
                        void client.request({ type: "revokeGrant", id: g.id }).catch(() => {});
                        setStatusAnnouncement(t("diag.grantRevoked"));
                      }}
                    >
                      {t("diag.revoke")}
                    </button>
                  </li>
                ))}
              </ul>
              <button
                type="button"
                className="tb-btn tb-btn-danger"
                onClick={() => {
                  void client.request({ type: "revokeAllGrants" }).catch(() => {});
                  setStatusAnnouncement(t("diag.allGrantsRevoked"));
                }}
              >
                {t("diag.revokeAll")}
              </button>
            </>
          )}

          <h3>{t("diag.domainsTitle")}</h3>
          <p className="tb-hint">{t("diag.domainsHint")}</p>
          <label className="tb-field">{t("diag.blockedLabel")}
            <textarea value={blockedText} onChange={(e) => setBlockedText(e.target.value)} rows={2} />
          </label>
          <label className="tb-field">{t("diag.sensitiveLabel")}
            <textarea value={sensitiveText} onChange={(e) => setSensitiveText(e.target.value)} rows={2} />
          </label>
          <label className="tb-check">
            <input type="checkbox" checked={compatText} onChange={(e) => setCompatText(e.target.checked)} />
            {t("diag.compatLabel")}
          </label>
          {compatText && (
            <p className="tb-warn" role="alert">
              {t("diag.compatWarning")}
            </p>
          )}
          <div className="tb-action-row">
            <button type="button" className="tb-btn tb-btn-primary" onClick={() => void saveDomainSettings()}>
              {t("diag.saveSettings")}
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
            title={t("chat.iframeTitle")}
            onLoad={onIframeLoad}
          />
        ) : connectedNoEmbed ? (
          <section className="tb-card tb-no-embed" aria-label={t("chat.noEmbedAria")}>
            <p className="tb-card-title"><strong>{t("chat.noEmbedTitle")}</strong></p>
            <p className="tb-hint">{t("chat.noEmbedHint")}</p>
            <div className="tb-action-row">
              <button
                type="button"
                className="tb-btn tb-btn-primary"
                onClick={() => { void chrome.tabs.create({ url: sw.threebotUrl }).catch(() => {}); }}
              >
                {t("chat.openThreebot")}
              </button>
              <button
                type="button"
                className="tb-btn"
                onClick={(e) => openManualMcpCard(e.currentTarget, "", false)}
              >
                {t("chat.viewMcpData")}
              </button>
              <button
                type="button"
                className="tb-btn"
                onClick={() => { setOnboardingOverride(true); setWizardView("code"); setSetupError(null); }}
              >
                {t("chat.connectAnotherServer")}
              </button>
            </div>
          </section>
        ) : (
          <p className="tb-hint tb-frame-wait">
            {sw.threebotPaired ? t("chat.loading") : t("chat.authorizeAbove")}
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
          ? t("action.evaluate")
          : conf.grantAction === "upload"
            ? t("action.upload")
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
                  <h2 id="tb-confirm-title" className="tb-confirm-title">{t("confirm.title")}</h2>
                  <p id="tb-confirm-summary" className="tb-confirm-summary">
                    <strong>{botLabel}</strong> {t("confirm.wantsTo")} {conf.actionLabel}
                    {conf.host ? <> {t("confirm.onHost")} <strong>{conf.host}</strong></> : null}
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
                        {detailVisible ? `⌃ ${t("confirm.hideDetails")}` : `⌄ ${t("confirm.showDetails")}`}
                      </button>
                      {detailVisible && (
                        <pre id="tb-confirm-detail" className="tb-confirm-detail">{detailEscaped}</pre>
                      )}
                    </>
                  )}
                  <div className="tb-confirm-buttons">
                    <button ref={confirmDenyRef} type="button" className="tb-btn tb-confirm-deny" onClick={() => respondConfirm("denied")}>
                      {t("confirm.deny")}
                    </button>
                    <button type="button" className="tb-btn tb-btn-primary" onClick={() => respondConfirm("allowed")}>
                      {t("confirm.allowOnce")}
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
                        ⌄ {t("confirm.moreOptions")}
                      </button>
                      {confirmMoreOpen && (
                        <div id="tb-confirm-more-options" className="tb-confirm-more-options">
                          <div className="tb-confirm-option">
                            <button type="button" className="tb-btn tb-btn-block" onClick={() => respondConfirm("task")}>
                              {t("confirm.allowTask")}
                            </button>
                            <span className="tb-confirm-option-sub">{t("confirm.allowTaskSub")}</span>
                          </div>
                          <button
                            type="button"
                            className="tb-btn tb-btn-block"
                            onClick={() => { setConfirmMoreOpen(false); setAlwaysScope(""); setAlwaysOpenForId(conf.id); }}
                          >
                            {t("confirm.allowAlways")}
                          </button>
                        </div>
                      )}
                    </>
                  )}
                </>
              ) : (
                <div className="tb-always-step">
                  <h2 id="tb-confirm-title" className="tb-confirm-title">{t("confirm.alwaysTitle", { bot: botLabel })}</h2>
                  <p id="tb-confirm-summary" className="tb-confirm-summary">{actionSummary} · {conf.origin || conf.host}</p>
                  <p className="tb-hint">{t("confirm.chooseScope")}</p>
                  {canOriginScope && (
                    <label className="tb-radio-row">
                      <input
                        type="radio"
                        name={`always-scope-${conf.id}`}
                        checked={alwaysScope === "origin"}
                        onChange={() => setAlwaysScope("origin")}
                      />
                      <span>{t("confirm.onlyOrigin", { origin: conf.origin || "" })}</span>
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
                      <span>{t("confirm.allSites")} <span className="tb-confirm-option-sub">{t("confirm.allSitesSub")}</span></span>
                    </label>
                  )}
                  <p className="tb-hint">{t("confirm.revokeHint")}</p>
                  <div className="tb-confirm-buttons">
                    <button
                      type="button"
                      className="tb-btn"
                      onClick={() => { setConfirmMoreOpen(false); setAlwaysOpenForId(null); setAlwaysScope(""); }}
                    >
                      {t("confirm.back")}
                    </button>
                    <button
                      type="button"
                      className="tb-btn tb-btn-primary"
                      disabled={!alwaysScope}
                      onClick={() => respondConfirm(alwaysScope === "origin" ? "always_origin" : "always_all")}
                    >
                      {t("confirm.confirmPermission")}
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
