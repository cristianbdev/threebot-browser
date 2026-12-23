# Remote setup: Threebot on another server

Use this guide when **Threebot runs on another machine** — a home server, VPS or another PC — and you open it from your browser. The bridge runs next to Threebot on the server; your browser reaches it over a private HTTPS/WSS address. [Tailscale Serve](#recommended-tailscale-serve-on-port-10007) is the recommended way to do that; an HTTPS reverse proxy you control also works.

You will need a terminal on the server and the browser computer. It takes about 15 minutes.

- **Server** runs Threebot, the Threebot Browser Bridge and the bots that use `mybrowser_*`.
- **Browser computer** runs Chrome, Brave or Edge with the Threebot Browser extension.
- The MCP address stays on the server's loopback (`http://127.0.0.1:3792/mcp`); bots on the server call it there. **Never expose ports 3791 or 3792 directly to the internet.**

> **A note on language:** The extension appears automatically in your browser's language — or, with the optional embedded chat (Embed v3), in your Threebot's language. You can change it at any time under **Browser settings** → **Language** (**Auto (Threebot / Browser)** by default). All button and screen names quoted in this guide are the English ones from the extension; the same controls are available in Threebot's 8 official languages (English, Español, Deutsch, Français, 日本語, 한국어, Português (Brasil), 简体中文).

## What you need

- **Threebot on the server reachable over HTTPS** at an address you can open from your browser, for example `https://your-server.ts.net/` or `https://your-server.ts.net:10005/`. The address must be served at the root (`https://host/` with no path); that is the standard setup.
- **Node.js 22.18 or newer on the server**, and the project folder — the folder containing `package.json`, `bridge/` and `extension/`.
- **Chrome, Brave or Edge 120 or newer on the browser computer.**
- For the recommended setup, **Tailscale on both machines**, connected to the same tailnet. Or an HTTPS reverse proxy you control in front of the bridge.
- **Optional: ffmpeg on the server** — only for `mybrowser_record` clips. Without it, the other tools still work.

## Step 1 — Build the bridge and the extension

On the server, in the project folder:

```bash
npm --prefix bridge install
npm --prefix extension install
npm --prefix extension run build
```

This installs the bridge dependencies and produces the unpacked extension in `extension/dist`. Copy that whole `extension/dist` folder to the browser computer when you reach Step 5 (or build the extension there instead, if you have Node.js on that computer).

## Step 2 — Expose the bridge privately

### Recommended: Tailscale Serve on port 10007

On the server:

```bash
tailscale serve --bg --https=10007 http://127.0.0.1:3791
```

This publishes the bridge at `https://your-server.ts.net:10007/` **only inside your tailnet**. Your browser's WebSocket address is therefore:

```text
wss://your-server.ts.net:10007/ws
```

Check the result with:

```bash
tailscale serve status
```

It should list the `:10007` mapping and say `(tailnet only)`. Do **not** use `tailscale funnel` for the bridge: Funnel would publish it to the public internet. `npm run doctor` checks for `:10007 (tailnet only)` and fails if it sees `:10007 (Funnel on)`.

### Alternative: your own HTTPS reverse proxy

If you already terminate TLS for a domain you control (for example with Caddy, Nginx or Cloudflare Tunnel), forward `https://your-domain/ws` to `http://127.0.0.1:3791` over WebSocket, keeping the `/ws` path. Your browser's WebSocket address is then:

```text
wss://your-domain/ws
```

Keep the proxy private or behind authentication: anyone who can reach the bridge WebSocket and has a redeemable pairing code can pair a browser. A custom HTTPS domain outside `*.ts.net` works, but the optional embedded-chat approval needs the one-time manual token described in Step 5.

## Step 3 — Start the bridge with your public addresses

On the server, in the project folder:

```bash
THREEBOT_URL=https://your-server.ts.net:10005/ \
THREEBOT_BROWSER_PUBLIC_WSS_URL=wss://your-server.ts.net:10007/ws \
node bridge/main.mts
```

Replace both values with your real addresses:

- **`THREEBOT_URL`** — the HTTPS address you use to open Threebot from your browser, with a trailing slash. Include the port if you use one (`https://your-server.ts.net:10005/`), or omit it when Threebot is served on 443 (`https://your-server.ts.net/`).
- **`THREEBOT_BROWSER_PUBLIC_WSS_URL`** — the public `wss://` address of the bridge, ending in `/ws`. With Tailscale Serve on 10007 proxying to 3791, it is `wss://your-server.ts.net:10007/ws`.

Keep the process running: the bridge has to stay up for the browser to work. If you run the bridge as a service (for example with systemd), set both variables in the service environment — not only in your shell — and restart the bridge. `npm run pair` reads the URLs from the running bridge, so you do not need the variables in the terminal where you run the CLI.

On Windows, use PowerShell syntax for environment variables or set them in the service configuration.

If the configuration is inconsistent — for example, a remote `THREEBOT_BROWSER_PUBLIC_WSS_URL` with `THREEBOT_URL` still pointing at `http://127.0.0.1:3780/` — the bridge refuses to create a connection code. `npm run pair` prints:

```text
No connection code: THREEBOT_BROWSER_PUBLIC_WSS_URL is remote but THREEBOT_URL points to loopback. Configure THREEBOT_URL with the public address of your Threebot (for example https://your-server.ts.net:10005/).
```

Fix `THREEBOT_URL`, restart the bridge and generate the code again.

The first interactive start with no paired browsers also prints a 15-minute `tbsetup1.…` code built from these two URLs. When the bridge runs as a service (no terminal), generate codes on demand as shown next.

## Step 4 — Generate a connection code

On the server, in the project folder:

```bash
npm run pair
```

The output looks like this:

```text
tbsetup1.…
Short code (only if Threebot and the browser are on this same computer): ABCDE-FGHJK
Bridge URL: wss://your-server.ts.net:10007/ws
Threebot URL: https://your-server.ts.net:10005/
Scopes: browser
One-time code (redeem within 24h; max 5 tries). The TTL is only the window to redeem this code once. After pairing, the device stays paired until revoked.
```

Copy the first line — the whole `tbsetup1.…` code. Ignore the short local code for a remote setup: it only works when Threebot and the browser are on the same computer. (The CLI also prints a shortcut for running `pair` from any folder next time.)

`--ttl` accepts `1h`, `24h` or `7d`; the default is `24h` (pass `npm run pair -- --ttl 1h`). The code is single-use, has at most 5 tries, and the TTL only limits how long you have to redeem it. Once paired, the browser stays paired until you revoke it.

## Step 5 — Connect from your browser

1. On the browser computer, open `chrome://extensions` (Chrome), `brave://extensions` (Brave) or `edge://extensions` (Edge), turn on **Developer mode**, select **Load unpacked** and choose the `extension/dist` folder you copied from the server. Pin **Threebot Browser** and click its icon to open the Side Panel.
2. The Side Panel opens directly on **Connect your browser** with a single **Connection code** field (no URLs or WebSocket addresses needed). Paste the full `tbsetup1.…` code from Step 4. Check the preview:
   - **Threebot:** shows your Threebot host (for example `your-server.ts.net:10005`) and **Bridge:** shows your bridge host (for example `your-server.ts.net:10007`), with an expiry such as **Expires in 1440 min.** and the reminder **Paste only codes generated on your own server.**
   - Because the two hosts differ, the panel also shows **Threebot and the bridge are on different addresses. This is valid if you use, for example, Cloudflare for Threebot and Tailscale for the bridge.** For remote addresses it also shows: **Warning: these hosts are not on this computer; any remote address (including *.ts.net) may belong to someone else. Paste only codes generated on your own server.**
   - Confirm that both hosts belong to your own server, then continue.
3. Press **Connect**. Your browser now asks for permission to access the Threebot site and its WebSocket (for example `https://your-server.ts.net:10005` and `wss://…`). Accept the browser permission prompt. If you decline, nothing is paired: the panel shows **Allow access to Threebot to continue. You can try again.**, and you can press **Connect** again when ready. You can also open the extensions page (`chrome://extensions`, `brave://extensions` or `edge://extensions`) → Threebot Browser → details and check its site access for the Threebot address.
4. What happens next depends on your Threebot build:
   - **Standard upstream Threebot (no embedded chat):** the panel shows **Browser connected** — *"This version of Threebot can't open the chat here."* — with the buttons **Open Threebot**, **View MCP data** and **Connect another server**. No approval tab is needed; go to Step 6.
   - **Threebot with the optional embedded chat (Embed v3):** a Threebot tab opens automatically and the panel shows **Step 2 of 2**, **Authorize this browser in Threebot**, a 4-character **Verification code:** and *"In Threebot, compare the code and select Allow."* with **Waiting for authorization…**. Check that the code in Threebot matches and select **Allow**. If the tab did not open or was closed, press **Reopen Threebot** in the panel.
     - On `*.ts.net` addresses (and `127.0.0.1` / `localhost`), the approval tab hands the browser credential to the extension automatically, and the panel transitions straight into the embedded chat.
     - On a custom HTTPS domain outside `*.ts.net` (for example `https://threebot.example.com`), the approval tab cannot message the extension directly. After you select **Allow**, it shows a one-time token starting with `tbpair1.`. Select **Copy token**, return to the Side Panel, open **Use your own domain? Paste manual token**, paste it into **One-time token (tbpair1.…)**, and press **Complete authorization**.

## Step 6 — Enable your first bot

The full reference is [Enable a bot (no terminal needed)](../README.md#enable-a-bot-no-terminal-needed). In the remote setup, the values are the same as in the local setup — with one important detail: **the MCP URL is the server's loopback address**.

- **With embedded chat (Embed v3):** open the bot in the Side Panel's Threebot chat. If the bot does not have the browser tool yet, the status bar shows **Enable in `<Bot>`**; press it to open the **Set up browser for `<Bot>`** guide card and copy the values. If the bot is blocked in this browser, press **Allow** in the status bar first.
- **Without embedded chat (upstream Threebot):** on the **Browser connected** screen press **View MCP data**, enter the bot's slug (for example `your-bot`; lowercase only) in the guide card and press **View MCP data** again. Later, open **Browser settings** (the settings icon at the top right) → **Bot MCP data** and do the same. If the bot is blocked, the card says **This Bot is blocked in this browser.** and offers **Allow and view data**.

The guide card shows **Label** `mybrowser`, **Type** `URL`, **Address** `http://127.0.0.1:3792/mcp` (by default; the card shows the bridge's actual address), **Header** `Authorization` and the **Value** `Bearer …` (masked; press **Show** to reveal it, and **Copy** to copy it — its accessible name is **Copy secret value**). The panel reminds you: *"This is the server address; it's correct even if you see 127.0.0.1."* Enter these values in Threebot **running on the server**, under the bot's **Settings → Apps**, make sure the server is enabled, and save your changes. A bot running on a different machine cannot reach the server's loopback MCP port, and port 3792 must not be exposed.

Press **Check** in the guide card. With embedded chat it can confirm **`<Bot>` is configured.** or **Configured. If `<Bot>` doesn't see the tools, start a new chat.**; otherwise you may see **We haven't found the configuration yet. Check the fields and make sure you saved your changes.** or **Browser is disabled for `<Bot>`** with **See how to enable it**. Without embedded chat, **We couldn't check right now. Try again.** is expected because upstream Threebot does not report MCP state to the extension; test from a new chat instead.

Then start a fresh chat and ask the bot to use its browser, for example: *"Open https://example.com in your own tab group and tell me the page title."* Chrome may show its built-in *"Threebot Browser started debugging this browser"* notice while the bot works; that is expected.

## Clean up or disconnect

- In the panel, open **Browser settings** (the settings icon at the top right) → **Diagnosis and settings**. **Forget linking** forgets the bridge pairing; **Forget in this browser** forgets the embedded-chat authorization; **Saved permissions (JS and files)** lets you revoke saved permissions.
- On the server, `node bridge/cli.mts devices list` shows paired browsers, and `node bridge/cli.mts devices revoke <deviceId> browser` revokes browser access for one device shown in that list.
- For the embedded chat, Threebot's **Settings → Remote access → Paired browsers** removes the browser credential.
- Stopping the bridge (`Ctrl+C` or your service manager) disconnects all browsers; restart it and they reconnect with their existing pairing.
- If you exposed the bridge with Tailscale Serve, remove that configuration with Tailscale when you no longer need it.

## Troubleshooting

| Symptom | What to check |
|---|---|
| `pair` prints **No connection code: THREEBOT_BROWSER_PUBLIC_WSS_URL is remote but THREEBOT_URL points to loopback** | `THREEBOT_URL` is missing or still `http://127.0.0.1:3780/`. Set it to the public HTTPS address of Threebot on the bridge process (not only in another shell), restart the bridge and run `npm run pair` again. |
| `pair` prints another `No connection code: …` | The URLs must be valid: Threebot `https://host[:port]/` at the root path with no query or hash; bridge `wss://host[:port]/ws` with exactly the `/ws` path. Fix the variables and restart the bridge. |
| **Could not connect. Check that Threebot Browser is open on the other computer and try again.** | Check, in order: the bridge is running on the server; the panel's code has not expired or been used; `THREEBOT_BROWSER_PUBLIC_WSS_URL` matches a reachable address including port `10007` and path `/ws`; `tailscale serve status` on the server shows `:10007` → `http://127.0.0.1:3791` with `(tailnet only)`; Tailscale is connected on both machines; a reverse proxy forwards WebSockets on `/ws`. `node bridge/cli.mts status` on the server shows `connectedDevices` once a browser connects. Generate a fresh code and try again. |
| Code rejected as **This code no longer works. Generate a new one and try again.** or **This code doesn't look valid. Copy the one that starts with tbsetup1.** | Copy the first line of `npm run pair` output (the whole `tbsetup1.…` code). Codes expire, are single-use and allow at most 5 tries; generate a fresh one. Do not use the short local code for remote setup. If the panel says **Check the code and paste the full text**, the pasted text is incomplete. |
| Browser permission was denied, or **Allow access to Threebot to continue. You can try again.** | Press **Connect** again and allow access to the Threebot origin (and its `wss://` address) when prompted. If the browser never prompts, open the extensions page (`chrome://extensions`, `brave://extensions` or `edge://extensions`) → Threebot Browser → details and check its site access for the Threebot address. |
| No approval tab appears, or the panel stays on **Waiting for authorization…** | Standard upstream Threebot has no embedded chat, so **Browser connected** is the expected result and no approval is needed. If your Threebot includes Embed v3, press **Reopen Threebot**, keep the tab open, make sure you are signed in to Threebot in that browser, check the 4-character code and select **Allow**. If the attempt expires, press **Try again**. |
| Custom HTTPS domain: token rejected (**Could not validate the manual token.** or **The token does not match the current approval session.**) | Use the entire `tbpair1.…` token from the Threebot approval tab (**Copy token**). Keep the panel and the tab open in the same browser profile. If the session changed, press **Reopen Threebot** in the panel, approve again and paste the new token under **Use your own domain? Paste manual token** → **Complete authorization**. |
| Bot does not see `mybrowser_*` tools | Start a new chat after saving. Confirm the bot is not blocked under **Browser settings** → **Blocked bots**, the `mybrowser` server is enabled and saved in Threebot's **Settings → Apps** on the server, and the header value includes the full `Bearer ` prefix. Confirm **Address** is `http://127.0.0.1:3792/mcp` by default on the **server** — it is loopback there, not the public Threebot URL, and not reachable from another machine. With embedded chat, press **Check** in the guide card. |
| Guide card cannot confirm (**We couldn't check right now. Try again.**) | Without embedded chat (upstream Threebot), the panel cannot read the bot's MCP state, so this is expected. Test from a fresh chat. Keep the bridge and the extension on the same version. |
| Recording is refused or unavailable | `mybrowser_record` needs ffmpeg **on the server** (the bridge runs it there). Install it on the server and restart the bridge. The other tools do not need ffmpeg. |
| **The bridge reports another Threebot address** | The bridge was restarted with a different `THREEBOT_URL`. Choose **Use new address** only if you changed it yourself; otherwise choose **Keep current** and check the server's bridge configuration. |
| Chrome shows **Threebot Browser started debugging this browser** | That is Chrome's built-in notice while a bot is working in a tab. It is expected. Clicking **Cancel** on that notice ends the task. |
| Missing browser permission | If the panel shows **Missing browser permission for `{origin}`**, press **Authorize access to `{origin}`** and allow it. If the browser refuses, it reports **The browser did not grant access to `{origin}`.** You can also open the extensions page (`chrome://extensions`, `brave://extensions` or `edge://extensions`) → Threebot Browser → details and check its site access. |
| Extension behaves oddly after an update | Reload it in `chrome://extensions` (or `brave://` / `edge://`) and reload open Threebot tabs. If you copied `extension/dist`, copy the complete folder again after rebuilding on the server. |

Useful commands on the server:

```bash
tailscale serve status                 # expect :10007 -> http://127.0.0.1:3791 (tailnet only)
node bridge/cli.mts status             # connection state, devices and enabled bots
node bridge/cli.mts devices list       # paired browsers
npm run doctor                         # socket/data permissions + Tailscale Serve :10007 check
```

`doctor` exits non-zero when any check fails. Its `tailscale_serve_10007_tailnet_only` check expects Tailscale Serve on port 10007 and not Funnel; if you use your own reverse proxy instead of Tailscale Serve, that check will fail while the rest can still be healthy.
