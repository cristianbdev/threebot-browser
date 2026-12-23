# Local setup: Threebot on the same computer

Use this guide when **Threebot and your browser are on the same computer**. You will build the extension once, start the bridge, load the extension in Chrome, Brave or Edge, and connect everything with a one-time code. It takes about 10 minutes.

> **A note on language:** The extension appears automatically in your browser's language — or, with the optional embedded chat (Embed v3), in your Threebot's language. You can change it at any time under **Browser settings** → **Language** (**Auto (Threebot / Browser)** by default). All button and screen names quoted in this guide are the English ones from the extension; the same controls are available in Threebot's 8 official languages (English, Español, Deutsch, Français, 日本語, 한국어, Português (Brasil), 简体中文).

Open a terminal in the project folder — the folder that contains `package.json`, `bridge/` and `extension/`.

## What you need

- **Node.js 22.18 or newer** — check with `node --version`.
- **Threebot running on this computer** — normally reachable at `http://127.0.0.1:3780/`. If Threebot uses another local port, see [Troubleshooting](#troubleshooting).
- **Chrome, Brave or Edge, version 120 or newer.**
- **Optional: ffmpeg** — only if you want bots to record screen clips with `mybrowser_record`. Without it, the other tools still work.

## Step 1 — Build the extension once

In the project folder, run:

```bash
npm --prefix bridge install
npm --prefix extension install
npm --prefix extension run build
```

This installs the bridge dependencies (`playwright-core` and `ws`) and produces the unpacked extension in `extension/dist`. Load that folder later — not `extension/`.

## Step 2 — Start the bridge and copy your connection code

In the same terminal, run:

```bash
npm run bridge
```

Keep this terminal open: the bridge has to stay running. Logs appear here, including a `bridge.started` line that confirms the loopback addresses:

- `http://127.0.0.1:3791/ws` — the browser extension connects here; you never open this in a browser.
- `http://127.0.0.1:3792/mcp` — bots call `mybrowser_*` tools here.

On the very first start — only when no browser is paired yet, and only in an interactive terminal — the bridge prints a one-time code:

```text
Connect this browser with this one-time code (valid 15 min):
tbsetup1.…
Short code (only if Threebot and the browser are on this same computer): ABCDE-FGHJK
```

Copy the **entire `tbsetup1.…` line** (it is long and stays on one line). It contains your Threebot address, bridge address and a single-use code, and it expires in 15 minutes. The short code (10 characters, like `ABCDE-FGHJK`) is only an alternative for local use, and only when the panel detects the bridge on this computer; the full `tbsetup1.…` code always works.

If the bridge runs as a service or in a non-interactive terminal, it does not print a first-run code (by design). Generate one from a second terminal in the project folder:

```bash
npm run pair
```

The first line of the output is the full `tbsetup1.…` code (the last line also shows a shortcut, `npm --prefix … run pair`, so you can run it from any folder next time). `--ttl` accepts `1h`, `24h` or `7d`, and its default is `24h` (pass `npm run pair -- --ttl 1h`). This validity window only limits how long the single-use code can be redeemed (at most 5 tries). Once a browser is paired, it stays paired until you forget or revoke it. Need another code later? Run the same command.

## Step 3 — Load the extension

1. Open `chrome://extensions` (Chrome), `brave://extensions` (Brave) or `edge://extensions` (Edge).
2. Turn on **Developer mode**.
3. Select **Load unpacked** and choose the `extension/dist` folder inside the project.
4. Optional: pin **Threebot Browser** from the extensions menu. Click its icon to open the Side Panel.

If you rebuild the extension later, reload it from its card on the extensions page and reload open Threebot tabs.

## Step 4 — Connect with your code

1. Open the Threebot Browser Side Panel. It opens directly on **Connect your browser** with a single **Connection code** field and checks silently for a local bridge and Threebot in the background. While it looks, it shows **Looking for Threebot on this computer…**. When it finds them, the lead changes to **We found Threebot on this computer. Type the code it shows or paste the connection code.**; otherwise it stays **Paste the connection code from Threebot.**
2. Paste the entire `tbsetup1.…` code (or the local 10-character short code if the panel detected the local bridge) into **Connection code**. The help line under the field says **The bridge on this computer also accepts the short local code.** when a local bridge is detected, or **In the Threebot Browser folder, run npm run pair and paste the code that starts with tbsetup1.** otherwise. The panel shows a preview before you connect:

   ```text
   Threebot: 127.0.0.1:3780
   Bridge: 127.0.0.1:3791
   Expires in 15 min.
   Paste only codes generated on your own server.
   ```

   (Your ports may differ. The short local code shows the same preview without the **Expires in … min.** line.) If the two hosts differ, an extra note appears: **Threebot and the bridge are on different addresses. This is valid if you use, for example, Cloudflare for Threebot and Tailscale for the bridge.** For any remote address (including `*.ts.net`) the panel also shows: **Warning: these hosts are not on this computer; any remote address (including *.ts.net) may belong to someone else. Paste only codes generated on your own server.** Check that the hosts are your machine, then press **Connect**. The button stays disabled until a valid code is entered.

3. No browser permission prompt appears for local loopback addresses (`127.0.0.1` / `localhost`), because the extension already has permission for them. The button shows **Connecting…** while it pairs with the bridge first. Need the command again? Open **Where do I get the code?** to see the `npm run pair` command with a **Copy** button.

4. What you see next depends on your Threebot build:
   - **Standard upstream Threebot (no embedded chat):** the panel shows **Browser connected** — *"This version of Threebot can't open the chat here."* — with the buttons **Open Threebot**, **View MCP data** and **Connect another server**. No approval tab is needed; continue with Step 5.
   - **Threebot with the optional embedded chat (Embed v3):** a Threebot tab opens automatically at `/?pair-browser=1…`, and the panel shows **Step 2 of 2**, **Authorize this browser in Threebot**, a 4-character **Verification code:** and *"In Threebot, compare the code and select Allow."* with **Waiting for authorization…**. In Threebot, check that the code matches and select **Allow**. If the tab did not open, press **Reopen Threebot**. As soon as you allow it, the panel transitions straight into the embedded chat. If you cancel (with **Back**) or the approval expires, the panel shows **Authorization was not completed** with **Try again**.

## Step 5 — Enable your first bot

The full reference is [Enable a bot (no terminal needed)](../README.md#enable-a-bot-no-terminal-needed). The short local version:

- **With embedded chat (Embed v3):** open the bot you want in the Side Panel's Threebot chat. If that bot does not have the browser tool yet, the status bar shows **Enable in `<Bot>`**. Press it to open the **Set up browser for `<Bot>`** guide card, and copy the values into Threebot. If the bot is blocked in this browser, press **Allow** in the status bar first.
- **Without embedded chat (upstream Threebot):** on the **Browser connected** screen press **View MCP data**, enter the bot's slug (for example `your-bot`; lowercase only) in the guide card and press **View MCP data** again. Later, open **Browser settings** (the settings icon at the top right) → **Bot MCP data** and do the same. If the bot is blocked, the card says **This Bot is blocked in this browser.** and offers **Allow and view data**.

In both cases the guide card gives you the same values: **Label** `mybrowser`, **Type** `URL`, **Address** `http://127.0.0.1:3792/mcp` (by default; the card shows the bridge's actual address), **Header** `Authorization` and the **Value** `Bearer …` (shown masked; press **Show** to reveal it, and **Copy** to copy it — its accessible name is **Copy secret value**). The card also shows *"In Threebot, open Settings → Apps for `<Bot>`."* and *"Add mybrowser with this data."* plus the reminder *"This is the server address; it's correct even if you see 127.0.0.1."*

In Threebot, open the bot's **Settings → Apps**, add an MCP server named `mybrowser` of type `URL` with that address and the `Authorization` header value, make sure the server is enabled, and save your changes. Then press **Check** in the guide card (its accessible name is **I added it, check**). The card reports **`<Bot>` is configured.** or **Configured. If `<Bot>` doesn't see the tools, start a new chat.** when it worked; **We haven't found the configuration yet. Check the fields and make sure you saved your changes.** if something is missing; or **Browser is disabled for `<Bot>`** with a **See how to enable it** button. Without embedded chat you may instead see **We couldn't check right now. Try again.** — upstream Threebot does not report MCP state to the extension, so this is expected; test from a new chat instead.

Finish by starting a fresh chat and asking the bot to use its browser, for example: *"Open https://example.com in your own tab group and tell me the page title."* The first time, the bot's tab group appears and Chrome may show its built-in *"Threebot Browser started debugging this browser"* notice — that is normal while a bot is active.

## Clean up or disconnect

- In the panel, open **Browser settings** (the settings icon at the top right) → **Diagnosis and settings**. **Forget linking** forgets the bridge pairing; **Forget in this browser** forgets the Threebot embedded-chat authorization; **Saved permissions (JS and files)** lets you revoke saved permissions.
- On this computer, `node bridge/cli.mts devices list` shows paired browsers, and `node bridge/cli.mts devices revoke <deviceId> browser` revokes browser access for one device shown in that list.
- For the embedded chat, Threebot's **Settings → Remote access → Paired browsers** lets you remove the browser credential too.
- Stop the bridge with `Ctrl+C` in its terminal.

## Troubleshooting

| Symptom | What to check |
|---|---|
| The panel does not find Threebot on this computer | Make sure Threebot is running at `http://127.0.0.1:3780/` (the panel also tries `localhost`). If it uses another address or port, stop the bridge with `Ctrl+C`, start it with `THREEBOT_URL=http://127.0.0.1:<port>/ node bridge/main.mts`, and generate a fresh code. The panel probes again when you return to it, and retries automatically after 2 seconds. |
| The panel does not detect the local bridge | Keep the bridge terminal open and check that `node bridge/main.mts` is still running without errors. Default ports are 3791 (extension bridge) and 3792 (MCP), both loopback-only. Pairing with the full `tbsetup1.…` code does not depend on automatic detection. |
| **This code doesn't look valid. Copy the one that starts with tbsetup1.** | The pasted text is not a complete code. Copy the whole `tbsetup1.…` line again, or use the 10-character short code (`ABCDE-FGHJK`) only if the panel detected the local bridge. If you typed a short code without a local bridge you see **Paste the code that starts with tbsetup1.**; while the panel is still looking it shows **Looking for Threebot on this computer…**. |
| **Check the code and paste the full text** | The code field is empty or incomplete. Paste the full connection code, or use **Where do I get the code?** to copy the `npm run pair` command. |
| **This code no longer works. Generate a new one and try again.** | The code expired, was already used, or ran out of its 5 tries. Generate a fresh one with `npm run pair` (or `node bridge/cli.mts pair --ttl 24h`) and paste it. |
| **Could not connect. Check that Threebot Browser is open on the other computer and try again.** | The bridge is not running or not reachable. Restart `npm run bridge` (or `node bridge/main.mts`), wait for `bridge.started`, generate a fresh code and try again. |
| CLI prints `Cannot reach bridge admin socket ... Is the bridge running?` | The CLI talks to the running bridge through a local admin socket. Start the bridge first, and run the CLI as the same user and terminal session (with the same `XDG_RUNTIME_DIR`, if you set one). |
| Approval page does not appear, or the panel stays on **Waiting for authorization…** | The approval page only exists when Threebot includes the optional embedded chat (Embed v3). With upstream Threebot, **Browser connected** is the expected result. With Embed v3, press **Reopen Threebot**, keep that tab open, check that the 4-character code matches and select **Allow**. If approval expires, use **Try again**. |
| Bot does not see `mybrowser_*` tools | Start a new chat after saving the server. Confirm the bot is not blocked under **Browser settings** → **Blocked bots**, that the `mybrowser` server is enabled and saved in Threebot's **Settings → Apps**, and that the header value includes the full `Bearer ` prefix. With embedded chat, press **Check** in the guide card; without embedded chat, test from a fresh chat. |
| Guide card cannot confirm (**We couldn't check right now. Try again.**) | Without embedded chat (upstream Threebot), the panel cannot read the bot's MCP state, so this is expected. Test from a fresh chat instead. Keep the bridge and the extension on the same version so the MCP guide is available; `npm run doctor` and `node bridge/cli.mts status` can help inspect the setup. |
| Recording is refused or unavailable | `mybrowser_record` needs ffmpeg on the machine running the bridge. Install it (or make sure it is on `PATH` or in the Playwright cache) and restart the bridge. The other tools do not need ffmpeg. |
| **The bridge reports another Threebot address** | The bridge was restarted with a different `THREEBOT_URL`. Choose **Use new address** only if you changed it yourself; otherwise choose **Keep current** and check the bridge. |
| Chrome shows **Threebot Browser started debugging this browser** | That is Chrome's built-in notice while a bot is working in a tab. It is expected. Clicking **Cancel** on that notice ends the task. |
| Missing browser permission | If the panel shows **Missing browser permission for `{origin}`**, press **Authorize access to `{origin}`** and allow it. If the browser refuses, it reports **The browser did not grant access to `{origin}`.** You can also open the extensions page (`chrome://extensions`, `brave://extensions` or `edge://extensions`) → Threebot Browser → details and check its site access. |
| The extension behaves oddly after an update | Reload it in `chrome://extensions` (or `brave://` / `edge://`) and reload open Threebot tabs. |

Still stuck? These commands show the current state:

```bash
node bridge/cli.mts status             # connection state, devices and enabled bots
node bridge/cli.mts devices list       # paired browsers
npm run doctor                         # file permissions, health and the Tailscale Serve :10007 check
```

`doctor` exits non-zero when any check fails. Its `tailscale_serve_10007_tailnet_only` check is for the [remote Tailscale setup](setup-remote.md) and is expected to fail on a local-only machine.
