# threebot-browser

Supervised browser collaboration for Threebot Bots (Chromium MV3 extension + local HP bridge).
Designed as a standalone private repository with a clean integration path into `swk-tools/threebot` (`#497`).

Embed v3 (ADR-0003) replaces the old native panel chat: the Side Panel now embeds the **real
Threebot UI** in an iframe and authenticates it with a revocable per-browser device credential
that the extension injects via `declarativeNetRequest` (never visible to page JavaScript).
The panel keeps only the trust-anchoring pieces outside the iframe: bot enablement, the
active-tab authority, one-shot confirmations, Stop/Stop all, and a 3+1-part diagnosis.

## Layout

- `shared/browser-protocol.mts` — zero-dependency v2 protocol (tasks, the single `browser` scope, typed errors), hard scheme denylist, and sanitization helpers. There is no chat relay anymore.
- `bridge/core/` — pure logic (`devices.mts` pairing with TTL flags, `tasks.mts`, `tools.mts` for `mybrowser_*`).
- `bridge/adapters/` — standalone adapters (`ws-server.mts`, `cdp-relay.mts`, `pw-executor.mts` powered by `playwright-core@1.66.1`, loopback-only `mcp-http.mts`, Unix-socket `admin-socket.mts`, 0600 `store-json.mts`).
- `extension/` — MV3 extension: service worker under `src/sw/` (strict task-scoped CDP relay `cdp-policy.js`, DNR rule, shared-tab authority) and the lightweight React panel under `src/panel/` (iframe + pure `embedBridge.ts`). Build with `npm --prefix extension run build` → `extension/dist/` (load that folder unpacked).
- `test/` — Node native test suite (`npm test`) and real Chromium headless E2E smoke suite (`npm run test:e2e`).

## Run

- Install deps once: `npm --prefix bridge install && npm --prefix extension install`
- Start bridge: `node bridge/main.mts` (WS `127.0.0.1:3791`, MCP loopback-only `127.0.0.1:3792`, admin on the Unix socket below)
- Expose WS on tailnet only: `tailscale serve --bg --https=10007 http://127.0.0.1:3791`
- Pair a browser: `node bridge/cli.mts pair --ttl 24h` (choices: `1h`, `24h`, `7d`; default `24h`)
- Enable a bot for MCP: `node bridge/cli.mts bots enable <slug>`
- Check health & security invariants: `node bridge/cli.mts doctor`
- Build the extension: `npm --prefix extension run build`, then load `extension/dist/` unpacked
- Run tests: `npm test` (unit/policy/bridge) and `npm run test:e2e` (real Chromium headless hands smoke suite)

State lives in `$XDG_STATE_HOME/threebot-browser` (fallback `~/.local/state/threebot-browser`, dir `0700`, files `0600`); the admin socket is `$XDG_RUNTIME_DIR/threebot-browser/admin.sock` (`0600`). Override both with `THREEBOT_BROWSER_DATA_DIR` / `THREEBOT_BROWSER_ADMIN_SOCK` (tests do).

## Two one-time pairings (read this before assuming anything expired)

Pairing happens **twice, once each**, with two different credentials:

1. **Threebot approval (browser → Threebot).** From the panel, “Aprobar en Threebot” opens a
   normal tab where you approve this extension (with a 4-character code cross-check). Threebot
   stores only a hash of the device secret (0600, outside node-sync) and hands the secret to
   the extension once. Changing your Threebot password revokes all paired browsers.
2. **Bridge code (extension → bridge).** `pair --ttl 1h|24h|7d` (default `24h`, single-use,
   max 5 attempts, never indefinite) prints a one-time code. **The TTL is only the window to
   redeem that code once.** After redemption the browser stays paired indefinitely until the
   device is revoked — the TTL does **not** expire a paired device, and there is no periodic
   re-pairing.

Revoke either side independently: Settings → Remote access → *Paired browsers* in Threebot
(row 0 of the diagnosis), or `devices revoke <id> browser` / revoke-all on the bridge (row 1).

## Extension ↔ MCP are separate (diagnosis rows 0–3)

The extension **never registers MCP automatically**. The `···` menu diagnoses four distinct
halves, each with its own owner:

| # | Half | Who knows | Fix |
|---|---|---|---|
| 0 | Threebot approved this browser | Extension (stored credential) | “Aprobar en Threebot” |
| 1 | Extension ↔ bridge | Extension (WSS) | Pair with a code / reconnect |
| 2 | Bot enabled in this browser | Extension (local allowlist) | Toggle in the panel |
| 3 | MCP `mybrowser` registered for that Bot | Threebot (`/api/mcp/projects/:id/effective`) + bridge signal (`mcpSeenAt`, last authenticated MCP call) | Register manually (below); if registered but unseen, start a fresh session |

### Register `mybrowser` manually for a Bot (step by step)

1. On the HP: `node bridge/cli.mts bots enable <bot-slug>` — save the token it prints (shown once).
2. In Threebot, open that Bot → **Settings → Apps** (MCP servers) → add a server:
   - Name: exactly `mybrowser`
   - Type: HTTP (streamable), URL: `http://127.0.0.1:3792/mcp`
   - Header: `Authorization: Bearer <token from step 1>`
