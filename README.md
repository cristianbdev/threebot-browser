# Threebot Browser (`v0.7.0`)

Supervised browser automation and embedded Threebot Side Panel for Chromium browsers (Chrome, Brave, Edge).

- **Real Threebot UI inside the Side Panel** (no duplicated chat frontend) synchronized with Threebot's live theme.
- **Supervised per-task browser hands** powered by a loopback `playwright-core` + task-scoped CDP relay (`12` MCP tools: open, snapshot, act, screenshot, close, status, record start/stop, console, network, inspect, evaluate, upload).
- **Live in-page activity overlay** (closed Shadow DOM injected into an isolated CDP world — zero extra `<all_urls>` or `content_scripts` permissions): top notch + translucent accent glow while a bot acts, detached floating pill with **Done (`✓ Listo`)** when you take over, subtle virtual cursor, smooth scroll, and visible short typing.
- **Security by construction:** fail-closed 1-to-1 confirmations (with revocable per-task / per-site / global grants that **never** skip sensitive domains), epoch-fenced human takeover (`human_control` survives disconnects and SW restarts), sensitive field redaction, SHA-256 script and upload auditing, and `mybrowser_upload` scoped strictly to each bot's `library/` and `recordings/` directories.

---

## Architecture

```
Chromium Browser (Side Panel + MV3 Extension)
  ├── Embedded Threebot UI (device credential injected via session DNR rules)
  ├── Isolated-world in-page overlay (notch / halo / floating pill / cursor)
  └── Service Worker (authority for tabs, debugger, confirmations, grants)
          │
          │  ws://127.0.0.1:3791/ws (local) or wss://<your-host>/ws (remote)
          ▼
Threebot Browser Bridge (Node.js >= 22.18)
  ├── Task-scoped CDP Relay + playwright-core executor
  ├── Screen Recorder (CDP screencast → video-only WebM via ffmpeg)
  ├── Loopback MCP Server (http://127.0.0.1:3792/mcp)
  └── 0600 Unix Admin Socket (CLI pairing, status, doctor, tokens)
```

---

## Quick Start

### Prerequisites
- **Node.js >= 22.18**
- **Chromium-based browser** (Chrome, Brave, or Edge — v120+)
- **ffmpeg** (optional, required only for `mybrowser_record_start` / `mybrowser_record_stop`)

### 1. Install & build
```bash
npm --prefix bridge install
npm --prefix extension install
npm --prefix extension run build
```

### 2. Choose your setup: Local vs. Remote Server

#### Option A — Threebot runs on the **same computer** as your browser
1. Start the bridge:
   ```bash
   node bridge/main.mts
   ```
   Defaults: `THREEBOT_URL=http://127.0.0.1:3780/`, WebSocket `ws://127.0.0.1:3791/ws`, MCP `http://127.0.0.1:3792/mcp`.
2. Load `extension/dist` as an unpacked extension in `chrome://extensions` (or `brave://extensions`) with **Developer mode** enabled.
3. Open the **Threebot Browser** Side Panel → select **En este equipo / Local** (`http://127.0.0.1:3780`) → click **Authorize** and approve the 4-character verification code in the Threebot tab.
4. Generate a one-time bridge pairing code:
   ```bash
   node bridge/cli.mts pair --ttl 24h
   ```
   Paste the code into the Side Panel (bridge URL: `ws://127.0.0.1:3791/ws`).
   > **Note:** `--ttl` (`1h`, `24h`, or `7d`) only sets how long the one-time pairing code stays valid to redeem. Once paired, the browser remains linked indefinitely until revoked.

#### Option B — Threebot runs on a **remote server** (e.g. Tailscale Serve or HTTPS reverse proxy)
1. Expose the bridge WebSocket over HTTPS/WSS (for example, private tailnet-only via Tailscale Serve):
   ```bash
   tailscale serve --bg --https=10007 http://127.0.0.1:3791
   ```
   Start the bridge pointing to your remote Threebot URL:
   ```bash
   THREEBOT_URL=https://your-server.example:10005/ \
   THREEBOT_BROWSER_PUBLIC_WSS_URL=wss://your-server.example:10007/ws \
   node bridge/main.mts
   ```
