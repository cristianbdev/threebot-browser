import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { INITIAL_STATE, SwClient, type SwState } from "./swClient";
import {
  EMBED_PROTOCOL_VERSION,
  originOf,
  parseThreebotMessage,
  postToThreebot,
  type ThreebotContext,
} from "./embedBridge";

// Embed v3 panel shell (ADR-0003): a ~32px header, a collapsible task strip, and the
// real Threebot UI in an iframe. The iframe only ever *asks* (share); enablement,
// the active tab, confirmations and Stop live here and in the SW, outside the iframe.

interface EmbedStatus {
  dnrReady: boolean;
  threebotPaired: boolean;
  panelTabId: number | null;
  compatAllTabs: boolean;
}

function randomVerificationCode(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => alphabet[b % alphabet.length]).join("");
}

function parseDomainLines(text: string): string[] {
  return text.split(/[\n,]+/).map((s) => s.trim().toLowerCase()).filter(Boolean).slice(0, 200);
}

function mcpDiagnosis(context: ThreebotContext | null, mcpSeenAt: Record<string, number>): { text: string; ok: boolean } {
  const slug = context?.bot?.slug ?? "";
  const name = context?.bot?.name ?? "este Bot";
  const seenAt = slug ? mcpSeenAt[slug] : undefined;
  switch (context?.mcp ?? "unknown") {
    case "registered":
      return seenAt
        ? { text: `mybrowser registrado para ${name} y visto por el bridge (última sesión ${new Date(seenAt).toLocaleTimeString()}).`, ok: true }
        : { text: `mybrowser registrado para ${name}, pero el bridge aún no lo ha visto: inicia una sesión nueva (Start fresh) si ${name} no ve las herramientas.`, ok: false };
    case "disabled":
      return { text: `mybrowser está registrado para ${name} pero desactivado. Actívalo en Ajustes → Apps de ${name}.`, ok: false };
    case "missing":
      return { text: `mybrowser no está registrado para ${name}. Regístralo manualmente (ver README) y nunca lo registramos por ti.`, ok: false };
    default:
      return { text: `No se pudo comprobar el registro de mybrowser para ${name} (T3 sin tools.list).`, ok: false };
  }
}

