# threebot-browser

Supervised browser collaboration for Threebot Bots (Chromium MV3 extension + local HP bridge).
Designed as a standalone private repository with a clean integration path into `swk-tools/threebot` (`#497`).

## Layout

- `shared/browser-protocol.mts` — zero-dependency shared protocol (`PROTOCOL_VERSION = 1`), denylist, and sanitization helpers.
- `bridge/core/` — pure state machines (`devices.mts`, `leases.mts` with per-origin approval gate in `act` mode).
- `bridge/adapters/` — replaceable standalone adapters (`ws-server.mts`, loopback-only `mcp-http.mts`, 0600 `store-json.mts`).
- `extension/` — unpacked Chromium MV3 extension (Service Worker + compact 48 px Side Panel control strip + Threebot iframe).
- `test/` — Node native test suite (`npm test`).

## Phase 0 (G1 / G2 / G3)

- Start bridge: `npm run start:phase0` (WS `127.0.0.1:3791`, MCP loopback-only `127.0.0.1:3792`).
- Expose WS on tailnet only: `tailscale serve --bg --https=10007 http://127.0.0.1:3791`
- Check health & security invariants: `node bridge/cli.mts doctor`
- Generate one-time pairing code: `node bridge/cli.mts pair`
- Run tests: `npm test`