3. Save, then start a **fresh session** (“Start fresh”) so the new session loads the server.
4. Verify: panel `···` row 3 turns ✓ (registered + seen), and ask the Bot to run `mybrowser_status`.

The bridge MCP listener is loopback-only, so this works when the Bot's T3 sessions run on the
same machine as the bridge (the HP). Row 3's “seen” half is a heuristic: the bridge knows some
session of that Bot called MCP, not that your current session has it loaded — hence
“start a fresh session if the Bot doesn't see the tools”, never a stronger claim.

## How the device credential is scoped (D5)

The session DNR rule always carries `requestDomains` + `initiatorDomains` + a `urlFilter`
for Threebot's origin, so other sites never receive the header. On top of that:

- **Side Panel (normal case):** `tabIds: [chrome.tabs.TAB_ID_NONE]` — only non-tab contexts
  (the panel and Threebot's own service worker) get the header; normal tabs keep using
  their cookie session.
- **Panel running inside a tab** (Opera/Vivaldi/fallback surfaces, or a pinned panel tab):
  the panel self-identifies with `chrome.tabs.getCurrent()`, the SW validates that it is
  this extension's own page, and the rule becomes `[TAB_ID_NONE, <that exact tabId>]`
  while the tab exists; closing the tab retracts it. The panel never loads the iframe
  until the SW confirms the rule is installed.
- **Compatibility mode (opt-in, off by default):** a settings toggle in the panel drops
  `tabIds` entirely. Consequence, stated in the UI: *every* Threebot tab in this browser
  profile is then authenticated by the device credential. We never enable this silently;
  only turn it on if your browser genuinely cannot scope by tab. `frame-ancestors 'self'
  chrome-extension:` on Threebot's HTML still stops other origins from framing it.

## Browser compatibility (honest matrix)

| Browser | Surface | Status |
|---|---|---|
| Chrome | Side Panel | **Primary target.** DNR `TAB_ID_NONE` path; verified in the headless spike (Chrome for Testing 160) with a tab-hosted panel standing in for the Side Panel. |
| Edge | Side Panel | **Primary target** (same Chromium APIs); not yet exercised end-to-end. |
| Brave | Side Panel | **Primary target, pending real-device checks L1–L4:** panel `tabId` behaviour, Shields vs. the embedded SW/storage, `externally_connectable`, and file/paste/mic inside the iframe. The pre-embed G1 failure (no cookie in the iframe) is what the device credential fixes. |
| Opera, Vivaldi, Arc | Sidebar / tab or window fallback | **Best-effort** until someone tests them: the panel self-identifies its surface (D5) and degrades to exact-tab scoping, but we make no promises yet. |

## Spike/test builds

Point a build at a throwaway gateway/bridge with env vars (the spike does exactly this):

```sh
TB_SPIKE_THREEBOT_ORIGIN=http://localhost:4310 TB_SPIKE_BRIDGE_WS_ORIGIN=ws://localhost:4391 \
  npm --prefix extension run build
```

This appends those origins to `host_permissions` and `externally_connectable.matches` in
`dist/manifest.json`. Never point a production build at a spike origin.

## Hybrid automation engine (Option B1 — `playwright-core` over scoped CDP relay)

Browser actions (`mybrowser_snapshot`, `mybrowser_act`, `mybrowser_screenshot`) run via
**`playwright-core@1.66.1`** (`Apache-2.0`, zero transitive npm dependencies, zero bundled
browser binaries) on the HP bridge, connected over an isolated per-task loopback CDP WebSocket
relay (`cdp-relay.mts`) tunneled through the authenticated WSS link to the extension's
`chrome.debugger` session (`sw.js` + `cdp-policy.js`):

- **Why hybrid instead of hand-rolled CDP:** Playwright's `page.ariaSnapshot({ mode: 'ai' })`
  and `page.getByRef('eN' | 'f1eN')` provide battle-tested actionability (visibility, scroll,
  fixed-header occlusion checks, hover menus, multi-line inline links, React/Vue/`contenteditable`
  inputs, Shadow DOM, same-origin/OOPIF iframes, and non-hanging JS dialog handling via
  `mybrowser_act { action: "dialog", accept, promptText? }`).
- **No `eval` exposed to the LLM:** MCP exposes only structured ref-based actions (`click`,
  `type` with `clear: true|false`, `press`, `hover`, `select`, `scroll`, `navigate`, `dialog`).
  Playwright's internal locator/actionability checks run exclusively in its isolated utility world.
- **Strict per-task CDP boundary (three-layer enforcement):** both the bridge relay and the
  extension (`cdp-policy.js` + `cdp-engine.js`) use an explicit **allowlist** for both root
  synthetic commands and per-session CDP domains/methods (`Page.*`, `Runtime.*`, `DOM.*`,
  `Input.*`, `Accessibility.*`, `Emulation.*`, `CSS.*`, `Overlay.*`, `Log.*`, `Target.setAutoAttach`,
  and a minimal read-only subset of `Network.*` — never `Storage.*`, `Fetch.*`, cookie methods,
  `Network.setExtraHTTPHeaders`, `Browser.*`, or cross-tab target discovery) and reject any
  `sessionId` not owned by the task. The service worker also strips `cookie`/`set-cookie` headers
  and `associatedCookies` from `Network.*ExtraInfo` events before emitting them to the bridge,
  and enforces a 6 MiB UTF-8 byte cap on both `cdp.result` and `cdp.event` frames. Residual risk:
  the bridge process on the HP still needs `Runtime.evaluate` internally inside Playwright's
  isolated utility world for actionability and aria snapshots; this capability is never exposed
  over MCP.

## Screen recording (`mybrowser_record` — video-only CDP screencast)

- Uses `Page.startScreencast` / `Page.screencastFrameAck` / `Page.stopScreencast` over the task's
  existing `chrome.debugger` session (no `tabCapture` or `desktopCapture` permissions).
- Video only (`audio: false`), clearly indicated in the Side Panel («Grabando · sin audio · MM:SS»)
  and in the extension badge (`REC`) with a dedicated «Detener grabación» button.
- Refused on sensitive domains; stops immediately on «Detener grabación», «Tomar control»,
  «Detener tarea» / `Alt+Shift+X`, tab close, debugger detach, or navigation into a sensitive domain.
- Encoded on the HP into VP9 WebM (`0600`) under `~/.local/state/threebot-browser/recordings/<bot>/`
  with caps (1–8 fps, max 180 s, 900 frames, 25 MiB) and automatic retention (last 20 clips / 7 days).

## Developer tools (`mybrowser_console`, `mybrowser_network`, `mybrowser_inspect`, `mybrowser_evaluate`)

- **`mybrowser_console`** and **`mybrowser_network`**: bounded per-tab ring buffers (200 entries)
  for console/pageerror messages and network metadata (no response bodies; cookies, auth headers,
  tokens, JWTs, API keys, and sensitive query parameters are always redacted). Refused on sensitive domains.
- **`mybrowser_inspect`**: read-only DOM/layout/computed-CSS inspector by `ref` or CSS `selector`
  (sensitive input values redacted; zero arbitrary JS execution).
- **`mybrowser_evaluate`**: runs in a genuine V8 isolated world (`world: "isolated"`, default) via
  `Page.createIsolatedWorld` or in `world: "main"` on request (both enforced by native V8 CDP `timeout`).
  Refused on sensitive domains and in `human_control`; **always** requires explicit 1-to-1 user
  confirmation displaying the full script; capped at 16 KiB input/output and 10 s; secret-redacted
  (including live sensitive page inputs collected from an isolated world); every call (including
  denied/failed) audited by script SHA-256.
- **Intentionally kept out:** bulk cookie/HttpOnly dumps (`Storage.*`, `Network.getAllCookies`) and
  raw response body extraction remain outside the tool surface.

## File upload (`mybrowser_upload`)

- Stages 1–5 files (<= 4 MiB total) from the calling bot's allowed server roots only (realpath
  verified against symlink escapes; blocks `.env`, SSH/TLS keys, Vault, and `.bot/` metadata).
