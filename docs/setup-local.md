# Local setup: Threebot on the same computer

Use this guide when **Threebot and your browser are on the same computer**. You will build the extension once, start the bridge, load the extension in Chrome, Brave or Edge, and connect everything with a one-time code. It takes about 10 minutes.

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
node bridge/main.mts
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
node bridge/cli.mts pair --ttl 24h
```

The first line of the output is the full `tbsetup1.…` code. `--ttl` accepts `1h`, `24h` or `7d`, and its default is `24h`. This validity window only limits how long the single-use code can be redeemed (at most 5 tries). Once a browser is paired, it stays paired until you forget or revoke it. Need another code later? Run the same command.

## Step 3 — Load the extension

1. Open `chrome://extensions` (Chrome), `brave://extensions` (Brave) or `edge://extensions` (Edge).
2. Turn on **Developer mode**.
3. Select **Load unpacked** and choose the `extension/dist` folder inside the project.
4. Optional: pin **Threebot Browser** from the extensions menu. Click its icon to open the Side Panel.

If you rebuild the extension later, reload it from its card on the extensions page and reload open Threebot tabs.

## Step 4 — Connect with your code

1. Open the Threebot Browser Side Panel.
2. On **Paso 1 de 2 · ¿Dónde usas Threebot?**, choose **En este computador** (*On this computer*). The panel checks for Threebot (`http://127.0.0.1:3780/api/health`) and for the bridge (`http://127.0.0.1:3791/health`) on this computer. You can also choose **Ya tengo un código de conexión** directly.
   - If the panel says **No encontramos Threebot en este computador. Comprueba que está abierto y vuelve a intentarlo.**, open or start Threebot and press **Volver a comprobar** (*Check again*). You can still continue with the code.
   - If it says **Encontramos Threebot. Confirma allí que quieres conectar este navegador.**, **Continuar en Threebot** starts the approval for Threebot's optional embedded chat (Embed v3) — only use it if your Threebot includes that integration. With standard upstream Threebot, skip it and use **Ya tengo un código de conexión**; the code works in both cases, and an Embed v3 server also opens the approval step automatically after pairing.
3. Choose **Ya tengo un código de conexión** (*I already have a connection code*). You are now on **Paso 2 de 2 · Activa el control del navegador**.
4. Paste the entire `tbsetup1.…` code into **Código de conexión** (*Connection code*). The panel shows a preview before you connect:

   ```text
   Threebot: 127.0.0.1:3780
   Puente: 127.0.0.1:3791
   Caduca en 15 min.
   ```

   (Your ports may differ; a short local code instead shows `Código corto local: ABCDE-FGHJK`.) Check that the hosts are your machine, then press **Activar control** (*Enable browser control*). The button stays disabled until a valid code is entered.

5. No browser permission prompt appears for local loopback addresses (`127.0.0.1` / `localhost`), because the extension already has permission for them. The button shows **Conectando…** while it connects to the bridge first.

6. What you see next depends on your Threebot build:
   - **Standard upstream Threebot (no embedded chat):** the panel shows **Navegador conectado** — *"Tu Threebot no tiene chat integrado; el navegador está conectado y listo para MCP."* ("Connected. Your Threebot has no embedded chat; the browser is connected and ready for MCP."). No approval tab is needed; continue with Step 5.
   - **Threebot with the optional embedded chat (Embed v3):** a Threebot tab opens at `/?pair-browser=1…`, and the panel shows a 4-character verification code with *"En Threebot, comprueba que el código coincide y selecciona Permitir."* In Threebot, check that the code matches and select **Allow** (Spanish: **Permitir**). If the tab did not open, press **Volver a abrir Threebot** (*Reopen Threebot*) in the panel. Wait for the panel to show the embedded chat.

## Step 5 — Enable your first bot

