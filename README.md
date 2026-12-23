# Threebot Browser (v0.9.1)

Give your Threebot bots supervised hands in your own Chromium browser.

Threebot Browser is an extension for Chrome, Brave and Edge plus a small local bridge. A bot can open pages, read them, click, type and fill forms in a tab group of its own — or, with the optional embedded chat, in a tab you explicitly share. You watch every step, approve anything risky, take control at any time, and stop everything with one click.

## What you can do

- **Let a bot use a real browser.** Open sites in a separate tab group per task, read the accessibility tree, click, type, scroll, fill forms, navigate and answer dialogs.
- **Keep your own tabs yours.** Bots only act in tabs that belong to their task. A shared tab stays locked to the site you shared, and ending the task never closes it.
- **See what the bot is doing.** A quiet in-page overlay shows when a bot is acting and becomes a floating **✓ Listo** (Done) pill when you take over.
- **Debug with browser tools.** Read console logs, network requests, DOM and computed styles; take screenshots; record a video-only WebM clip; run JavaScript only with your explicit approval.
- **Upload work files safely.** Send files from a bot's library or recordings folder into a page, with a confirmation showing each file's name, size and hash.
- **Stay in control.** Consequential actions, code evaluation and uploads ask for confirmation. Saved grants can be revoked from the panel at any time.

## Choose your setup

| Where does Threebot run? | What that means | Start here |
|---|---|---|
| **Same computer (Local setup)** | Threebot and your browser are on the same machine. | **[Local setup →](docs/setup-local.md)** |
| **Another server (Remote setup)** | Threebot runs on a home server, VPS or another PC, and you open it from your browser (Tailscale or HTTPS). | **[Remote setup →](docs/setup-remote.md)** |

Both guides walk you through building the extension, loading it, starting the bridge and connecting it with a one-time code. Enabling each bot afterwards is point-and-click — see the next section.

### What you need