2. Load `extension/dist` in your browser and open the Side Panel.
3. Choose **Otro servidor / Remote**, enter your Threebot HTTPS URL and bridge `wss://` URL, and grant the browser's one-time host permission prompt for that origin.
4. Complete Step 1 (approve in Threebot — custom domains outside `*.ts.net` automatically offer a one-time `tbpair1.…` manual token copy/paste fallback) and Step 2 (paste the one-time code from `node bridge/cli.mts pair --ttl 24h`).

---

## Connecting Bots via MCP

All bots are **allowed by default** in the extension (you can block specific bot slugs in `··· → Bots bloqueados`). The MCP configuration in Threebot is the single control point for which bots get browser tools.

Generate a cryptographically bound per-bot token (no bridge restart or separate allowlist needed; cannot impersonate another bot):
```bash
node bridge/cli.mts bot-token <botSlug>
```

Configure `mybrowser` in Threebot Settings → MCP Servers:
- **URL:** `http://127.0.0.1:3792/mcp`
- **Header:** `Authorization: Bearer <token>`

*(To invalidate all derived `tbb1.*` tokens at once, run `node bridge/cli.mts mcp-secret --rotate`. Legacy per-bot `bots.json` tokens via `node bridge/cli.mts bots enable <botSlug>` also remain supported.)*

---

## Threebot Server Compatibility (Embed v3)

This companion repository is self-contained for the **extension + bridge + MCP hands**:
- **Against upstream `swk-tools/threebot` (without Embed v3 hooks):** the bridge, MCP tools, in-page overlay, screen recording, DevTools, and file upload work directly when any bot calls `mybrowser_*`.
- **With Embed v3 server hooks (optional Threebot PR/branch):** unlocks the full embedded Threebot chat inside the Side Panel with per-device DNR authentication, the in-composer **Share active tab** bar, clean shared-tab chips in chat bubbles, and desktop Enter-to-send.

---

## Available MCP Tools (`mybrowser_*`)

| Tool | Purpose |
|---|---|
| `mybrowser_status` | Connection, bot eligibility, and active task count |
| `mybrowser_open` | Open a new task (or tab in an own task) in an isolated tab group |
| `mybrowser_snapshot` | Redacted accessibility snapshot (`ariaTree`) + interactive refs |
| `mybrowser_act` | `click`, `type`, `select`, `hover`, `press`, `scroll`, `navigate`, `dialog` |
| `mybrowser_screenshot` | Viewport capture (blocked on sensitive domains) |
| `mybrowser_close` | End a task and detach the debugger cleanly |
| `mybrowser_record_start` / `mybrowser_record_stop` | Video-only WebM screen recording via CDP screencast + ffmpeg |
| `mybrowser_console` | Recent console logs & page exceptions (cleared on cross-origin nav) |
| `mybrowser_network` | Recent HTTP requests/responses (no bodies, auth/cookie headers redacted) |
| `mybrowser_inspect` | Read-only DOM, rect, attributes, and computed styles |
| `mybrowser_evaluate` | Execute JS in isolated (default) or main world with V8 timeout, SHA-256 audit, and 1-to-1 confirmation |
| `mybrowser_upload` | Stage files from `<bot>/library/` or `recordings/` (max 5 files / 4 MiB) and deliver via direct input, chooser, or drag-and-drop |

---

## Browser Compatibility Matrix

| Browser | Status | Notes |
|---|---|---|
| Chrome / Brave / Edge (v120+) | **Primary (tested)** | Native `sidePanel` surface (`TAB_ID_NONE` DNR scoping) |
| Opera / Vivaldi / Arc | **Best effort** | Runtime surface detection falls back to exact panel `tabId` DNR scoping; optional explicit compatibility mode in `···` |

---

## Verification & Diagnostics

```bash
npm test                                    # Unit & bridge/SW regression tests
npm run test:e2e                            # Full real Chromium headless E2E suite (23 cases)
node bridge/cli.mts doctor                  # Local permissions, socket mode, and health checks
```

## License

[MIT](./LICENSE)