The full reference is [Enabling a Bot](../README.md#enabling-a-bot-no-terminal-needed-per-bot). The short local version:

- **With embedded chat (Embed v3):** open the bot you want in the Side Panel's Threebot chat. If that bot does not have the browser tool yet, the status bar shows **Activar en `<Bot>`** (*Enable for `<Bot>`*). Press it to open the **Activar navegador en `<Bot>`** guide card, and copy the values into Threebot.
- **Without embedded chat (upstream Threebot):** on the **Navegador conectado** screen press **Ver datos MCP de un Bot**. Later, open **Ajustes del navegador** (the sliders icon) → **Datos MCP del Bot**. In both cases, enter the bot's slug (for example `your-bot`) and press **Ver datos MCP**.

In both cases the panel gives you the same values: **Name** `mybrowser`, **Server type** `URL`, **URL** `http://127.0.0.1:3792/mcp` (by default; the card shows the bridge's actual address), and the **Authorization** header value `Bearer …` (shown masked; **Copiar valor secreto** copies it in full). In Threebot, open the bot's MCP settings (**Ajustes del bot → MCP Servers**), choose **Agregar servidor** / **Add server**, select **URL**, paste each value, make sure the server is enabled, and save with **Verify & save**.

Finish by starting a fresh chat and asking the bot to use its browser, for example: *"Open https://example.com in your own tab group and tell me the page title."* The first time, the bot's tab group appears and Chrome may show its built-in *"Threebot Browser started debugging this browser"* notice — that is normal while a bot is active.

## Clean up or disconnect

- In the panel, open **Ajustes del navegador** (the sliders icon) → **Diagnóstico y ajustes** (*Diagnostics and settings*). **Olvidar vinculación** forgets the bridge pairing; **Olvidar en este navegador** forgets the Threebot embedded-chat authorization; **Permisos guardados (JS y archivos)** lets you revoke saved grants.
- On this computer, `node bridge/cli.mts devices list` shows paired browsers, and `node bridge/cli.mts devices revoke <deviceId> browser` revokes one.
- For the embedded chat, Threebot's **Settings → Remote access → Paired browsers** (Spanish: **Ajustes → Acceso remoto → Navegadores emparejados**) lets you remove the browser credential.
- Stop the bridge with `Ctrl+C` in its terminal.

## Troubleshooting

| Symptom | What to check |
|---|---|
| **No encontramos Threebot en este computador** | Make sure Threebot is running at `http://127.0.0.1:3780/` (the panel also tries `localhost`). If it uses another address or port, stop the bridge with `Ctrl+C`, start it with `THREEBOT_URL=http://127.0.0.1:<port>/ node bridge/main.mts`, and generate a fresh code. Press **Volver a comprobar**; the panel also re-checks when you return to it. |
| The panel does not detect the bridge | Keep the bridge terminal open and check that `node bridge/main.mts` is still running without errors. Default ports are 3791 (extension bridge) and 3792 (MCP), both loopback-only. Pairing with the full `tbsetup1.…` code does not depend on automatic detection. |
| **Revisa el código y pega el texto completo** | The pasted text is not a complete code. Copy the whole `tbsetup1.…` line again, or use the 10-character short code (`ABCDE-FGHJK`) only if the panel detected the local bridge. |
| **Este código ya no sirve. Genera uno nuevo e inténtalo otra vez** | The code expired, was already used, or ran out of its 5 tries. Generate a fresh one with `node bridge/cli.mts pair --ttl 24h` and paste it. |
| **No pudimos conectar. Comprueba que el servidor esté encendido y vuelve a intentarlo** | The bridge is not running or not reachable. Restart `node bridge/main.mts`, wait for `bridge.started`, generate a fresh code and try again. |
| CLI prints `Cannot reach bridge admin socket ... Is the bridge running?` | The CLI talks to the running bridge through a local admin socket. Start the bridge first, and run the CLI as the same user and terminal session (with the same `XDG_RUNTIME_DIR`, if you set one). |
| Approval page does not appear, or the panel stays on **Esperando autorización…** | The approval page only exists when Threebot includes the optional embedded chat (Embed v3). With upstream Threebot, **Navegador conectado** is the expected result. With Embed v3, press **Volver a abrir Threebot**, keep that tab open, check that the 4-character code matches and select **Allow / Permitir**. |
| Bot does not see `mybrowser_*` tools | Start a new chat after saving the server. Confirm the bot is not blocked under **Ajustes del navegador** (the sliders icon) → **Bots bloqueados**, the `mybrowser` server is enabled and saved in Threebot, and the header value includes the full `Bearer ` prefix. With embedded chat, press **Ya lo agregué, comprobar** in the guide card. |
| Guide card cannot confirm (*No pudimos comprobarlo ahora*) | Without embedded chat (upstream Threebot), the panel cannot read the bot's MCP state, so this is expected. Test from a fresh chat instead. Keep the bridge and the extension on the same version so the MCP guide is available. |
| Recording is refused or unavailable | `mybrowser_record` needs ffmpeg on the machine running the bridge. Install it (or make sure it is on `PATH` or in the Playwright cache) and restart the bridge. The other tools do not need ffmpeg. |
| **El puente indica otra dirección de Threebot** | The bridge was restarted with a different `THREEBOT_URL`. Choose **Usar nueva dirección** only if you changed it yourself; otherwise choose **Mantener actual** and check the bridge. |
| Chrome shows **Threebot Browser started debugging this browser** | That is Chrome's built-in notice while a bot is working in a tab. It is expected. Clicking **Cancel** on that notice ends the task. |
| The extension behaves oddly after an update | Reload it in `chrome://extensions` (or `brave://` / `edge://`) and reload open Threebot tabs. |

Still stuck? These commands show the current state:

```bash
node bridge/cli.mts status             # connection state, devices and enabled bots
node bridge/cli.mts devices list       # paired browsers
node bridge/cli.mts doctor             # file permissions, health and the Tailscale Serve :10007 check
```

`doctor` exits non-zero when any check fails. Its `tailscale_serve_10007_tailnet_only` check is for the [remote Tailscale setup](setup-remote.md) and is expected to fail on a local-only machine.
