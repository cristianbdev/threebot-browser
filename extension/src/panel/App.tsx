import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { buildEntries, isActiveRun, type Entry } from "@threebot/lib/transcript";
import { BotAvatar } from "./BotAvatar";
import { SwClient, INITIAL_STATE, type SwState, type SwTask } from "./swClient";
import {
  EMPTY_CHAT_STATE,
  applyChatFrame,
  applyChatSignal,
  latestActiveRunId,
  parseMyBrowserRef,
  sortedItems,
  sortedRuns,
  stripMyBrowserRef,
  type ThreadChatState,
} from "./chatState";

interface BotInfo {
  slug: string;
  name: string;
  label: string;
  color: string | null;
  shape: string | null;
  material: string | null;
  avatarDefinition: unknown;
  projectId: string | null;
  mainThreadId: string;
  primary: boolean;
  section: string | null;
}

interface ActiveTabInfo {
  tabId: number;
  origin: string;
  host: string;
  titleUntrusted: string;
  faviconUrl: string;
  blocked: boolean;
  sensitive: boolean;
}

interface PendingChip {
  tabId: number;
  origin: string;
  host: string;
  faviconUrl: string;
  scopeKey: string;
}

const TASK_STATE_LABELS: Record<string, string> = {
  standby: "En espera · acceso disponible",
  active: "En actividad",
  human_control: "Tienes el control",
  paused_offline: "Sin conexión · tarea pausada",
};

function hostOfUrl(url: string): string {
  try { return new URL(url).hostname; } catch { return url; }
}

function formatCountdown(expiresAt: number, now: number): string {
  const seconds = Math.max(0, Math.ceil((expiresAt - now) / 1000));
  const mm = Math.floor(seconds / 60);
  const ss = String(seconds % 60).padStart(2, "0");
  return `${mm}:${ss}`;
}

function renderRichText(text: string, keyPrefix: string) {
  const segments: Array<{ code: boolean; text: string }> = [];
  const fence = /```[^\n]*\n?([\s\S]*?)```/g;
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = fence.exec(text)) !== null) {
    if (match.index > last) segments.push({ code: false, text: text.slice(last, match.index) });
    segments.push({ code: true, text: match[1] ?? "" });
    last = match.index + match[0].length;
  }
  if (last < text.length) segments.push({ code: false, text: text.slice(last) });
  if (segments.length === 0) segments.push({ code: false, text });
  return segments.map((seg, i) =>
    seg.code ? (
      <pre key={`${keyPrefix}-c${i}`}><code>{seg.text}</code></pre>
    ) : (
      <span key={`${keyPrefix}-t${i}`}>{seg.text}</span>
    ),
  );
}

function UserEntry({ entry, threebotUrl, knownTaskIds }: { entry: Extract<Entry, { kind: "user" }>; threebotUrl: string; knownTaskIds: ReadonlySet<string> }) {
  const ref = parseMyBrowserRef(entry.text, knownTaskIds);
  const display = ref ? stripMyBrowserRef(entry.text) : entry.text;
  return (
    <div className="tb-msg-user">
      <div className="tb-bubble tb-bubble-user">{renderRichText(display, entry.id)}</div>
      {ref && (
        <span className="tb-share-chip" title={ref.origin}>
          Pestaña compartida · {ref.host}{ref.active ? "" : " · terminada"}
          <a href={threebotUrl} target="_blank" rel="noreferrer" aria-label="Abrir en Threebot">↗</a>
        </span>
      )}
    </div>
  );
}

function EntryRow({ entry, threebotUrl, secretThreadId, knownTaskIds }: { entry: Entry; threebotUrl: string; secretThreadId?: string; knownTaskIds: ReadonlySet<string> }) {
  switch (entry.kind) {
    case "date":
      return (
        <div className="tb-event-line" role="presentation">
          {new Intl.DateTimeFormat("es", { day: "numeric", month: "long", year: "numeric" }).format(new Date(entry.at))}
        </div>
      );
    case "user":
      return <UserEntry entry={entry} threebotUrl={threebotUrl} knownTaskIds={knownTaskIds} />;
    case "bot":
      return (
        <div className="tb-msg-bot">
          <div className="tb-bubble tb-bubble-bot">{renderRichText(entry.text, entry.id)}</div>
        </div>
      );
    case "event":
      return (
        <div className="tb-event-line">
          {entry.strong ? <strong>{entry.strong} </strong> : null}
          {entry.text}
        </div>
      );
    case "tool-group":
      return (
        <div aria-label="Actividad del bot">
          {entry.calls.map((call: any) => (
            <div key={call.id} className="tb-tool-row">
              {String(call.title || call.summary || call.label || call.name || "Actividad")}
            </div>
          ))}
        </div>
      );
    case "approval":
    case "question": {
      const prompt = String((entry as any).item?.prompt || (entry as any).request?.prompt || "Solicitud del bot");
      return (
        <div className="tb-card">
          <p style={{ marginTop: 0 }}>{prompt}</p>
          <a href={secretThreadId ? `${threebotUrl}?thread=${encodeURIComponent(secretThreadId)}` : threebotUrl} target="_blank" rel="noreferrer">
            Responder en Threebot ↗
          </a>
        </div>
      );
    }
    default: {
      const anyEntry = entry as any;
      const text = String(anyEntry.text || anyEntry.title || anyEntry.summary || "");
      if (!text) return null;
      return <div className="tb-event-line">{text}</div>;
    }
  }
}

