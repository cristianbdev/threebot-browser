# Optional Embed v3 integration

Threebot Browser works with **upstream [Threebot](https://github.com/swk-tools/threebot)** without any server changes. This document describes **Embed v3**, an optional server-side integration that puts the real Threebot chat inside the Side Panel and adds shared tabs and live sync.

> **Honest status:** Embed v3 is a **proof of concept**, not part of upstream Threebot today. You do **not** need it to use Threebot Browser: pairing, all 12 `mybrowser_*` tools, tab-group isolation, the overlay, confirmations, saved permissions and the MCP guide all work with stock upstream Threebot. If you want to try the full Side Panel + shared-tab experience on your own Threebot checkout today (either manually or by asking your coding agent), see **[docs/apply-embed-v3.md](apply-embed-v3.md)** and [`patches/threebot-embed-v3.patch`](../patches/threebot-embed-v3.patch).

## What Embed v3 adds

| Without Embed v3 (upstream Threebot works today) | With Embed v3 (optional) |
|---|---|
| Use Threebot in a normal browser tab. | The real Threebot chat opens inside the Side Panel. |
| Bots work in their own tab groups. | Bots also work in a tab you explicitly share: **Share active tab** in the chat composer, removable chips in the chat, locked to that tab's site. |
| The panel cannot read whether a bot has `mybrowser` registered. | The chat reports bot, MCP status, theme and language live: **Enable in `<Bot>`** appears when needed, and guide-card **Check** can confirm **`<Bot>` is configured.** |
| Extension language follows the browser (`Auto (Threebot / Browser)`). | Extension language follows Threebot's language in Auto mode. |
| You pick the bot in Threebot's tab. | The Side Panel chat keeps its own bot selection, independent from your main Threebot tab. |
| — | Browser approval with a 4-character verification code; the embedded chat is authenticated by a revocable device credential. |

### How you can tell which one you have

After pairing, the panel sends `GET /api/browser-devices/self` to your Threebot address. If the server answers `401` or a JSON `200`, the panel treats it as Embed v3 and opens the browser approval page (`/?pair-browser=1…`) with **Authorize this browser in Threebot**. If the server answers anything else (for example `404`), the panel records `absent` and goes straight to the **Browser connected** screen with *"This version of Threebot can't open the chat here."* The panel re-checks this each time you open it while paired, so upgrading Threebot to an Embed v3-capable build later is picked up without pairing the bridge again; if the browser was already paired, press **Continue authorization in Threebot** on the connection screen to start the approval.

## What happens in the Side Panel

- **Real chat, not a copy.** The Side Panel embeds Threebot's own web app in an iframe at `/?embed=sidepanel`. There is no separate chat frontend to maintain, so Markdown, attachments, model pickers, approvals and settings stay exactly as Threebot provides them.
- **Browser approval with a 4-character code.** After the bridge pairing succeeds, the panel opens a Threebot tab at `/?pair-browser=1#ext=<extension-id>&n=<nonce>&c=<code>` and shows **Step 2 of 2**, **Authorize this browser in Threebot**, **Verification code:** and **Waiting for authorization…**. In Threebot you compare the code and select **Allow**. A new attempt supersedes an older pending one; a pending attempt expires after 10 minutes; you can cancel from the panel (**Back**) or reopen the tab with **Reopen Threebot**.
  - On `127.0.0.1` / `localhost` and `*.ts.net` addresses, the approval tab hands the credential directly to the extension through Chrome's externally connectable messaging, and the panel opens the embedded chat.
  - On a custom HTTPS domain outside `*.ts.net`, the approval page cannot message the extension directly. After **Allow**, Threebot shows a one-time token starting with `tbpair1.…`; select **Copy token**, open **Use your own domain? Paste manual token** in the panel, paste it into **One-time token (tbpair1.…)**, and press **Complete authorization**. The token is tied to the current pending attempt and origin.
- **Live context from the chat.** Threebot sends the active bot, thread, MCP state, locale and theme to the panel. If Threebot sends a non-canonical bot slug (uppercase or invalid characters), the panel discards the bot identity rather than trusting it. Theme colors are applied only when they are short, valid CSS colors; the last theme is cached so reopening the Side Panel does not flash light/dark.
- **Share active tab.** The chat composer gets a **Share active tab** action for the current tab. The request carries the tab id, its current origin and an idempotency key; the extension checks that the click was a real user gesture, the bot is allowed, the tab is still the active tab of the panel's window and its origin still matches, then creates a shared task and answers with a result. A shared tab becomes a chip in the chat, is pinned to `(tabId, origin)`, and is never closed by the task — ending or removing it only releases the tab. Navigating to another origin ends the task. Sharing the same bot, tab and origin again reuses the live shared task.
- **MCP state in the panel.** With live context the status bar shows **Enable in `<Bot>`** when the selected bot has no browser server yet, **Allow** when the bot is blocked in this browser, or the configured/enabled summary. Inside the guide card, **Check** reads the live MCP state (`registered`, `disabled`, `missing` or `unknown`) instead of returning the upstream unknown result, and the secret is cleared as soon as Threebot confirms `mybrowser` is registered.

## Minimal protocol reference

This is the smallest contract the extension expects from an Embed v3-capable Threebot. Everything else stays Threebot's own business.

### Route and probe

- **Embedded layout:** `GET /?embed=sidepanel` — the Side Panel loads this in an iframe from the exact Threebot origin.
- **Capability probe:** `GET /api/browser-devices/self` — sent with `credentials: "omit"`, `cache: "no-store"`, 4-second timeout. `401` or a valid JSON `200` means Embed v3 is present; anything else means upstream/absent.
- **Approval page:** `/?pair-browser=1#ext=<extension-id>&n=<nonce>&c=<4-character-code>` — opened in a normal Threebot tab. The fragment is not sent to the server. The 4-character code uses unambiguous characters (`ABCDEFGHJKLMNPQRSTUVWXYZ23456789`).
- **Credential delivery (`127.0.0.1` / `localhost` and `*.ts.net` only):** the approval page sends this message to the extension through `chrome.runtime.sendMessage(extensionId, …)` / externally connectable messaging; the extension validates the sender origin, the pending attempt and nonce, and the credential shape before accepting it:

  ```json
  {
    "v": 1,
    "type": "threebot:device-credential",
    "nonce": "<nonce from the approval URL>",
    "deviceId": "<16 lowercase hex characters>",
    "credential": "tbd1.<16 lowercase hex>.<43 base64url characters>"
  }
  ```

  A new credential is `tbd1.` + the 16-hex device id + `.` + a 43-character base64url secret. The extension holds it only in its service worker and extension storage; it is never exposed to the panel or the embedded page.

### `postMessage` contract: iframe ↔ extension

Every message uses a `{ "v": 1, "type": "<name>", … }` envelope, is capped at **16 KiB**, is sent with the **exact Threebot origin** as `targetOrigin` (never `*`), and is accepted only when `event.origin` is that origin and `event.source` is the iframe's `contentWindow`. Each direction has a **closed list of four types**; anything else is ignored.

**Threebot → extension (`threebot:*`):**

| Type | Fields | Meaning |
|---|---|---|
| `threebot:ready` | `appVersion?`, `protocol?` | Iframe is ready. The panel sends current active-tab and task state. |
| `threebot:context` | `bot: {slug, name, color, avatarUrl?} \| null`, `threadId: string \| null`, `mcp: "registered" \| "disabled" \| "missing" \| "unknown"`, `locale?`, `theme?` | Live chat state. `bot.slug` must be canonical lowercase or the bot is treated as `null`. `locale` is at most 16 characters. `theme` is `{ dark: boolean, bg?, elevated?, card?, fg?, muted?, border?, borderStrong?, danger?, success? }` with safe CSS colors only. |
| `threebot:share-request` | `id`, `bot`, `threadId: string \| null`, `tabId`, `expectedOrigin`, `clientMessageId` | The user pressed **Share active tab** for this bot and thread. The panel answers with `ext:share-result` with the same `id`. |
| `threebot:share-cancel` | `taskId` | Stop sharing that task. The panel ends it and releases the tab without closing it. |

**Extension → Threebot (`ext:*`):**

| Type | Fields | Meaning |
|---|---|---|
| `ext:hello` | `extensionVersion`, `protocol` | Sent on iframe load and retried briefly (12 attempts, 750 ms apart) until `threebot:context` arrives. |
| `ext:activeTab` | `tabId` (`-1` if unavailable), `origin`, `host`, `titleUntrusted`, `shareable: boolean`, `reason?` (`not_http` \| `blocked` \| `bot_not_enabled` \| `bridge_offline`) | Current active tab of the panel's window, refreshed on `threebot:ready`, on state changes, and every 2.5 seconds. |
| `ext:tasks` | `tasks: [{ taskId, bot, kind, host, state }]` | Current live tasks, sent on changes and on `threebot:ready`. |
| `ext:share-result` | `id`, `ok`, `taskId?`, `origin?`, `error?`, `currentOrigin?` | Result of a `threebot:share-request`. Errors include `no_gesture`, `invalid_arguments`, `bot_not_enabled`, `tab_changed`, `url_blocked`, `origin_changed`, `tab_busy` and `bridge_offline`; `currentOrigin` may accompany `origin_changed`. |

Tasks created by sharing are `kind: "shared"` and pinned to the tab and origin at share time. The bot cannot open new tabs in a shared task (`origin_locked`); a bot's own tasks keep using separate tab groups.

## Security model: browser cookies and DNR

- **Cookies stay in the browser.** Threebot's normal web session stays cookie-based in your normal Threebot tabs. The extension never reads, exports, copies or syncs Threebot cookies, and it does not sideload them into the panel.
- **The panel uses a revocable device credential.** The `tbd1.…` credential is bound to the exact Threebot origin that issued it. For the panel and iframe, the extension injects it as the `X-Threebot-Device` request header only through session `declarativeNetRequest` rules (two rules cover the HTTP(S) origin and its WebSocket twin) and only for requests whose domain and initiator are both the Threebot host. The service worker also sends the same header on one direct request — fetching the active bot's avatar — after checking that the resolved URL and the issuing credential origin both match the Threebot origin. The credential is never visible to page script, panel React state, or messages sent to the iframe.
- **Scoped by surface.** The DNR rules apply to tab id `TAB_ID_NONE` (requests from the Side Panel context, not a normal browsing tab). If the browser opens the extension as its own tab (Opera, Vivaldi, Arc best effort), that exact extension tab id is added. Only if you explicitly tick **Compatibility mode: authenticate all Threebot tabs in this profile** does the rule drop the tab restriction and accept the profile-wide risk described in its warning: any Threebot tab in that profile would then be authenticated with the device credential.
- **Fail closed on origin changes.** Changing the Threebot address clears the credential, removes the DNR rules and cancels any pending approval before a new address is accepted. If host permission for Threebot is missing, or the credential origin does not match the current Threebot origin, no DNR rule is installed. DNR rules are session rules, so they die with the browser and are reinstalled on wake only while a valid credential exists.
- **Revocable from both sides.** **Forget in this browser** in **Browser settings** → **Diagnosis and settings** removes the local credential and rule; Threebot's **Settings → Remote access → Paired browsers** can revoke the device on the server. The approval attempt expires after 10 minutes; only a message from the expected Threebot origin with the pending attempt's nonce and a well-formed credential matching its `deviceId` can approve it.
- **MCP secrets stay separate.** The panel requests a bot's MCP configuration from the bridge only on an explicit click in the panel, never from the embedded page. The secret is held only in panel memory, masked until **Show**, re-masked after 30 seconds or when the panel is hidden, and cleared after 10 minutes or as soon as live context reports `mybrowser` registered. It is never persisted, logged or sent to the iframe.

## What a compatible Threebot server needs

A Threebot build that wants to offer Embed v3 needs to provide:

1. An embedded layout for `/?embed=sidepanel` that posts `threebot:ready`, `threebot:context`, `threebot:share-request` and `threebot:share-cancel` to the parent window, and listens for the four `ext:*` messages from it — strictly checking the extension origin and never using `*` as a target.
2. The `/api/browser-devices` endpoints for the capability probe, the approval page, revocable device credentials (`tbd1.…`) accepted as `X-Threebot-Device`, and device revocation under **Settings → Remote access → Paired browsers**.
3. The approval page for `/?pair-browser=1…`, including the one-time `tbpair1.…` manual token flow for custom HTTPS domains outside `*.ts.net`.

Until such a server build is part of upstream Threebot, keep using Threebot Browser in its upstream mode: everything works, and only the Side Panel chat, shared tabs and live sync are absent.
