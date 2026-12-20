# threebot-browser

Supervised browser collaboration for Threebot Bots (Chromium MV3 extension + local HP bridge).
Designed as a standalone private repository with a clean integration path into `swk-tools/threebot` (`#497`).

Vertical slice 1 implements ADR-0002: a native Side Panel (React 19 + Vite + Tailwind 4) whose
chat is relayed by the bridge to T3 with a reduced-scope token, and whose browser control is
granted per task by the user's own enablement decisions in the extension.

## Layout

- `shared/browser-protocol.mts` — zero-dependency v2 protocol (tasks, scopes, chat relay, typed errors), denylist, and sanitization helpers.
- `bridge/core/` — pure logic (`devices.mts` with browser/chat scopes, `tasks.mts`, `chat-policy.mts` allowlist, `tools.mts` for `mybrowser_*`).
- `bridge/adapters/` — standalone adapters (`ws-server.mts`, loopback-only `mcp-http.mts`, Unix-socket `admin-socket.mts`, 0600 `store-json.mts`, `t3-chat.mts`).
- `extension/` — MV3 extension: service worker under `src/sw/` (closed CDP allowlist) and React Side Panel under `src/panel/`. Build with `npm --prefix extension run build` → `extension/dist/` (load that folder unpacked in Brave).
- `vendor/threebot/` — read-only vendored Threebot modules (see `scripts/sync-threebot.mts` + `MANIFEST.json`).
- `test/` — Node native test suite (`npm test`).

## Run (vertical slice 1)

- Install bridge deps once: `npm --prefix bridge install`
- Start bridge: `node bridge/main.mts` (WS `127.0.0.1:3791`, MCP loopback-only `127.0.0.1:3792`, admin on the Unix socket below)
- Expose WS on tailnet only: `tailscale serve --bg --https=10007 http://127.0.0.1:3791`
- Chat token (read+operate scopes only): `node bridge/cli.mts t3 setup`
- Pair a browser: `node bridge/cli.mts pair --scope browser,chat` (default scope is `browser` only)
- Enable a bot for MCP: `node bridge/cli.mts bots enable <slug>`
- Grant/revoke a scope: `node bridge/cli.mts devices grant <deviceId> chat`
- Check health & security invariants: `node bridge/cli.mts doctor`
- Build the extension: `npm --prefix extension install && npm --prefix extension run build`, then load `extension/dist/` unpacked in Brave
- Run tests: `npm test`

State lives in `$XDG_STATE_HOME/threebot-browser` (fallback `~/.local/state/threebot-browser`, dir `0700`, files `0600`); the admin socket is `$XDG_RUNTIME_DIR/threebot-browser/admin.sock` (`0600`). Override both with `THREEBOT_BROWSER_DATA_DIR` / `THREEBOT_BROWSER_ADMIN_SOCK` (tests do).

## Not in slice 1 (S8–S9 seams)

Side chats, fresh-context new sessions, model picker UI, attachments upload, and the CDP-heavy
actions (`select`/`scroll`/`dialog`, OOPIF). The protocol, policy tables and panel structure
already leave clean seams for them.