/** ARGUS-15: modal dialog with initial focus, Tab trap, Escape and focus return. */
function ModalDialog({
  titleId,
  onClose,
  children,
}: {
  titleId: string;
  onClose: () => void;
  children: React.ReactNode;
}) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const restoreRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    restoreRef.current = document.activeElement as HTMLElement | null;
    const dlg = dialogRef.current;
    const focusables = () =>
      Array.from(
        dlg?.querySelectorAll<HTMLElement>(
          "button:not(:disabled), [href], input:not(:disabled), select, textarea, [tabindex]:not([tabindex='-1'])",
        ) ?? [],
      ).filter((el) => el.offsetParent !== null || el === document.activeElement);
    const first = focusables()[0];
    first?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.key === "Tab" && dlg) {
        const items = focusables();
        if (items.length === 0) return;
        const firstItem = items[0]!;
        const lastItem = items[items.length - 1]!;
        if (e.shiftKey && document.activeElement === firstItem) {
          e.preventDefault();
          lastItem.focus();
        } else if (!e.shiftKey && document.activeElement === lastItem) {
          e.preventDefault();
          firstItem.focus();
        }
      }
    };
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      restoreRef.current?.focus?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div
      className="tb-dialog-scrim"
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div
        ref={dialogRef}
        className="tb-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onMouseDown={(e) => e.stopPropagation()}
      >
        {children}
      </div>
    </div>
  );
}