- Always requires explicit 1-to-1 user confirmation showing filename, size, SHA-256 prefix, and host.
- Supports `direct` (`<input type=file>`), `associated_input`, `chooser` (`Page.setInterceptFileChooserDialog`),
  and `drop` (`DataTransfer` drag-and-drop), transferring bytes over the authenticated WSS bridge
  into Playwright's isolated world without needing local paths on the browser machine.

## Security invariants (unchanged by Embed v3 / B1 / v0.5 / v0.6)

- Engine stays audited: `tasks.mts`/`tools.mts`, the twelve `mybrowser_*` tools, Unix-socket
  admin (0600, Host/content-type checked), strict task-scoped CDP policy (`cdp-policy.js`),
  1-to-1 confirmations with deny-on-timeout, 120 s idle detach, Stop/Stop all.
- Human control (`human_control`) survives server disconnects and reconnects without reverting
  to the bot; handing control back forces a fresh `mybrowser_snapshot` (`snapshot_required`).
  Mutating actions support optional `opId` deduplication and return non-retryable
  `ambiguous_outcome` (forcing a fresh snapshot) if the transport drops mid-action.
- `sensitiveDomains: []` and `blockedDomains: []` by default — empty means no extra
  per-domain rules; the hard scheme denylist (`chrome:`, `brave:`, `edge:`, `file:`, …)
  always applies.
- Sharing a tab from the embedded composer requires a real user gesture
  (`navigator.userActivation.isActive` checked in the panel), the active tab of the panel's
  window, a matching origin, and an enabled bot — re-validated in the SW before the bridge
  is told (`task.sharedCreated`, ack-gated, idempotent by `clientMessageId`). `postMessage`
  is exact-origin in both directions with a closed type list and a 16 KiB ceiling; there is
  no wildcard target anywhere in the embed code (static-tested).
