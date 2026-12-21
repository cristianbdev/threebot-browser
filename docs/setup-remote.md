# Remote setup: Threebot on another server

Use this guide when **Threebot runs on another machine** — a home server, VPS or another PC — and you open it from your browser. The bridge runs next to Threebot on the server; your browser reaches it over a private HTTPS/WSS address. [Tailscale Serve](#step-2--expose-the-bridge-privately) is the recommended way to do that; an HTTPS reverse proxy you control also works.

You will need a terminal on the server and the browser computer. It takes about 15 minutes.

- **Server** runs Threebot, the Threebot Browser Bridge and the bots that use `mybrowser_*`.
- **Browser computer** runs Chrome, Brave or Edge with the Threebot Browser extension.
- The MCP address stays on the server's loopback (`http://127.0.0.1:3792/mcp`); bots on the server call it there. Never expose ports 3791 or 3792 directly to the internet.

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

It should list the `:10007` mapping and say `(tailnet only)`. Do **not** use `tailscale funnel` for the bridge: Funnel would publish it to the public internet. `node bridge/cli.mts doctor` checks for `:10007 (tailnet only)` and fails if it sees `:10007 (Funnel on)`.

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

Keep the process running: the bridge has to stay up for the browser to work. If you run the bridge as a service (for example with systemd), set both variables in the service environment — not only in your shell — and restart the bridge. `node bridge/cli.mts pair` reads the URLs from the running bridge, so you do not need the variables in the terminal where you run the CLI.

On Windows, use PowerShell syntax for environment variables or set them in the service configuration.

If the configuration is inconsistent — for example, a remote `THREEBOT_BROWSER_PUBLIC_WSS_URL` with `THREEBOT_URL` still pointing at `http://127.0.0.1:3780/` — the bridge refuses to create a connection code. `pair` prints:

```text
No connection code: THREEBOT_BROWSER_PUBLIC_WSS_URL is remote but THREEBOT_URL points to loopback. Configure THREEBOT_URL with the public address of your Threebot (for example https://your-server.ts.net:10005/).
```

Fix `THREEBOT_URL`, restart the bridge and generate the code again.

The first interactive start with no paired browsers also prints a 15-minute `tbsetup1.…` code built from these two URLs. When the bridge runs as a service (no terminal), generate codes on demand as shown next.

## Step 4 — Generate a connection code

On the server, in the project folder:

```bash
node bridge/cli.mts pair --ttl 24h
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

Copy the first line — the whole `tbsetup1.…` code. Ignore the short local code for a remote setup: it only works when Threebot and the browser are on the same computer.

`--ttl` accepts `1h`, `24h` or `7d`; the default is `24h`. The code is single-use, has at most 5 tries, and the TTL only limits how long you have to redeem it. Once paired, the browser stays paired until you revoke it.

## Step 5 — Connect from your browser

1. On the browser computer, open `chrome://extensions` (Chrome), `brave://extensions` (Brave) or `edge://extensions` (Edge), turn on **Developer mode**, select **Load unpacked** and choose the `extension/dist` folder you copied from the server. Pin **Threebot Browser** and click its icon to open the Side Panel.
2. On **Paso 1 de 2 · ¿Dónde usas Threebot?**, you can choose **En otro servidor** (*On another server*) or go straight to **Ya tengo un código de conexión** (*I already have a connection code*). The code route works with every Threebot build; use it unless you are pre-authorizing the optional embedded chat.
   - **En otro servidor** asks **¿Cuál es la dirección de Threebot?** Enter the same `https://…/` address as `THREEBOT_URL` (for example `https://your-server.ts.net:10005/`). **Continuar en Threebot** requests the browser permission and starts the embedded-chat approval (Embed v3 only); **Opciones avanzadas** has a **Dirección del control del navegador** field if you need to type the bridge's `wss://…/ws` address. With standard upstream Threebot (no embedded chat), skip **Continuar en Threebot**.
   - Choose **Ya tengo un código de conexión** to reach **Paso 2 de 2 · Activa el control del navegador**.
3. Paste the full `tbsetup1.…` code into **Código de conexión** (*Connection code*). Check the preview:
   - **Threebot** shows your Threebot host (for example `your-server.ts.net:10005`) and **Puente** shows your bridge host (for example `your-server.ts.net:10007`), with an expiry and the reminder *"Pega solo códigos generados en tu propio servidor."*
   - The panel may also show warnings: *"Threebot y el puente están en direcciones distintas…"* (different addresses) and a stronger reminder to paste only codes generated on your own server. In the standard remote setup these can appear because Threebot and the bridge use different ports (for example `:10005` and `:10007`), and on custom HTTPS domains outside `*.ts.net`. Confirm that both hosts are your own server, then continue.
4. Press **Activar control** (*Enable browser control*). Your browser now asks for permission to access the Threebot site and its WebSocket (for example `https://your-server.ts.net:10005` and `wss://…`). Accept the browser permission prompt (allow access to the Threebot site). If you decline, the panel says *"Permite el acceso a Threebot para continuar. Puedes volver a intentarlo."* and nothing is paired; press **Activar control** again when you are ready. If no prompt appears, check the extension's site access in the browser's extensions page.
5. What happens next depends on your Threebot build:
   - **Standard upstream Threebot (no embedded chat):** the panel shows **Navegador conectado** — *"Tu Threebot no tiene chat integrado; el navegador está conectado y listo para MCP."* No approval tab is needed; go to Step 6.
   - **Threebot with the optional embedded chat (Embed v3):** a Threebot tab opens automatically and the panel shows a 4-character verification code. Check that the code in Threebot matches and select **Allow** (Spanish: **Permitir**). If the tab did not open or was closed, press **Volver a abrir Threebot** in the panel.
     - On `*.ts.net` addresses (and loopback), the approval tab hands the browser credential to the extension automatically, and the panel opens the embedded chat.
     - On a custom HTTPS domain outside `*.ts.net` (for example `https://threebot.example.com`), the approval tab cannot message the extension directly. After you select **Allow**, it shows a one-time token starting with `tbpair1.`. Select **Copy token** (or select the whole token), return to the Side Panel, open **¿Dominio propio? Pegar token manual** (*Custom domain? Paste manual token*), paste it into **Token de un solo uso (tbpair1.…)**, and press **Completar autorización**. Keep the panel and the approval tab open while you do this; the token belongs to this approval session and is not stored.

## Step 6 — Enable your first bot

The full reference is [Enabling a Bot](../README.md#enabling-a-bot-no-terminal-needed-per-bot). In the remote setup, the values are the same as in the local setup — with one important detail: **the MCP URL is the server's loopback address**.

- **With embedded chat (Embed v3):** open the bot in the Side Panel's Threebot chat. If the bot does not have the browser tool yet, the status bar shows **Activar en `<Bot>`** (*Enable for `<Bot>`*); press it to open the guide card and copy the values.
- **Without embedded chat (upstream Threebot):** on the **Navegador conectado** screen press **Ver datos MCP de un Bot**. Later, open **Ajustes del navegador** (the sliders icon) → **Datos MCP del Bot**. In both cases, enter the bot's slug (for example `your-bot`) and press **Ver datos MCP**.

The panel shows **Name** `mybrowser`, **Server type** `URL`, **URL** `http://127.0.0.1:3792/mcp` (by default; the card shows the bridge's actual address), and the **Authorization** header value `Bearer …` (masked; **Copiar valor secreto** copies it in full). The panel reminds you: *"Esta dirección es la del servidor, es correcta aunque veas 127.0.0.1."* Enter these values in Threebot **running on the server**, in the bot's MCP settings (**Ajustes del bot → MCP Servers**), and save with **Verify & save**. A bot running on a different machine cannot reach the server's loopback MCP port, and port 3792 must not be exposed.

Then start a fresh chat and ask the bot to use its browser, for example: *"Open https://example.com in your own tab group and tell me the page title."* Chrome may show its built-in *"Threebot Browser started debugging this browser"* notice while the bot works; that is expected.

## Clean up or disconnect

- In the panel, open **Ajustes del navegador** (the sliders icon) → **Diagnóstico y ajustes** (*Diagnostics and settings*). **Olvidar vinculación** forgets the bridge pairing; **Olvidar en este navegador** forgets the embedded-chat authorization; **Permisos guardados (JS y archivos)** lets you revoke saved grants.
- On the server, `node bridge/cli.mts devices list` shows paired browsers, and `node bridge/cli.mts devices revoke <deviceId> browser` revokes one.
- For the embedded chat, Threebot's **Settings → Remote access → Paired browsers** (Spanish: **Ajustes → Acceso remoto → Navegadores emparejados**) removes the browser credential.
- Stopping the bridge (`Ctrl+C` or your service manager) disconnects all browsers; restart it and they reconnect with their existing pairing.
- If you exposed the bridge with Tailscale Serve, remove that configuration with Tailscale when you no longer need it.

## Troubleshooting

| Symptom | What to check |
|---|---|
| `pair` prints **No connection code: THREEBOT_BROWSER_PUBLIC_WSS_URL is remote but THREEBOT_URL points to loopback** | `THREEBOT_URL` is missing or still `http://127.0.0.1:3780/`. Set it to the public HTTPS address of Threebot on the bridge process (not only in another shell), restart the bridge and run `pair` again. |
| `pair` prints another `No connection code: …` | The URLs must be valid: Threebot `https://host[:port]/` at the root path with no query or hash; bridge `wss://host[:port]/ws` with exactly the `/ws` path. Fix the variables and restart the bridge. |
| **No pudimos conectar. Comprueba que el servidor esté encendido y vuelve a intentarlo** | Check, in order: the bridge is running on the server; the panel's code has not expired or been used; `THREEBOT_BROWSER_PUBLIC_WSS_URL` matches a reachable address including port `10007` and path `/ws`; `tailscale serve status` on the server shows `:10007` → `http://127.0.0.1:3791` with `(tailnet only)`; Tailscale is connected on both machines; a reverse proxy forwards WebSockets on `/ws`. `node bridge/cli.mts status` on the server shows `connectedDevices` once a browser connects. Generate a fresh code and try again. |
| Code rejected as **Este código ya no sirve** or **Revisa el código…** | Copy the first line of `node bridge/cli.mts pair --ttl 24h` output (the whole `tbsetup1.…` code). Codes expire, are single-use and allow at most 5 tries; generate a fresh one. Do not use the short local code for remote setup. |
| Browser permission was denied, or **Permite el acceso a Threebot para continuar** | Press **Activar control** again and allow access to the Threebot origin (and its `wss://` address) when prompted. If the browser never prompts, open the extensions page (`chrome://extensions`, `brave://extensions` or `edge://extensions`) → Threebot Browser → details and check its site access for the Threebot address. |
| No approval tab appears, or the panel stays on **Esperando autorización…** | Standard upstream Threebot has no embedded chat, so **Navegador conectado** is the expected result and no approval is needed. If your Threebot includes Embed v3, press **Volver a abrir Threebot**, keep the tab open, make sure you are signed in to Threebot in that browser, check the 4-character code and select **Allow / Permitir**. |
| Custom HTTPS domain: token rejected or **El token no coincide con la sesión de aprobación actual** | Use the entire `tbpair1.…` token from the Threebot approval tab (**Copy token**). Keep the panel and the tab open in the same browser profile. If the session changed, press **Volver a abrir Threebot** in the panel, approve again and paste the new token under **¿Dominio propio? Pegar token manual** → **Completar autorización**. |
| Bot does not see `mybrowser_*` tools | Start a new chat after saving. Confirm the bot is not blocked under **Ajustes del navegador** (the sliders icon) → **Bots bloqueados**, the `mybrowser` server is enabled and saved in Threebot on the server, and the header value includes the full `Bearer ` prefix. Confirm the URL is `http://127.0.0.1:3792/mcp` by default on the **server** — it is loopback there, not the public Threebot URL, and not reachable from another machine. With embedded chat, press **Ya lo agregué, comprobar** in the guide card. |
| Guide card cannot confirm (*No pudimos comprobarlo ahora*) | Without embedded chat (upstream Threebot), the panel cannot read the bot's MCP state, so this is expected. Test from a fresh chat. Keep the bridge and the extension on the same version. |
| Recording is refused or unavailable | `mybrowser_record` needs ffmpeg **on the server** (the bridge runs it there). Install it on the server and restart the bridge. The other tools do not need ffmpeg. |
| **El puente indica otra dirección de Threebot** | The bridge was restarted with a different `THREEBOT_URL`. Choose **Usar nueva dirección** only if you changed it yourself; otherwise choose **Mantener actual** and check the server's bridge configuration. |
| Chrome shows **Threebot Browser started debugging this browser** | That is Chrome's built-in notice while a bot is working in a tab. It is expected. Clicking **Cancel** on that notice ends the task. |
| Extension behaves oddly after an update | Reload it in `chrome://extensions` (or `brave://` / `edge://`) and reload open Threebot tabs. If you copied `extension/dist`, copy the complete folder again after rebuilding on the server. |

Useful commands on the server:

```bash
tailscale serve status                 # expect :10007 -> http://127.0.0.1:3791 (tailnet only)
node bridge/cli.mts status             # connection state, devices and enabled bots
node bridge/cli.mts devices list       # paired browsers
node bridge/cli.mts doctor             # socket/data permissions + Tailscale Serve :10007 check
```

`doctor` exits non-zero when any check fails. Its `tailscale_serve_10007_tailnet_only` check expects Tailscale Serve on port 10007 and not Funnel; if you use your own reverse proxy instead of Tailscale Serve, that check will fail while the rest can still be healthy.