export function App() {
  const clientRef = useRef<SwClient | null>(null);
  if (!clientRef.current) clientRef.current = new SwClient();
  const client = clientRef.current;

  const [sw, setSw] = useState<SwState>(INITIAL_STATE);
  const [bots, setBots] = useState<BotInfo[] | null>(null);
  const [botsError, setBotsError] = useState<string | null>(null);
  const [selectedSlug, setSelectedSlug] = useState<string>(() => {
    try { return localStorage.getItem("tb-selected-bot") || ""; } catch { return ""; }
  });
  const [view, setView] = useState<"chat" | "settings">("chat");
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [tasksOpen, setTasksOpen] = useState(false);
  const [chat, setChat] = useState<ThreadChatState>(EMPTY_CHAT_STATE);
  const [draft, setDraft] = useState("");
  const [chip, setChip] = useState<PendingChip | null>(null);
  const [chipNotice, setChipNotice] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<ActiveTabInfo | null>(null);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [enableDialogSlug, setEnableDialogSlug] = useState<string | null>(null);
  const [originDialog, setOriginDialog] = useState<{ currentOrigin: string } | null>(null);
  const [forgetArmed, setForgetArmed] = useState(false);
  const [pairUrl, setPairUrl] = useState(INITIAL_STATE.bridgeWssUrl);
  const [pairCode, setPairCode] = useState("");
  const [pairName, setPairName] = useState("Brave-Lenovo");
  const [pairError, setPairError] = useState<string | null>(null);
  const [pairBusy, setPairBusy] = useState(false);
  const [blockedText, setBlockedText] = useState("");
  const [sensitiveText, setSensitiveText] = useState("");
  const [themeSel, setThemeSel] = useState("auto");
  const [politeMsg, setPoliteMsg] = useState("");
  const [nowTick, setNowTick] = useState(() => Date.now());
  const [systemDark, setSystemDark] = useState(() =>
    typeof matchMedia !== "undefined" ? matchMedia("(prefers-color-scheme: dark)").matches : false,
  );

  const subIdRef = useRef<string | null>(null);
  const drawerTriggerRef = useRef<HTMLElement | null>(null);
  const dialogTriggerRef = useRef<HTMLElement | null>(null);
  const prevStreamingRef = useRef(false);
  const menuBtnRef = useRef<HTMLButtonElement | null>(null);
  // ARGUS-13: the draft keeps its clientMessageId across retries until ok/definitive rejection.
  const draftMessageIdRef = useRef<string | null>(null);
  const uncertainTextRef = useRef<string>("");
  const [uncertainSend, setUncertainSend] = useState(false);
  const seenConfirmIdsRef = useRef<Set<string>>(new Set());

  const selectedBot = useMemo(
    () => bots?.find((b) => b.slug === selectedSlug) ?? bots?.[0] ?? null,
    [bots, selectedSlug],
  );
  const threadId = selectedBot?.mainThreadId ?? null;
  const scopeKey = `${selectedSlug}:${threadId ?? ""}`;

  // --- SW connection, state and frames ---
  useEffect(() => {
    if (!client.available) return;
    client.connect();
    const offState = client.onState((state) => {
      setSw(state);
      setPairUrl((prev) => (prev === INITIAL_STATE.bridgeWssUrl ? state.bridgeWssUrl : prev));
    });
    const offFrame = client.onFrame((msg) => {
      // ARGUS-09c: only the current subscription may drive this chat state.
      if (!msg.subId || msg.subId !== subIdRef.current) return;
      if (msg.type === "chat.frame" && msg.frame !== undefined) {
        setChat((prev) => applyChatFrame(prev, msg.frame));
      } else if (msg.type === "chat.resync" || msg.type === "chat.end") {
        setChat((prev) => applyChatSignal(prev, { type: msg.type }));
      }
    });
    void client.request<SwState>({ type: "getState" }).then((res: any) => {
      if (res?.state) setSw(res.state as SwState);
    }).catch(() => { /* port state will arrive */ });
    return () => {
      offState();
      offFrame();
      client.disconnect();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const mq = matchMedia("(prefers-color-scheme: dark)");
    const onChange = (ev: MediaQueryListEvent) => setSystemDark(ev.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  // --- bots list (chat scope permitting) ---
  useEffect(() => {
    if (sw.wsState !== "connected" || !sw.scopes.includes("chat")) return;
    let cancelled = false;
    void client.chatRequest("bots.list", {}).then((res) => {
      if (cancelled) return;
      if (res.ok) {
        const list = (res.data?.bots ?? []) as BotInfo[];
        setBots(list);
        setBotsError(null);
        setSelectedSlug((prev) => prev || list.find((b) => b.primary)?.slug || list[0]?.slug || "");
      } else {
        setBotsError(res.error?.message ?? "No se pudieron cargar los bots.");
      }
    });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sw.wsState, sw.scopes.join(",")]);

  // --- subscribe to the selected bot's main thread ---
  useEffect(() => {
    subIdRef.current = null;
    setChat(EMPTY_CHAT_STATE);
    if (!threadId || sw.wsState !== "connected" || !sw.scopes.includes("chat")) return;
    let cancelled = false;
    let localSubId: string | null = null;
    void client.chatRequest("subscribe", { threadId }).then((res) => {
      if (res.ok && typeof res.data?.subId === "string") {
        localSubId = res.data.subId;
        // ARGUS-09c: a late-arriving subId after unmount/switch is cancelled at once.
        if (cancelled) {
          void client.chatRequest("unsubscribe", { subId: localSubId });
          return;
        }
        subIdRef.current = localSubId;
      } else if (!cancelled) {
        setChat((prev) => ({ ...prev, ended: true }));
      }
    });
    return () => {
      cancelled = true;
      const subId = localSubId ?? subIdRef.current;
      if (subId) void client.chatRequest("unsubscribe", { subId });
      if (subIdRef.current === subId) subIdRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [threadId, sw.wsState, sw.scopes.join(",")]);

  const entries = useMemo(() => {
    if (!selectedBot) return [] as Entry[];
    const botCtx: any = {
      slug: selectedBot.slug,
      name: selectedBot.name,
      label: selectedBot.label,
      workspaceRoot: "",
      projectId: selectedBot.projectId,
      mainThreadId: selectedBot.mainThreadId,
      hidden: false,
      primary: selectedBot.primary,
      section: selectedBot.section,
      pinned: false,
      notifications: true,
      createdAt: "",
      shape: selectedBot.shape ?? "",
      color: selectedBot.color ?? "",
    };
    try {
      return buildEntries(sortedItems(chat), {
        bot: botCtx,
        botsByThread: new Map(),
        tasks: [],
        requests: {},
      }) as Entry[];
    } catch {
      return [] as Entry[];
    }
  }, [chat, selectedBot]);

  const activeRunId = useMemo(() => {
    const runs = sortedRuns(chat);
    const active = runs.filter((r) => isActiveRun(r) && r.status !== "queued");
    return active.length ? String(active[active.length - 1].id) : latestActiveRunId(chat);
  }, [chat]);

  // Polite announcements only at streaming start/end (Vera V2).
  useEffect(() => {
    const streaming = Boolean(activeRunId);
    if (streaming && !prevStreamingRef.current && selectedBot) {
      setPoliteMsg(`${selectedBot.name} está respondiendo…`);
    } else if (!streaming && prevStreamingRef.current && selectedBot) {
      setPoliteMsg("Respuesta terminada.");
    }
    prevStreamingRef.current = streaming;
  }, [activeRunId, selectedBot]);

  // ARGUS-15: announce each new consequential confirmation politely, once per id.
  useEffect(() => {
    for (const confirm of sw.pendingConfirmations) {
      if (!seenConfirmIdsRef.current.has(confirm.id)) {
        seenConfirmIdsRef.current.add(confirm.id);
        setPoliteMsg(`${confirm.botSlug} quiere ${confirm.actionLabel} en ${confirm.host}. Responde en la tarjeta de confirmación.`);
      }
    }
  }, [sw.pendingConfirmations]);

  const knownTaskIds = useMemo(() => new Set(sw.tasks.map((t) => t.taskId)), [sw.tasks]);

  // Confirmation countdown tick (visual only, aria-hidden).
  const hasPendingConfirm = sw.pendingConfirmations.length > 0;
  useEffect(() => {
    if (!hasPendingConfirm) return;
    const timer = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [hasPendingConfirm]);

  // Active tab polling for the contextual share bar.
  useEffect(() => {
    if (view !== "chat" || !client.available) return;
    let cancelled = false;
    const fetchTab = () => {
      void client.request<any>({ type: "getActiveTab" }).then((res) => {
        if (!cancelled && res?.ok) setActiveTab(res as ActiveTabInfo);
        else if (!cancelled) setActiveTab(null);
      }).catch(() => { if (!cancelled) setActiveTab(null); });
    };
    fetchTab();
    const timer = setInterval(fetchTab, 4000);
    return () => { cancelled = true; clearInterval(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view]);

  // Chip belongs to one draft (bot + thread): switching drops it with a notice (Iris K).
  useEffect(() => {
    if (chip && chip.scopeKey !== scopeKey) {
      setChip(null);
      setChipNotice("La pestaña compartida se quitó al cambiar de conversación.");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopeKey]);

  // Settings form sync when opening Ajustes.
  useEffect(() => {
    if (view === "settings") {
      setBlockedText(sw.blockedDomains.join("\n"));
      setSensitiveText(sw.sensitiveDomains.join("\n"));
      setThemeSel(sw.theme);
      setForgetArmed(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view]);

  const selectBot = useCallback((slug: string, trigger?: HTMLElement | null) => {
    setSelectedSlug(slug);
    try { localStorage.setItem("tb-selected-bot", slug); } catch { /* ignore */ }
    setDrawerOpen(false);
    if (trigger) drawerTriggerRef.current = trigger;
    requestAnimationFrame(() => drawerTriggerRef.current?.focus());
  }, []);

  const openDrawer = (trigger: HTMLElement) => {
    drawerTriggerRef.current = trigger;
    setDrawerOpen(true);
    requestAnimationFrame(() => {
      document.getElementById("tb-bot-list-first")?.focus();
    });
  };

  const closeDrawer = () => {
    setDrawerOpen(false);
    requestAnimationFrame(() => drawerTriggerRef.current?.focus());
  };

  const headerStatus = useMemo(() => {
    if (!sw.paired) return { dot: "tb-dot-off", text: "Sin vincular" };
    if (sw.wsState === "revoked") return { dot: "tb-dot-off", text: "Dispositivo revocado · Vincular de nuevo" };
    if (sw.wsState === "incompatible") return { dot: "tb-dot-off", text: "Versión incompatible · Actualizar extensión" };
    if (sw.wsState === "reconnecting") return { dot: "tb-dot-warn", text: "Reconectando…" };
    if (sw.wsState !== "connected") return { dot: "tb-dot-warn", text: "Sin conexión" };
    const name = selectedBot?.name || selectedSlug || "Bot";
    return sw.enabledBots.includes(selectedSlug)
      ? { dot: "tb-dot-on", text: `${name} puede usar este navegador` }
      : { dot: "tb-dot", text: `${name} no está habilitado para el navegador` };
  }, [sw, selectedBot, selectedSlug]);

  const urgentAlert = sw.wsState === "revoked"
    ? "Dispositivo revocado: vuelve a vincularlo en Ajustes."
    : sw.wsState === "incompatible"
      ? "Extensión y bridge incompatibles: actualiza la extensión."
      : null;

  const effectiveDark = sw.theme === "dark" || (sw.theme === "auto" && systemDark);

  const sendWithShare = useCallback(async (shareOverride?: { tabId: number; origin: string }) => {
    if (!threadId || sending) return;
    const text = draft.trim();
    if (!text) return;
    setSending(true);
    setSendError(null);
    // ARGUS-13: same clientMessageId across retries (bridge idempotency), 120 s panel
    // timeout so an uncertain result is reconciled, never silently duplicated.
    if (!draftMessageIdRef.current) draftMessageIdRef.current = crypto.randomUUID();
    const share = shareOverride ?? (chip ? { tabId: chip.tabId, origin: chip.origin } : undefined);
    const res = await client.chatRequest("send", {
      threadId,
      clientMessageId: draftMessageIdRef.current,
      text,
      ...(share ? { share: { tabId: share.tabId, expectedOrigin: share.origin } } : {}),
    }, 120_000);
    setSending(false);
    if (res.ok) {
      draftMessageIdRef.current = null;
      setUncertainSend(false);
      setDraft("");
      if (share) {
        setChip(null);
        setChipNotice("Pestaña compartida: la tarea aparece abajo, en el navegador.");
      }
      return;
    }
    if (res.error?.code === "origin_changed" && res.error.currentOrigin) {
      setOriginDialog({ currentOrigin: res.error.currentOrigin });
      return;
    }
    const code = res.error?.code ?? "";
    if (code === "timeout" || code === "device_offline" || code === "t3_unavailable") {
      // Uncertain: T3 may have accepted it. Keep the id; retry reconciles by idempotency.
      uncertainTextRef.current = draft;
      setUncertainSend(true);
      setSendError("Envío incierto: puede que el mensaje sí se haya enviado. Revisa el transcript antes de reintentar.");
    } else {
      // Definitive rejection: next attempt is a new message.
      draftMessageIdRef.current = null;
      setUncertainSend(false);
      setSendError(res.error?.message || "No se pudo enviar.");
    }
    // Draft and chip stay put so nothing is lost (Iris C/K).
  }, [chip, client, draft, sending, threadId]);

  const interruptRun = useCallback(async () => {
    if (!threadId || !activeRunId) return;
    await client.chatRequest("interrupt", { threadId, runId: activeRunId });
  }, [activeRunId, client, threadId]);

  const doPair = async () => {
    setPairBusy(true);
    setPairError(null);
    try {
      const res = await client.request<any>({ type: "pair", bridgeWssUrl: pairUrl.trim(), code: pairCode.trim(), deviceName: pairName.trim() || "Brave-Lenovo" });
      if (!res?.ok) setPairError(res?.error || "No se pudo vincular.");
    } catch {
      setPairError("No se pudo vincular.");
    }
    setPairBusy(false);
  };

  const toggleBotEnabled = async (bot: BotInfo) => {
    const enabled = sw.enabledBots.includes(bot.slug);
    if (enabled) {
      await client.request({ type: "disableBot", botSlug: bot.slug });
    } else {
      dialogTriggerRef.current = document.activeElement as HTMLElement | null;
      setEnableDialogSlug(bot.slug);
    }
  };

  const confirmEnable = async () => {
    if (!enableDialogSlug) return;
    await client.request({ type: "enableBot", botSlug: enableDialogSlug });
    setEnableDialogSlug(null);
    requestAnimationFrame(() => dialogTriggerRef.current?.focus());
  };

  const saveSettings = async () => {
    const parse = (text: string) => text.split(/[\n,]+/).map((s) => s.trim().toLowerCase()).filter(Boolean).slice(0, 200);
    await client.request({
      type: "updateSettings",
      theme: themeSel,
      blockedDomains: parse(blockedText),
      sensitiveDomains: parse(sensitiveText),
    });
    setView("chat");
  };

  const pendingConfirm = sw.pendingConfirmations[0] ?? null;
  const threebotOpenUrl = selectedBot && threadId
    ? `${sw.threebotUrl}?bot=${encodeURIComponent(selectedBot.slug)}&thread=${encodeURIComponent(threadId)}`
    : sw.threebotUrl;

  if (!sw.paired) {
    return (
      <div className={`tb-root${effectiveDark ? " dark" : ""}`} data-theme={effectiveDark ? "dark" : "light"}>
        <div className="tb-settings-scroll">
          <h1 style={{ fontSize: 16 }}>Vincular con el bridge (HP)</h1>
          <p className="tb-hint">Genera un código en el HP con <code>node bridge/cli.mts pair [--scope browser,chat]</code> y pégalo aquí.</p>
          <label className="tb-field">
            <span>URL WSS del bridge</span>
            <input type="url" value={pairUrl} onChange={(e) => setPairUrl(e.target.value)} autoComplete="off" />
          </label>
          <label className="tb-field">
            <span>Código de un solo uso</span>
            <input type="text" value={pairCode} onChange={(e) => setPairCode(e.target.value)} autoComplete="one-time-code" placeholder="10 caracteres" />
          </label>
          <label className="tb-field">
            <span>Nombre de este dispositivo</span>
            <input type="text" value={pairName} onChange={(e) => setPairName(e.target.value)} />
          </label>
          <button type="button" className="tb-btn tb-btn-primary" disabled={pairBusy || !pairCode.trim()} onClick={() => void doPair()}>
            {pairBusy ? "Conectando…" : "Conectar"}
          </button>
          {pairError && <p role="alert" className="tb-hint">{pairError}</p>}
          {!client.available && (
            <p className="tb-hint">Este contexto no tiene APIs de extensión: abre el panel desde Brave (extensión descomprimida).</p>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className={`tb-root${effectiveDark ? " dark" : ""}`} data-theme={effectiveDark ? "dark" : "light"}>
      <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">{politeMsg}</div>
      {urgentAlert && (
        <div className="tb-alert-bar" role="alert">{urgentAlert}</div>
      )}

      <header className="tb-header">
        <button
          type="button"
          className="tb-header-title"
          aria-label="Abrir lista de bots"
          aria-expanded={drawerOpen}
          onClick={(e) => (drawerOpen ? closeDrawer() : openDrawer(e.currentTarget))}
        >
          <span className={`tb-dot ${headerStatus.dot}`} aria-hidden="true" />
          <span className="tb-status-text">{headerStatus.text}</span>
          <span aria-hidden="true">▾</span>
        </button>
        <div style={{ position: "relative" }}>
          <button
            ref={menuBtnRef}
            type="button"
            className="tb-icon-btn"
            aria-label="Más acciones"
            aria-haspopup="true"
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen((v) => !v)}
          >
            ···
          </button>
          {menuOpen && (
            <div
              className="tb-menu"
              aria-label="Acciones del panel"
              onKeyDown={(e) => {
                const items = Array.from(e.currentTarget.querySelectorAll<HTMLElement>("button:not(:disabled), a[href]"));
                const idx = items.indexOf(document.activeElement as HTMLElement);
                if (e.key === "Escape") {
                  e.preventDefault();
                  setMenuOpen(false);
                  menuBtnRef.current?.focus();
                } else if (e.key === "ArrowDown") {
                  e.preventDefault();
                  items[Math.min(items.length - 1, idx + 1)]?.focus();
                } else if (e.key === "ArrowUp") {
                  e.preventDefault();
                  items[Math.max(0, idx - 1)]?.focus();
                }
              }}
            >
              <button
                type="button"
                disabled={sw.tasks.length === 0}
                onClick={async () => { setMenuOpen(false); await client.request({ type: "stopAll" }); }}
              >
                Detener todas las tareas del navegador
              </button>
              <button
                type="button"
                onClick={() => { setMenuOpen(false); setView("settings"); }}
              >
                Ajustes
              </button>
              <a className="tb-btn tb-btn-sm" style={{ width: "100%", justifyContent: "flex-start" }} href={threebotOpenUrl} target="_blank" rel="noreferrer">
                Abrir en Threebot ↗
              </a>
            </div>
          )}
        </div>
      </header>

      {view === "settings" ? (
        <main className="tb-main">
          <div className="tb-settings-scroll">
            <button type="button" className="tb-btn tb-btn-sm" onClick={() => setView("chat")}>‹ Chat</button>
            <h2 style={{ fontSize: 15 }}>Ajustes</h2>

            <h3 style={{ fontSize: 13 }}>Bots habilitados en este navegador</h3>
            <p className="tb-hint">Habilitar permite que el bot cree su grupo propio cuando se lo pidas; no inicia ninguna tarea. Las pestañas personales solo se comparten con el chip del compositor.</p>
            {(bots ?? []).map((bot) => {
              const enabled = sw.enabledBots.includes(bot.slug);
              return (
                <div key={bot.slug} className="tb-row-between" style={{ padding: "6px 0" }}>
                  <span className="tb-row">
                    <BotAvatar name={bot.name} color={bot.color} avatarDefinition={bot.avatarDefinition} size={24} />
                    <span>{bot.name}</span>
                    {enabled && <span className="tb-badge">Navegador habilitado</span>}
                  </span>
                  <button
                    type="button"
                    className="tb-btn tb-btn-sm"
                    aria-pressed={enabled}
                    aria-label={`${enabled ? "Deshabilitar" : "Habilitar"} a ${bot.name} en este navegador`}
                    onClick={() => void toggleBotEnabled(bot)}
                  >
                    {enabled ? "Deshabilitar" : "Habilitar"}
                  </button>
                </div>
              );
            })}
            {bots === null && <p className="tb-hint">{botsError ?? "Cargando bots…"}</p>}

            <label className="tb-field">
              <span>Dominios bloqueados (uno por línea)</span>
              <textarea rows={3} value={blockedText} onChange={(e) => setBlockedText(e.target.value)} placeholder="banco.example.com" />
            </label>
            <p className="tb-hint">Vacío por defecto: tú decides qué dominios se bloquean. Los esquemas del sistema (chrome:, file:, …) están siempre bloqueados.</p>
            <label className="tb-field">
              <span>Dominios sensibles (uno por línea)</span>
              <textarea rows={3} value={sensitiveText} onChange={(e) => setSensitiveText(e.target.value)} placeholder="mi-banco.example.com" />
            </label>
            <p className="tb-hint">Vacío por defecto. En un dominio sensible, toda acción pide confirmación y no hay capturas.</p>

            <div className="tb-field">
              <span>Alcance de este dispositivo (solo lectura)</span>
              <span className="tb-row">
                <span className="tb-badge">browser {sw.scopes.includes("browser") ? "✓" : "—"}</span>
                <span className="tb-badge">chat {sw.scopes.includes("chat") ? "✓" : "—"}</span>
              </span>
              <span className="tb-hint">Se concede al vincular o con <code>cli devices grant</code> en el HP.</span>
            </div>

            <label className="tb-field">
              <span>Tema</span>
              <select value={themeSel} onChange={(e) => setThemeSel(e.target.value)}>
                <option value="auto">Automático (sistema)</option>
                <option value="dark">Oscuro</option>
                <option value="light">Claro</option>
              </select>
            </label>

            <div className="tb-row">
              <button type="button" className="tb-btn tb-btn-primary" onClick={() => void saveSettings()}>Guardar ajustes</button>
            </div>

            <h3 style={{ fontSize: 13, marginTop: 18 }}>Vinculación</h3>
            {forgetArmed ? (
              <div className="tb-row">
                <span className="tb-hint">Se detendrán las tareas y este dispositivo dejará de estar vinculado.</span>
                <button
                  type="button" className="tb-btn tb-btn-danger tb-btn-sm"
                  onClick={async () => { await client.request({ type: "forgetPairing" }); setForgetArmed(false); }}
                >
                  Sí, olvidar vinculación
                </button>
                <button type="button" className="tb-btn tb-btn-sm" onClick={() => setForgetArmed(false)}>Cancelar</button>
              </div>
            ) : (
              <button type="button" className="tb-btn tb-btn-sm" onClick={() => setForgetArmed(true)}>Olvidar vinculación</button>
            )}
          </div>
        </main>
      ) : (
        <main className="tb-main">
          {drawerOpen && (
            <section className="tb-drawer" aria-label="Bots">
              <div className="tb-row-between">
                <strong>Bots</strong>
                <button type="button" className="tb-icon-btn" aria-label="Cerrar lista de bots" onClick={closeDrawer}>×</button>
              </div>
              {bots === null && <p className="tb-hint">{botsError ?? "Cargando bots…"}</p>}
              {(bots ?? []).map((bot, idx) => (
                <button
                  key={bot.slug}
                  id={idx === 0 ? "tb-bot-list-first" : undefined}
                  type="button"
                  className="tb-bot-row"
                  aria-current={bot.slug === selectedSlug ? "true" : undefined}
                  onClick={(e) => selectBot(bot.slug, e.currentTarget)}
                >
                  <BotAvatar name={bot.name} color={bot.color} avatarDefinition={bot.avatarDefinition} size={28} />
                  <span style={{ minWidth: 0, flex: 1 }}>
                    <span style={{ display: "block", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{bot.name}</span>
                    <span className="tb-hint">Principal</span>
                  </span>
                  {sw.enabledBots.includes(bot.slug) && <span className="tb-badge">Navegador ✓</span>}
                </button>
              ))}
              {bots !== null && bots.length === 0 && <p className="tb-hint">Sin bots configurados.</p>}
            </section>
          )}

          {chat.resyncing && <div className="tb-notice-bar">Reconectando chat…</div>}
          {chat.ended && !chat.resyncing && sw.wsState === "connected" && (
            <div className="tb-notice-bar">Chat desconectado. Si escribes ahora y falla, el borrador se conserva.</div>
          )}
          {sw.wsState !== "connected" && sw.wsState !== "connecting" && (
            <div className="tb-notice-bar">Sin conexión con el bridge{sw.wsError ? ` · ${sw.wsError}` : ""}. No se puede enviar hasta reconectar.</div>
          )}

          <div className="tb-chat-scroll" aria-label={`Conversación con ${selectedBot?.name ?? "bot"}`}>
            {!chat.loaded && <p className="tb-hint">Cargando conversación…</p>}
            {chat.loaded && entries.length === 0 && (
              <p className="tb-hint">Todavía no hay mensajes en el chat principal de {selectedBot?.name ?? "este bot"}.</p>
            )}
            {entries.map((entry) => (
              <EntryRow key={entry.id} entry={entry} threebotUrl={sw.threebotUrl} secretThreadId={threadId ?? undefined} knownTaskIds={knownTaskIds} />
            ))}
          </div>

          <div className="tb-bottom">
            {pendingConfirm && (
              <section className="tb-confirm-card" aria-label="Confirmación de acción">
                <p style={{ margin: "0 0 6px" }}>
                  <strong>{pendingConfirm.botSlug}</strong> quiere {pendingConfirm.actionLabel} en <strong>{pendingConfirm.host}</strong>.
                </p>
                <p className="tb-hint" style={{ marginTop: 0 }}>
                  {sw.pendingConfirmations.length > 1 ? `Hay ${sw.pendingConfirmations.length} solicitudes; esta es la primera. ` : ""}
                  Si no respondes en <span className="tb-countdown" aria-hidden="true">{formatCountdown(pendingConfirm.expiresAt, nowTick)}</span> (2 min), la acción no se realizará.
                </p>
                <div className="tb-row">
                  <button
                    type="button" className="tb-btn tb-btn-sm"
                    onClick={() => void client.request({ type: "confirmResult", id: pendingConfirm.id, approved: false })}
                  >
                    Denegar
                  </button>
                  <button
                    type="button" className="tb-btn tb-btn-primary tb-btn-sm"
                    onClick={() => void client.request({ type: "confirmResult", id: pendingConfirm.id, approved: true })}
                  >
                    Permitir esta acción
                  </button>
                </div>
              </section>
            )}

            {sw.tasks.length > 0 && (
              <section className="tb-task-strip" aria-label="Tareas del navegador">
                <button
                  type="button" className="tb-task-toggle"
                  aria-expanded={tasksOpen}
                  onClick={() => setTasksOpen((v) => !v)}
                >
                  <span aria-hidden="true">{tasksOpen ? "▾" : "▸"}</span>
                  <span>Navegador · {sw.tasks.length} tarea{sw.tasks.length === 1 ? "" : "s"}</span>
                </button>
                {tasksOpen && sw.tasks.map((task: SwTask) => (
                  <div key={task.taskId} className="tb-task-row">
                    <span>
                      {task.kind === "shared" ? `Pestaña compartida · ${task.botSlug}` : `Grupo de ${task.botSlug}`}
                      {" · "}
                      {task.tabs[0]?.host || (task.lockedOrigin ? hostOfUrl(task.lockedOrigin) : "")}
                      {" · "}
                      {TASK_STATE_LABELS[task.state] ?? task.state}
                    </span>
                    {task.state === "human_control" ? (
                      <button type="button" className="tb-btn tb-btn-sm" onClick={() => void client.request({ type: "handBack", taskId: task.taskId })}>
                        Devolver control a {task.botSlug}
                      </button>
                    ) : (
                      <button type="button" className="tb-btn tb-btn-sm" onClick={() => void client.request({ type: "takeOver", taskId: task.taskId })}>
                        Tomar control
                      </button>
                    )}
                    <button type="button" className="tb-btn tb-btn-sm tb-btn-danger" onClick={() => void client.request({ type: "stopTask", taskId: task.taskId })}>
                      Detener tarea
                    </button>
                  </div>
                ))}
              </section>
            )}

            {chipNotice && <div className="tb-notice-bar" role="status">{chipNotice}</div>}

            {!chip && activeTab && !activeTab.blocked && selectedBot && (
              <button
                type="button" className="tb-share-bar"
                onClick={() => setChip({
                  tabId: activeTab.tabId,
                  origin: activeTab.origin,
                  host: activeTab.host,
                  faviconUrl: activeTab.faviconUrl,
                  scopeKey,
                })}
              >
                {activeTab.faviconUrl
                  ? <img src={activeTab.faviconUrl} alt="" width={16} height={16} />
                  : <span className="tb-dot tb-dot-on" aria-hidden="true" />}
                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {activeTab.host} · Permitir que {selectedBot.name} controle esta pestaña
                </span>
              </button>
            )}
            {!chip && activeTab?.blocked && (
              <div className="tb-notice-bar">Esta pestaña no se puede compartir (URL bloqueada).</div>
            )}
            {chip && (
              <div>
                <span className="tb-share-chip-pending">
                  Pestaña · {chip.host}
                  <button
                    type="button" className="tb-icon-btn" style={{ minWidth: 22, minHeight: 22 }}
                    aria-label={`Quitar pestaña compartida ${chip.host}`}
                    onClick={() => setChip(null)}
                  >
                    ×
                  </button>
                </span>
              </div>
            )}

            <div className="tb-composer">
              <label className="sr-only" htmlFor="tb-draft">Escribe un mensaje a {selectedBot?.name ?? "el bot"}</label>
              <textarea
                id="tb-draft"
                rows={1}
                value={draft}
                onChange={(e) => {
                  const next = e.target.value;
                  setDraft(next);
                  if (uncertainSend && next !== uncertainTextRef.current) {
                    // Edited after an uncertain send: a genuinely new message.
                    draftMessageIdRef.current = null;
                    setUncertainSend(false);
                  }
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    void sendWithShare();
                  }
                }}
                placeholder={selectedBot ? `Mensaje para ${selectedBot.name}…` : "Mensaje…"}
              />
              {activeRunId ? (
                <button type="button" className="tb-btn" onClick={() => void interruptRun()}>
                  Detener respuesta
                </button>
              ) : (
                <button
                  type="button" className="tb-btn tb-btn-primary"
                  disabled={sending || !draft.trim() || !threadId}
                  onClick={() => void sendWithShare()}
                >
                  {sending ? "Enviando…" : "Enviar"}
                </button>
              )}
            </div>
            {sendError && (
              <div className="tb-notice-bar" role="status">
                {uncertainSend ? sendError : `No se pudo enviar: ${sendError} El borrador se conserva.`}
                {uncertainSend && (
                  <button type="button" className="tb-btn tb-btn-sm" style={{ marginLeft: 8 }} disabled={sending} onClick={() => void sendWithShare()}>
                    Reintentar envío
                  </button>
                )}
              </div>
            )}
          </div>
        </main>
      )}

      {enableDialogSlug && (() => {
        const bot = bots?.find((b) => b.slug === enableDialogSlug);
        const name = bot?.name || enableDialogSlug;
        return (
          <ModalDialog titleId="tb-enable-title" onClose={() => setEnableDialogSlug(null)}>
            <h2 id="tb-enable-title">Permitir que {name} use este navegador</h2>
            <p>
              {name} podrá crear un grupo propio y actuar en él cuando se lo pidas. Solo accederá a tus
              pestañas personales si las compartes. Habilitar no inicia una tarea. Algunas acciones
              pedirán tu confirmación. Puedes deshabilitarla cuando quieras.
            </p>
            <p className="tb-hint">
              La habilitación persiste en este dispositivo. Otras conversaciones o rutinas del bot pueden
              iniciar su propio grupo cuando tengan acceso a la herramienta. Durante el control puede
              aparecer la barra de depuración de Brave.
            </p>
            <div className="tb-row">
              <button
                type="button" className="tb-btn"
                onClick={() => setEnableDialogSlug(null)}
              >
                Cancelar
              </button>
              <button type="button" className="tb-btn tb-btn-primary" onClick={() => void confirmEnable()}>
                Habilitar a {name}
              </button>
            </div>
          </ModalDialog>
        );
      })()}

      {originDialog && (
        <ModalDialog
          titleId="tb-origin-title"
          onClose={() => { setOriginDialog(null); setChip(null); }}
        >
          <h2 id="tb-origin-title">La pestaña cambió de sitio</h2>
          <p>
            La pestaña pasó a <strong>{hostOfUrl(originDialog.currentOrigin)}</strong>. ¿Compartir esa pestaña?
          </p>
          <div className="tb-row">
            <button
              type="button" className="tb-btn"
              onClick={() => { setOriginDialog(null); setChip(null); }}
            >
              Quitar pestaña
            </button>
            <button
              type="button" className="tb-btn tb-btn-primary"
              onClick={() => {
                const currentOrigin = originDialog.currentOrigin;
                setOriginDialog(null);
                if (chip) {
                  const updated = { ...chip, origin: currentOrigin, host: hostOfUrl(currentOrigin) };
                  setChip(updated);
                  void sendWithShare({ tabId: updated.tabId, origin: currentOrigin });
                }
              }}
            >
              Compartir {hostOfUrl(originDialog.currentOrigin)}
            </button>
          </div>
        </ModalDialog>
      )}
    </div>
  );
}