- **Node.js 22.18 or newer** (`node --version`) on the machine that runs the bridge.
- **Chrome, Brave or Edge 120 or newer.** Opera, Vivaldi and Arc are best-effort; see the [browser matrix](#browser-compatibility).
- **Optional: ffmpeg** — only needed for `mybrowser_record` video clips. Without it, `mybrowser_record` reports that recording is unavailable.
- **The extension must be built once** (both setup guides walk through this). From the project folder:

  ```bash
  npm --prefix bridge install
  npm --prefix extension install
  npm --prefix extension run build
  ```

  Load the unpacked extension from `extension/dist`.

## Enabling a Bot (no terminal needed per bot)

The bridge serves MCP on loopback (`http://127.0.0.1:3792/mcp` by default), and each bot gets its own cryptographically bound token. All bots are allowed by default in the extension; you can block individual bots under **Ajustes del navegador** (the sliders icon) → **Bots bloqueados** (*Blocked bots*).

1. **Open the bot in Threebot.** With the optional embedded chat (Embed v3), use the chat inside the Side Panel. With upstream Threebot, keep Threebot open in a normal browser tab.
2. **Open the MCP guide in the panel.**
   - With embedded chat: when the open bot does not have the browser tool yet, the status bar shows **Activar en `<Bot>`** (*Enable for `<Bot>`*). Press it. If the bar shows **Habilitar `<Bot>`** instead, the bot is blocked in this browser — press it to allow the bot, then reach the guide again.
   - Without embedded chat (upstream Threebot): open **Ajustes del navegador** (the sliders icon) → **Datos MCP del Bot**, enter the bot's slug (for example `your-bot`) and press **Ver datos MCP**. The **Navegador conectado** screen also has a **Ver datos MCP de un Bot** button.
3. **Copy the values from the guide card.** The card (**Activar navegador en `<Bot>`** once the bot is known, or **Activar navegador en un Bot** before you enter a slug) has a copy button for each field (with **Copiado ✓** feedback):

   | Field in Threebot | Value shown by the panel |
   |---|---|
   | **Name (Nombre)** | `mybrowser` |
   | **Server type (Tipo)** | `URL` |
   | **URL** | The bridge's MCP address — usually `http://127.0.0.1:3792/mcp` |
   | **Headers → Add header → Header name** | `Authorization` |
   | **Value (Valor)** | `Bearer tbb1.<bot>.<…>`, masked as `Bearer ••••••••` until you press **Mostrar** (*Show*). **Copiar valor secreto** (*Copy secret value*) copies the full value. |

4. **Add it in Threebot.** Open the bot's MCP settings (**Ajustes del bot → MCP Servers**; in some builds under **Settings → Apps → your bot**). Choose **Agregar servidor** / **Add server**, select **URL**, paste each value into its field, make sure the server is enabled, and save with **Verify & save**. The header value is private — paste it only into this header field of that bot.
5. **Check the result.** Back in the panel, press **Ya lo agregué, comprobar** (*I added it — check again*). The panel reports:
   - `<Bot>` está configurado — or, if the bot has not used the tool in this session yet, *Configurado. Si `<Bot>` no ve las herramientas, inicia un chat nuevo.* Start a new chat.
   - *Aún no encontramos la configuración. Comprueba los campos y que guardaste los cambios.* — the server is not saved or not enabled for this bot in Threebot.
   - *El navegador está desactivado para `<Bot>`* — the tool is disabled in Threebot; press **Ver cómo activarlo**.
   - *No pudimos comprobarlo ahora. Inténtalo de nuevo.* — the panel could not read the bot's state. Without embedded chat this is expected, because upstream Threebot does not report MCP state to the extension; test from a new chat instead.
6. **Test it.** Start a fresh chat and ask the bot to use its browser tools, for example: *"Open https://example.com in your own tab group and tell me the page title."* Chrome may show its built-in *"Threebot Browser started debugging this browser"* notice while the bot works; that is expected. Clicking **Cancel** on that notice ends the task.

Good to know:

- The MCP URL is loopback on the machine that runs the bridge. A bot running on a different machine cannot reach it.
- The secret value never goes to Threebot's page or the extension's persistent storage. The panel keeps it in memory only, re-masks it after 30 seconds or when hidden, and clears only the secret after 10 minutes (with a **Renovar valor secreto** button) or immediately once Threebot confirms `mybrowser` is registered.
- **Advanced CLI option:** `npm run bot-token -- <slug>` prints the MCP URL (`http://127.0.0.1:3792/mcp` by default, or the port from `THREEBOT_BROWSER_MCP_PORT`), canonical lowercase bot slug and `Authorization` header for any bot allowed in the extension. `node bridge/cli.mts mcp-secret --rotate` invalidates every derived `tbb1.*` token; enter fresh tokens for your bots afterwards.

## Compatibility with upstream Threebot (`swk-tools/threebot`)

Threebot Browser is a companion extension and bridge; it does not modify Threebot. What you get depends on whether your Threebot server includes the optional server-side integration we call **Embed v3**.

**Works with upstream Threebot today (no server changes):**

- One-time pairing with the bridge (`tbsetup1.…`, or the local short code when the panel detects the bridge on the same computer).
- All 12 `mybrowser_*` MCP tools: a bot's own tab group per task, accessibility snapshots, actions, screenshots, recording, console/network/DOM DevTools tools, explicit-approval JavaScript evaluation, uploads and clean close.
- The in-page activity overlay (notch, accent glow, virtual cursor, and the floating **✓ Listo** pill when you take over).
- Confirmations, saved grants, human takeover, sensitive-field redaction, blocked/sensitive domains, live task status and the diagnostics/settings panel.
- The MCP guide card in the panel (entered with the manual bot slug), so you can configure `mybrowser` in Threebot's MCP settings without a terminal.
- CLI management for devices, pairing codes, tokens and diagnostics.

**Optional Embed v3 server integration (not part of upstream Threebot):**

- The real Threebot chat inside the Side Panel, synced with Threebot's theme and authenticated with a device credential injected only by the extension — no duplicate chat frontend.
- Browser approval flow with a 4-character verification code. On custom HTTPS domains outside `*.ts.net`, the approval tab shows a one-time `tbpair1.…` token to paste back into the panel.
- Shared conversation context: the active bot's name, color and avatar follow your chat; the **Activar en `<Bot>`** shortcut appears when that bot has no `mybrowser` server yet; and **Ya lo agregué, comprobar** can read the bot's MCP state from the embedded chat.
- **Share active tab:** a bar in the chat composer lets you share the current tab with the bot; shared tabs appear as chips in chat and stay locked to their origin.

**Without Embed v3:** the panel still controls the browser and runs every tool below; you just use Threebot in a normal browser tab, and bots work in their own tab groups rather than in a tab you share. To tell which Threebot you have: during setup, an Embed v3 server opens a browser approval page (`/?pair-browser=1…`); upstream Threebot goes straight to **Navegador conectado**.

## How it fits together

```text
Threebot (browser tab, or optional embedded chat in the Side Panel)
  │  MCP: HTTP JSON-RPC on loopback (bots call mybrowser_*)
  ▼
Threebot Browser Bridge (Node.js >= 22.18, on the Threebot machine)
  ├── Loopback MCP server        http://127.0.0.1:3792/mcp
  ├── Task-scoped CDP relay + playwright-core browser hands
  ├── Video-only WebM recorder   (CDP screencast + ffmpeg)
  └── 0600 Unix admin socket     (CLI: pair, bot-token, devices, doctor)
        ▲
        │  WSS: ws://127.0.0.1:3791/ws (local)
        │       wss://your-server.ts.net:10007/ws (remote, via Tailscale Serve or HTTPS proxy)
        ▼
Browser extension (Chrome / Brave / Edge)
  ├── Side Panel: onboarding, status, confirmations, settings, MCP guide
  ├── Service worker: task authority, per-task CDP policy, confirmations, grants
  └── Session header rule for the embedded chat (Embed v3 only)
```

## Available MCP tools (`mybrowser_*`)

| Tool | What it does |
|---|---|
| `mybrowser_status` | Reports whether the browser is online, whether this bot is allowed, and active task counts. |
| `mybrowser_open` | Opens an `http(s)` URL in the bot's own tab group — creating a task or adding a tab to an existing one — and waits for the initial load. |
| `mybrowser_snapshot` | Reads the tab's accessibility tree with stable refs (`e12`, `f1e3` inside iframes), including Shadow DOM and element states. Sensitive values are redacted. |
| `mybrowser_act` | `click`, `type`, `press`, `hover`, `select`, `scroll`, `navigate`, or resolve a JS `dialog`. Consequential actions may wait for your confirmation; sensitive fields cannot be typed into; stale refs and duplicate retries are rejected. |
| `mybrowser_screenshot` | Captures the viewport as PNG (full page optional; large images are re-encoded as JPEG). Refused on sensitive domains. |
| `mybrowser_record` | Records a video-only (no audio) WebM clip via CDP screencast + ffmpeg. Actions: `start`, `stop`, `status` (1–8 fps, 5–180 s; defaults 4 fps and 60 s). Refused on sensitive domains; stops immediately if you click Stop or take control. |
| `mybrowser_console` | Read-only recent console messages and uncaught exceptions (up to 200, secret-redacted). Refused on sensitive domains. |
| `mybrowser_network` | Read-only recent requests and responses (method, redacted URL, status, resource type, duration, redacted headers; no bodies). Refused on sensitive domains. |
| `mybrowser_inspect` | Read-only DOM inspection: tag, attributes (sensitive values redacted), bounding box, computed styles and an `outerHTML` preview. No arbitrary JavaScript. Refused on sensitive domains. |
| `mybrowser_evaluate` | Runs JavaScript in an isolated world (default) or the main world, always with an explicit 1-to-1 confirmation showing the full script. Output is capped at 16 KiB and secret-redacted; every call is audited by script SHA-256. |
| `mybrowser_upload` | Stages up to 5 files (4 MiB total) from the bot's allowed workspace and delivers them to a file input, file chooser or drop zone. Always shows file name, size, SHA-256 prefix and target host for confirmation. |
| `mybrowser_close` | Closes one tab of an own-group task, or ends the whole task. Never closes a shared personal tab; it only releases it. |

## Security model

- **Task-scoped browser hands.** A bot can only act in tabs that belong to a task (its own tab group) or in a tab you explicitly share with it. Raw CDP is never exposed as a tool; every command is checked by the extension service worker against a per-task policy. Shared tabs are locked to their origin (navigating away ends the task) and are never closed by the task.
- **Fail-closed confirmations.** Consequential actions (declared by the bot or matched by the action name), `mybrowser_evaluate` and `mybrowser_upload` pause for a 1-to-1 confirmation in the panel (or an OS notification if the panel is closed). `evaluate` shows the full script; `upload` shows file name, size, SHA-256 prefix and host. If you do not answer within 120 seconds, the action is denied. You can allow once, allow for the task, or — for evaluate and upload only — save a grant. Saved grants are per site, and for evaluate also all sites except sensitive domains; uploads never get an all-sites grant. They are listed under **Ajustes del navegador** (the sliders icon) → **Permisos guardados (JS y archivos)** and can be revoked individually or all at once.
- **Sensitive data stays out of reach.** Password, one-time-code, card-like and secret-named fields are redacted when bots read the page and cannot be typed into by bots. Domains you list as **Sensibles** always require confirmation, never use saved grants, and refuse screenshots, recording, console, network, inspect and evaluate. Domains you list as **Bloqueados** cannot be opened or navigated by bots.
- **You can take over at any time.** **Tomar control** (*Take control*) pauses the bot on a task; **Devolver control** (*Hand back control*) — or the overlay's **✓ Listo** pill — hands it back. Human control is preserved across disconnects and service-worker restarts.
- **Per-bot identity.** The MCP server listens only on loopback (`127.0.0.1:3792` by default) and identifies each bot from its token (`tbb1.<bot>.<hmac>`), never from headers, query strings or caller-supplied names. Tokens cannot impersonate another bot. Administration runs on a local `0600` Unix socket, not over MCP.
- **Embedded-chat credential and MCP secrets.** With the optional embedded chat, its device credential stays in the service worker and is injected only for the Threebot origin and the panel surface (a profile-wide scope only if you explicitly enable the compatibility mode). The MCP guide asks the bridge for a bot's token only on your click in the panel — never from the embedded page — and keeps it in memory only: masked until **Mostrar**, re-masked after 30 seconds or when hidden, cleared after 10 minutes or as soon as Threebot confirms `mybrowser` is registered, never persisted or logged.
- **Uploads and script audit.** Upload sources default to the bot's own `library/` folder and the bridge's `recordings/` folder; private files (for example `.env` or keys) are rejected, and totals are capped at 5 files / 4 MiB. Every `mybrowser_evaluate` call, allowed or not, is audited with the script's SHA-256.

## Browser compatibility

| Browser | Status | Notes |
|---|---|---|
| Chrome, Brave, Edge (v120+) | **Primary (tested)** | Native Side Panel surface; host permissions are scoped to the panel. |
| Opera, Vivaldi, Arc | **Best effort** | Runtime surface detection falls back to scoping the extension to its own panel tab. An explicit compatibility mode is available under **Ajustes del navegador** (the sliders icon) → **Diagnóstico y ajustes**. |

## Verification and diagnostics

```bash
npm test                                    # unit, bridge and service-worker regression tests
npm run test:e2e                            # headless Chromium end-to-end suite
npm run pair                                # generate a one-time tbsetup1.… connection code
npm run doctor                              # socket/data permissions and Tailscale Serve :10007 check
node bridge/cli.mts status                  # bridge status, connected devices and enabled bots
node bridge/cli.mts devices list            # paired browsers
```

`doctor` exits non-zero if any check fails; its `tailscale_serve_10007_tailnet_only` check is meant for the remote Tailscale setup and is expected to fail on a local-only machine.

For step-by-step troubleshooting, see [Local setup](docs/setup-local.md#troubleshooting) and [Remote setup](docs/setup-remote.md#troubleshooting).

## License

MIT — see [LICENSE](LICENSE).