export function App() {
  const clientRef = useRef<SwClient | null>(null);
  if (!clientRef.current) clientRef.current = new SwClient();
  const client = clientRef.current;
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const contextRef = useRef<ThreebotContext | null>(null);

  const [sw, setSw] = useState<SwState>(INITIAL_STATE);
  const [frameKey, setFrameKey] = useState(0);
  const [context, setContext] = useState<ThreebotContext | null>(null);
  const [embedStatus, setEmbedStatus] = useState<EmbedStatus | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [tasksOpen, setTasksOpen] = useState(true);
  const [pairUrl, setPairUrl] = useState(INITIAL_STATE.bridgeWssUrl);
  const [pairCode, setPairCode] = useState("");
  const [pairError, setPairError] = useState<string | null>(null);
  const [botInput, setBotInput] = useState("");
  // ARGUS-06: the 4-char verification code shown here so the user can cross-check it
  // against the Threebot approval tab before clicking Allow there.
  const [approvingCode, setApprovingCode] = useState<string | null>(null);
  const [blockedText, setBlockedText] = useState("");
  const [sensitiveText, setSensitiveText] = useState("");
  const [compatText, setCompatText] = useState(false);

  const threebotOrigin = useMemo(() => originOf(sw.threebotUrl), [sw.threebotUrl]);
  const iframeSrc = useMemo(() => {
    if (!threebotOrigin) return "";
    return `${threebotOrigin}/?embed=sidepanel`;
  }, [threebotOrigin]);
  // Never point the iframe at Threebot until the SW has confirmed the DNR rule for
  // an approved device. Before approval the assistant owns the panel; loading the
  // iframe earlier would only produce a login/error document (and, with the strict
  // per-origin frame-ancestors policy, a blocked navigation).
  const iframeAllowed = Boolean(sw.threebotPaired && embedStatus?.dnrReady);

  useEffect(() => { contextRef.current = context; }, [context]);

  // Clear the verification code as soon as approval lands (or pairing is forgotten).
  useEffect(() => {
    if (sw.threebotPaired) setApprovingCode(null);
  }, [sw.threebotPaired]);

  // When approval lands (credential + DNR ready), load/reload the iframe exactly once
  // per pairing. (The previous prev-paired check raced embedStatus arrival and could
  // skip the reload, leaving the pre-approval error document in place forever.)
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
    // Settings fields mirror SW state until the user edits; re-runs only on state changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sw.blockedDomains.join(","), sw.sensitiveDomains.join(","), sw.compatAllTabs]);

  // Surface registration (D5) + DNR status, once per SW state change that matters.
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
      } catch { /* SW will retry on the next state */ }
      try {
        const status = await client.request<EmbedStatus & { ok: boolean }>({ type: "getEmbedStatus" });
        if (live && status?.ok) setEmbedStatus(status);
      } catch { /* keep previous */ }
    })();
    return () => { live = false; };
  }, [client, sw.threebotPaired, sw.compatAllTabs, sw.panelTabId]);

  const swRef = useRef(sw);
  useEffect(() => { swRef.current = sw; }, [sw]);

  const postActiveTab = useCallback(async () => {
    const iframe = iframeRef.current;
    if (!iframe?.contentWindow || !threebotOrigin) return;
    const ctx = contextRef.current;
    const active = await client.request<any>({ type: "getActiveTab" }).catch(() => null);
    const botSlug = ctx?.bot?.slug ?? "";
    const botEnabled = Boolean(botSlug && swRef.current.enabledBots.includes(botSlug));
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

  // Inbound iframe messages: exact source + exact origin, closed schema (embedBridge).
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
        setContext({ bot: msg.bot, threadId: msg.threadId, mcp: msg.mcp });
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

  // Keep the iframe informed: active tab polls, bot/bridge changes, task list mirrors.
  useEffect(() => {
    if (!sw.threebotPaired && !embedStatus) return;
    void postActiveTab();
  }, [context, sw.enabledBots.join(","), sw.wsState, embedStatus, postActiveTab]);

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

  const approveInThreebot = useCallback(async () => {
    if (!threebotOrigin) return;
    const nonce = crypto.randomUUID();
    const code = randomVerificationCode();
    setApprovingCode(code);
    await client.request({ type: "beginThreebotPairing", nonce }).catch(() => {});
    const extId = chrome.runtime.id;
    const url = `${threebotOrigin}/?pair-browser=1#ext=${extId}&n=${encodeURIComponent(nonce)}&c=${code}`;
    await chrome.tabs.create({ url }).catch(() => {});
  }, [client, threebotOrigin]);

  const doPairBridge = async () => {
    setPairError(null);
    try {
      const res = await client.request<any>({
        type: "pair", bridgeWssUrl: pairUrl.trim(), code: pairCode.trim(),
        deviceName: sw.deviceName || "Brave-Lenovo",
      });
      if (!res?.ok) setPairError(res?.error || "No se pudo vincular.");
      else setPairCode("");
    } catch {
      setPairError("No se pudo vincular.");
    }
  };

  const toggleBot = async (slug: string) => {
    const enabled = sw.enabledBots.includes(slug);
    await client.request({ type: enabled ? "disableBot" : "enableBot", botSlug: slug }).catch(() => {});
  };

  const saveDomainSettings = async () => {
    await client.request({
      type: "updateSettings",
      blockedDomains: parseDomainLines(blockedText),
      sensitiveDomains: parseDomainLines(sensitiveText),
      compatAllTabs: compatText,
    }).catch(() => {});
  };

  const diagMcp = mcpDiagnosis(context, sw.mcpSeenAt);
  const bridgeText = sw.wsState === "connected" ? "Bridge conectado"
    : sw.wsState === "revoked" ? "Bridge: dispositivo revocado"
    : !sw.paired ? "Bridge sin emparejar"
    : `Bridge ${sw.wsState}`;
  const needsAssistant = !sw.threebotPaired || !sw.paired;

  return (
    <div className="tb-root">
      <header className="tb-header">
        <span className={`tb-dot ${sw.wsState === "connected" ? "tb-dot-on" : ""}`} aria-hidden="true" />
        <span className="tb-status-text" title={sw.wsError || bridgeText}>
          {context?.bot?.name ?? "Threebot"} · {bridgeText}
        </span>
        <button type="button" className="tb-menu-btn" aria-label="Diagnóstico y ajustes" aria-expanded={menuOpen} onClick={() => setMenuOpen((v) => !v)}>
          ···
        </button>
      </header>

      {sw.tasks.length > 0 && (
        <section className="tb-tasks" aria-label="Tareas del navegador">
          <button type="button" className="tb-tasks-head" onClick={() => setTasksOpen((v) => !v)}>
            Tareas ({sw.tasks.length}) {tasksOpen ? "▾" : "▸"}
          </button>
          <button type="button" className="tb-btn tb-btn-danger" onClick={() => void client.request({ type: "stopAll" }).catch(() => {})}>
            Stop all
          </button>
          {tasksOpen && sw.tasks.map((task) => (
            <div key={task.taskId} className="tb-task-row">
              <span className="tb-task-label" title={task.taskId}>
                {task.botSlug} · {task.tabs[0]?.host || task.lockedOrigin || "—"} · {task.state}
              </span>
              {task.state !== "human_control"
                ? <button type="button" className="tb-btn" onClick={() => void client.request({ type: "takeOver", taskId: task.taskId }).catch(() => {})}>Tomar control</button>
                : <button type="button" className="tb-btn" onClick={() => void client.request({ type: "handBack", taskId: task.taskId }).catch(() => {})}>Devolver</button>}
              <button type="button" className="tb-btn" onClick={() => void client.request({ type: "stopTask", taskId: task.taskId }).catch(() => {})}>Stop</button>
            </div>
          ))}
        </section>
      )}

      {needsAssistant && (
        <section className="tb-assistant" aria-label="Asistente de emparejamiento">
          {!sw.threebotPaired && (
            <div className="tb-card">
              <p><strong>Paso 1 · Threebot</strong></p>
              <p className="tb-hint">Aprueba este navegador en Threebot (una sola vez). La pestaña de aprobación muestra un código de 4 caracteres para comprobar que es este panel.</p>
              {approvingCode && (
                <p className="tb-code" role="status">
                  Código de verificación: <strong>{approvingCode}</strong> — confirma que coincide con la pestaña de Threebot antes de pulsar Permitir allí.
                </p>
              )}
              <button type="button" className="tb-btn tb-btn-primary" onClick={() => void approveInThreebot()}>
                Aprobar en Threebot
              </button>
            </div>
          )}
          {!sw.paired && (
            <div className="tb-card">
              <p><strong>Paso 2 · Bridge</strong></p>
              <p className="tb-hint">Genera un código en el HP con <code>node bridge/cli.mts pair --ttl 24h</code> y pégalo aquí. El TTL es solo la ventana para canjear el código una vez; después el dispositivo sigue vinculado hasta revocarlo.</p>
              <label className="tb-field">Bridge WSS
                <input value={pairUrl} onChange={(e) => setPairUrl(e.target.value)} />
              </label>
              <label className="tb-field">Código
                <input value={pairCode} onChange={(e) => setPairCode(e.target.value)} autoComplete="off" />
              </label>
              {pairError && <p className="tb-error" role="alert">{pairError}</p>}
              <button type="button" className="tb-btn tb-btn-primary" disabled={!pairCode.trim()} onClick={() => void doPairBridge()}>
                Vincular bridge
              </button>
            </div>
          )}
        </section>
      )}

      <main className="tb-frame-wrap">
        {iframeAllowed && iframeSrc ? (
          <iframe
            key={frameKey}
            ref={iframeRef}
            className="tb-frame"
            src={iframeSrc}
            title="Threebot"
            onLoad={onIframeLoad}
          />
        ) : (
          <p className="tb-hint tb-frame-wait">Preparando el panel…</p>
        )}
      </main>

      {menuOpen && (
        <div className="tb-menu" role="dialog" aria-label="Diagnóstico y ajustes">
          <div className="tb-menu-head">
            <strong>Diagnóstico</strong>
            <button type="button" className="tb-btn" onClick={() => setMenuOpen(false)}>Cerrar</button>
          </div>
          <ol className="tb-diag">
            <li>
              <span>{sw.threebotPaired ? "✓" : "○"} 0 · Threebot aprobó este navegador</span>
              {!sw.threebotPaired && <button type="button" className="tb-btn" onClick={() => void approveInThreebot()}>Aprobar en Threebot</button>}
              {sw.threebotPaired && <button type="button" className="tb-btn" onClick={() => { setApprovingCode(null); void client.request({ type: "forgetThreebotDevice" }).catch(() => {}); }}>Olvidar</button>}
              {approvingCode && <span className="tb-hint">Código de verificación: <strong>{approvingCode}</strong></span>}
              {sw.threebotPaired && <span className="tb-hint">«Olvidar» solo borra la copia local de este navegador. Para revocarla también en el servidor de Threebot: Ajustes → Acceso remoto → Navegadores emparejados.</span>}
            </li>
            <li>
              <span>{sw.wsState === "connected" ? "✓" : "○"} 1 · Extensión conectada al bridge — {bridgeText}{sw.wsError ? ` (${sw.wsError})` : ""}</span>
              {!sw.paired && <button type="button" className="tb-btn" onClick={() => setMenuOpen(false)}>Emparejar en el asistente</button>}
              {sw.paired && <button type="button" className="tb-btn" onClick={() => void client.request({ type: "forgetPairing" }).catch(() => {})}>Olvidar vinculación</button>}
            </li>
            <li>
              <span>{context?.bot && sw.enabledBots.includes(context.bot.slug) ? "✓" : "○"} 2 · Bot habilitado en este navegador{context?.bot ? ` — ${context.bot.name}` : ""}</span>
              {context?.bot && (
                <button type="button" className="tb-btn" onClick={() => void toggleBot(context.bot!.slug)}>
                  {sw.enabledBots.includes(context.bot.slug) ? "Deshabilitar" : "Habilitar"}
                </button>
              )}
            </li>
            <li>
              <span>{diagMcp.ok ? "✓" : "○"} 3 · MCP mybrowser — {diagMcp.text}</span>
            </li>
          </ol>

          <h3>Bots habilitados</h3>
          {sw.enabledBots.length === 0 && <p className="tb-hint">Ninguno. Escribe el slug exacto del Bot (el mismo de su carpeta).</p>}
          <ul className="tb-bot-list">
            {sw.enabledBots.map((slug) => (
              <li key={slug}>
                <span>{slug}</span>
                <button type="button" className="tb-btn" onClick={() => void toggleBot(slug)}>Deshabilitar</button>
              </li>
            ))}
          </ul>
          <div className="tb-row">
            <input value={botInput} onChange={(e) => setBotInput(e.target.value)} placeholder="slug-del-bot" aria-label="Slug del Bot" />
            <button
              type="button" className="tb-btn"
              disabled={!/^[a-z0-9._-]+$/i.test(botInput.trim())}
              onClick={() => { void toggleBot(botInput.trim()); setBotInput(""); }}
            >
              Habilitar
            </button>
          </div>

          <h3>Dominios (vacíos por defecto)</h3>
          <p className="tb-hint">Vacío = sin bloqueos ni confirmaciones extra por dominio. Se mantiene la denylist dura de esquemas del sistema.</p>
          <label className="tb-field">Bloqueados (uno por línea)
            <textarea value={blockedText} onChange={(e) => setBlockedText(e.target.value)} rows={2} />
          </label>
          <label className="tb-field">Sensibles — piden confirmación (uno por línea)
            <textarea value={sensitiveText} onChange={(e) => setSensitiveText(e.target.value)} rows={2} />
          </label>
          <label className="tb-check">
            <input type="checkbox" checked={compatText} onChange={(e) => setCompatText(e.target.checked)} />
            Modo compatibilidad: autenticar todas las pestañas de Threebot de este perfil
          </label>
          {compatText && (
            <p className="tb-warn" role="alert">
              Riesgo: sin acotar por pestaña, cualquier pestaña de Threebot de este perfil quedará autenticada con la credencial del dispositivo. Solo actívalo si tu navegador no puede acotar por panel.
            </p>
          )}
          <button type="button" className="tb-btn tb-btn-primary" onClick={() => void saveDomainSettings()}>
            Guardar ajustes
          </button>
        </div>
      )}

      {sw.pendingConfirmations.map((conf) => (
        <div key={conf.id} className="tb-confirm" role="alertdialog" aria-label="Confirmación requerida">
          <p>
            <strong>{conf.botSlug}</strong> quiere: {conf.actionLabel}
            {conf.host ? ` en ${conf.host}` : ""}
          </p>
          <div className="tb-row">
            <button type="button" className="tb-btn tb-btn-primary" onClick={() => void client.request({ type: "confirmResult", id: conf.id, approved: true }).catch(() => {})}>
              Permitir una vez
            </button>
            <button type="button" className="tb-btn" onClick={() => void client.request({ type: "confirmResult", id: conf.id, approved: false }).catch(() => {})}>
              Denegar
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}
