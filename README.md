# Threebot Browser

Give your Threebot bots supervised hands in your own everyday browser.

> **Upstream status:** This repository is the working prototype that validated the architecture, security model, and UX end-to-end. Following the green light in [swk-tools/threebot#497](https://github.com/swk-tools/threebot/issues/497), this is now being upstreamed natively into `swk-tools/threebot` under `extensions/browser/` (**My Browser**, `Settings → Labs`). Until those PRs land, you can run this standalone prototype today.

Threebot Browser is an extension for Chrome, Brave and Edge plus a small local bridge. A bot can open pages, read them, click, type and fill forms in a tab group of its own — or, with the optional embedded chat, in a tab you explicitly share. You watch every step, approve anything risky, take control at any time, and stop everything with one click.

## 60-second demo

https://github.com/user-attachments/assets/b2379527-7cff-43f0-9271-799db1d93998

- **Prebuilt extension (optional):** [`threebot-browser-v1.0.0-ext.zip`](https://github.com/cristianbdev/threebot-browser/releases/download/v1.0.0/threebot-browser-v1.0.0-ext.zip) · [v1.0.0 release](https://github.com/cristianbdev/threebot-browser/releases/tag/v1.0.0) (or build from source below)

## What you can do

- **Let a bot use a real browser.** Open sites in a separate tab group per task, read the accessibility tree, click, type, scroll, fill forms, navigate and answer dialogs.
- **Keep your own tabs yours.** Bots only act in tabs that belong to their task. A shared tab stays locked to the site you shared, and ending the task never closes it.
- **See what the bot is doing.** A quiet in-page overlay shows when a bot is acting. When you press **Take control**, the bot pauses and the overlay becomes a floating **✓ Done** pill — press it, or **Hand back control**, to let the bot continue.
- **Debug with browser tools.** Read console logs, network requests, DOM and computed styles; take screenshots; record a video-only WebM clip; run JavaScript only with your explicit approval.
- **Upload work files safely.** Send files from a bot's library or recordings folder into a page, with a confirmation showing each file's name, size and hash.
- **Stay in control.** Consequential actions, code evaluation and uploads ask for confirmation. Saved permissions can be revoked from the panel at any time.

## Works with upstream Threebot today — no changes to Threebot needed

Threebot Browser is a companion extension and bridge. **It works today with upstream [Threebot](https://github.com/swk-tools/threebot) (`swk-tools/threebot`) without modifying Threebot or running custom server code.**

- **One-step connection with `npm run pair`.** The command prints a single one-time connection code that starts with `tbsetup1.` (for example `tbsetup1.…`). Paste that one line into the panel's **Connection code** field and press **Connect**. No URLs or JSON to assemble by hand. On the same computer, the panel also accepts the short local code when it detects the bridge.
- **Enable bots without a terminal.** The compact MCP guide in the panel shows everything a bot needs — label, type, address, header and secret value — with a **Copy** button for each field. Paste those values into Threebot's **Settings → Apps** for that bot. No command line needed.
- **All 12 `mybrowser_*` tools**, including own tab groups, accessibility snapshots, actions, screenshots, recording, console/network/DOM tools, explicit-approval JavaScript and uploads.
- **8 official Threebot languages.** See [Available in 8 languages](#available-in-8-languages).

## Available in 8 languages

The panel, in-page overlay, notifications and confirmation prompts work in Threebot's eight official languages:

**English · Español · Deutsch · Français · 日本語 · 한국어 · Português (Brasil) · 简体中文**

By default the extension follows you automatically (**Auto (Threebot / Browser)**): with the optional embedded chat it follows Threebot's language; without it, it follows your browser's language. You can pin any supported language at any time under **Browser settings** (the settings icon at the top right) → **Language**. Unsupported languages fall back to English.

## How installation works

Threebot Browser has two parts:

1. **The bridge** — a small Node.js program on the computer that runs Threebot. It listens only on that computer's loopback address (the machine talking to itself), so nothing is exposed to the internet by default.
2. **The extension** — loaded into Chrome, Brave or Edge from the `extension/dist` folder after a one-time build. It adds the Side Panel and controls the browser tabs.

To connect them, you run one command and paste one code:

1. Start the bridge with `npm run bridge` on the computer that runs Threebot.
2. Run `npm run pair` to generate a one-time code starting with `tbsetup1.…`.
3. Open the Threebot Browser Side Panel, paste the code into **Connection code** and press **Connect**.

Pick the guide that matches where Threebot runs:

| Where does Threebot run? | What that means | Start here |
|---|---|---|
| **Your computer (local setup)** | Threebot and your browser are on the same machine. | **[Local setup →](docs/setup-local.md)** |
| **Another server (remote setup)** | Threebot runs on a home server, VPS or another PC, and you open it from your browser (Tailscale or HTTPS). | **[Remote setup →](docs/setup-remote.md)** |

Both guides walk you through building the extension, loading it, starting the bridge and connecting with your code. Enabling each bot afterwards is point-and-click — see [Enable a bot (no terminal needed)](#enable-a-bot-no-terminal-needed).

### Full Side Panel experience (optional Embed v3 patch)

Everything above works with upstream Threebot as it is. To unlock the **full experience** — the real Threebot chat inside the Side Panel, one-click **Share active tab**, live sync of theme, language and MCP status, and an independent bot choice for the panel — apply the optional **Embed v3** patch included in this repo ([`patches/threebot-embed-v3.patch`](patches/threebot-embed-v3.patch), verified on Threebot `v0.1.63`).

- **Want your Threebot agent to install everything for you?** Copy the ready-to-use agent prompt in **[docs/apply-embed-v3.md](docs/apply-embed-v3.md)**.
- **Want the protocol and security details?** See **[docs/embed-v3.md](docs/embed-v3.md)**.

## What you need

- **Node.js 22.18 or newer** (`node --version`) on the machine that runs the bridge.
- **Chrome, Brave or Edge 120 or newer.** Opera, Vivaldi and Arc are best effort; see the [browser matrix](#browser-compatibility).
- **Threebot** running on that same computer (local setup) or reachable over HTTPS (remote setup).
- **Optional: ffmpeg** on the machine that runs the bridge — only needed for `mybrowser_record` video clips. Without it, the other tools still work.
- **The extension must be built once** (both setup guides walk through this). From the project folder:

  ```bash
  npm --prefix bridge install
  npm --prefix extension install
  npm --prefix extension run build
  ```

  Load the unpacked extension from `extension/dist` — not `extension/`.

## Enable a bot (no terminal needed)

The bridge serves MCP on loopback (`http://127.0.0.1:3792/mcp` by default, or the port from `THREEBOT_BROWSER_MCP_PORT`), and each bot gets its own cryptographically bound token. All bots are allowed by default in the extension; you can block individual bots under **Browser settings** → **Blocked bots** ("All bots with the mybrowser tool configured can use this browser by default. Block any you want to exclude here.").

1. **Open the bot in Threebot.** With the optional embedded chat (Embed v3), use the chat inside the Side Panel. With upstream Threebot, keep Threebot open in a normal browser tab.
2. **Open the MCP guide in the panel.**
   - **With embedded chat (Embed v3):** when the open bot does not have the browser tool yet, the status bar shows **Enable in `<Bot>`**. Press it to open the guide. If the bot is blocked in this browser, the status bar offers **Allow** instead — press it to allow the bot.
   - **Without embedded chat (upstream Threebot):** on the **Browser connected** screen press **View MCP data**, enter the bot's slug (for example `your-bot`; lowercase only) in the guide card and press **View MCP data** again. Or open **Browser settings** → **Bot MCP data** and do the same. If the bot is blocked, the card shows **This Bot is blocked in this browser.** and offers **Allow and view data**.
3. **Copy the values from the guide card.** The card title is **Set up browser for `<Bot>`** once the bot is known, or **Set up browser for a Bot** before you enter a slug. Each field has a **Copy** button that changes to **Copied ✓**.

   | Field in the panel's guide card | Value shown |
   |---|---|
   | **Label** | `mybrowser` |
   | **Type** | `URL` |
   | **Address** | The bridge's MCP address — usually `http://127.0.0.1:3792/mcp` |
   | **Header** | `Authorization` |
   | **Value** | `Bearer tbb1.<bot>.<…>`, masked as `Bearer ••••••••` until you press **Show** (press **Hide** to mask it again). **Copy** copies the full value (its accessible name is **Copy secret value**). |

   The card also shows the two steps from the extension: *"In Threebot, open Settings → Apps for `<Bot>`."* and *"Add mybrowser with this data."* A hint may remind you: *"This is the server address; it's correct even if you see 127.0.0.1."*

4. **Add it in Threebot.** Open **Settings → Apps** for that bot, add a new MCP server using those values (a URL server named `mybrowser` at the shown address, with the `Authorization` header), make sure the server is enabled, and save. The header value is private — paste it only into this header field of that bot.
5. **Check the result.** Back in the panel's guide card, press **Check** (the footer shows *"Waiting for you to save in Threebot…"* before you check). The card reports one of these:
   - **`<Bot>` is configured.** — or, if the bot has not used the tool in this session yet, **Configured. If `<Bot>` doesn't see the tools, start a new chat.**
   - **We haven't found the configuration yet. Check the fields and make sure you saved your changes.** — the server is not saved or not enabled for this bot in Threebot.
   - **Browser is disabled for `<Bot>`** — the tool is disabled in Threebot; press **See how to enable it** to see *"In Threebot, open Settings → Apps for `<bot>` and enable the mybrowser tool."*
   - **We couldn't check right now. Try again.** — the panel could not read the bot's state. Without embedded chat this is expected, because upstream Threebot does not report MCP state to the extension; test from a new chat instead.
6. **Test it.** Start a fresh chat and ask the bot to use its browser tools, for example: *"Open https://example.com in your own tab group and tell me the page title."* Chrome may show its built-in *"Threebot Browser started debugging this browser"* notice while the bot works; that is expected. Clicking **Cancel** on that notice ends the task.

Good to know:

- **The MCP URL is loopback on the machine that runs the bridge.** A bot running on a different machine cannot reach it. In a remote setup, the bot and the bridge both run on the server.
- **The secret value never goes to Threebot's page or the extension's persistent storage.** The panel keeps it in memory only, re-masks it after 30 seconds or when hidden, clears only the secret after 10 minutes (with a **Renew secret value** button) or immediately once Threebot confirms `mybrowser` is registered.
- **Bot slugs are lowercase only.** A valid slug starts with a lowercase letter or digit (`a–z`, `0–9`), continues with lowercase letters, digits, `.`, `_` or `-`, and is at most 64 characters long. The panel and CLI trim and lowercase what you type; when the CLI changes a value it prints `note: using "<slug>"`. A non-canonical slug is never accepted as a bot identity.
- **Advanced CLI option:** while the bridge is running, `npm run bot-token -- <slug>` prints the MCP URL (`http://127.0.0.1:3792/mcp` by default, or the port from `THREEBOT_BROWSER_MCP_PORT`), the canonical lowercase bot slug and the `Authorization` header for any bot. The token is cryptographically bound to that slug (it cannot impersonate another bot) and works automatically unless the bot is blocked in the extension. `node bridge/cli.mts mcp-secret --rotate` invalidates every derived `tbb1.*` token; enter fresh tokens for your bots afterwards. Like all bridge CLI commands, these talk to the running bridge's local admin socket; if it is not running they report `Cannot reach bridge admin socket ... Is the bridge running?`.

## Compatibility: upstream Threebot vs optional Embed v3

Threebot Browser is a companion extension and bridge; it does not modify Threebot. What you get depends on whether your Threebot server includes the optional server-side integration we call **Embed v3**.

**Works with upstream Threebot today (no server changes):**

- One-time pairing with the bridge (`tbsetup1.…`, or the local short code when the panel detects the bridge on the same computer).
- All 12 `mybrowser_*` MCP tools: a bot's own tab group per task, accessibility snapshots, actions, screenshots, recording, console/network/DOM DevTools tools, explicit-approval JavaScript evaluation, uploads and clean close.
- The in-page activity overlay (notch, accent glow, virtual cursor, and the floating **✓ Done** pill when you take over).
- Confirmations, saved permissions, human takeover, sensitive-field redaction, blocked/sensitive domains, live task status and the diagnostics/settings panel.
- The compact MCP guide card in the panel (entered with the manual bot slug), so you can configure `mybrowser` in Threebot's MCP settings without a terminal.
- CLI management for devices, pairing codes, tokens and diagnostics.

**Optional Embed v3 server integration (a proof of concept, not part of upstream Threebot):**

- The real Threebot chat inside the Side Panel, synced with Threebot's theme and authenticated with a device credential injected only by the extension — no duplicate chat frontend.
- Browser approval flow with a 4-character verification code. On custom HTTPS domains outside `*.ts.net`, the approval tab shows a one-time `tbpair1.…` token to paste back into the panel.
- Shared conversation context: the active bot's name, color and avatar follow your chat; the **Enable in `<Bot>`** shortcut appears when that bot has no `mybrowser` server yet; and **Check** in the guide card can read the bot's MCP state from the embedded chat.
- **Share active tab:** a control in the chat composer lets you share the current tab with the bot; shared tabs appear as chips in chat and stay locked to their origin.
- An independent bot selection for the panel chat, separate from the bot open in your main Threebot tab.

**Without Embed v3:** the panel still controls the browser and runs every tool below; you just use Threebot in a normal browser tab, and bots work in their own tab groups rather than in a tab you share. To tell which Threebot you have: during setup, an Embed v3 server opens a browser approval page (`/?pair-browser=1…`); upstream Threebot goes straight to **Browser connected** with *"This version of Threebot can't open the chat here."* For the full explanation and protocol reference, see **[docs/embed-v3.md](docs/embed-v3.md)**.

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
  ├── Service worker: task authority, per-task CDP policy, confirmations, permissions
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
| `mybrowser_evaluate` | Runs JavaScript in an isolated world (default) or the main world, always with an explicit 1-to-1 confirmation showing the full script. Output is capped at 16 KiB and secret-redacted; every call is audited with the script's SHA-256 hash (a 16-character prefix in the audit log, full hash in the result). |
| `mybrowser_upload` | Stages up to 5 files (4 MiB total) from the bot's allowed workspace and delivers them to a file input, file chooser or drop zone. Always shows file name, size, SHA-256 prefix and target host for confirmation. |
| `mybrowser_close` | Closes one tab of an own-group task, or ends the whole task. Never closes a shared personal tab; it only releases it. |

## Security model

- **Task-scoped browser hands.** A bot can only act in tabs that belong to a task (its own tab group) or in a tab you explicitly share with it. Raw CDP is never exposed as a tool; every command is checked by the extension service worker against a per-task policy. Shared tabs are locked to their origin (navigating away ends the task) and are never closed by the task.
- **Fail-closed confirmations.** Consequential actions (declared by the bot or matched by the action name), `mybrowser_evaluate` and `mybrowser_upload` pause for a 1-to-1 confirmation in the panel (or an OS notification if the panel is closed). `evaluate` shows the full script; `upload` shows file name, size, SHA-256 prefix and host. If you do not answer within 120 seconds, the action is denied. You can allow once (**Allow this time**), allow for the task (**Allow for this task**), or — for evaluate and upload only — save a permission (**Always allow…**). Saved permissions are per site, and for evaluate also all sites except sensitive domains; uploads never get an all-sites permission. They are listed under **Browser settings** → **Saved permissions (JS and files)** and can be revoked individually (**Revoke**) or all at once (**Revoke all**).
- **Sensitive data stays out of reach.** Password, one-time-code, card-like and secret-named fields are redacted when bots read the page and cannot be typed into by bots. Domains you list as **Sensitive** always require confirmation, never use saved permissions, and refuse screenshots, recording, console, network, inspect and evaluate. Domains you list as **Blocked** cannot be opened or navigated by bots. Both lists live under **Browser settings** → **Domains (empty by default)** (fields **Blocked (one per line)** and **Sensitive — ask for confirmation and block screenshots/recording (one per line)**, saved with **Save settings**).
- **You can take over at any time.** **Take control** pauses the bot on a task; **Hand back control** — or the overlay's **✓ Done** pill — hands it back. Human control is preserved across disconnects and service-worker restarts.
- **Per-bot identity.** The MCP server listens only on loopback (`127.0.0.1:3792` by default) and identifies each bot from its token (`tbb1.<bot>.<hmac>`), never from headers, query strings or caller-supplied names. Tokens cannot impersonate another bot. Administration runs on a local `0600` Unix socket, not over MCP.
- **Embedded-chat credential and MCP secrets.** With the optional embedded chat, its device credential stays in the service worker and is injected only for the Threebot origin — through panel-surface DNR rules and an origin-checked avatar fetch (a profile-wide scope only if you explicitly enable the compatibility mode). The MCP guide asks the bridge for a bot's token only on your click in the panel — never from the embedded page — and keeps it in memory only: masked until **Show**, re-masked after 30 seconds or when hidden, cleared after 10 minutes or as soon as Threebot confirms `mybrowser` is registered, never persisted or logged.
- **Uploads and script audit.** Upload sources default to the bot's own `library/` folder and the bridge's `recordings/` folder; private files (for example `.env` or keys) are rejected, and totals are capped at 5 files / 4 MiB. Every `mybrowser_evaluate` call, allowed or not, is audited with the script's SHA-256 hash (a 16-character prefix in the audit log, full hash in the result).

## Browser compatibility

| Browser | Status | Notes |
|---|---|---|
| Chrome, Brave, Edge (v120+) | **Primary (tested)** | Native Side Panel surface; host permissions are scoped to the panel. |
| Opera, Vivaldi, Arc | **Best effort** | Runtime surface detection falls back to scoping the extension to its own panel tab. An explicit compatibility mode (**Compatibility mode: authenticate all Threebot tabs in this profile**) is available under **Browser settings** → **Diagnosis and settings**. Read its warning before enabling it. |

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
