# Enable the full Side Panel experience (Embed v3 patch)

Out of the box, Threebot Browser works with upstream [Threebot](https://github.com/swk-tools/threebot) using all 12 `mybrowser_*` tools in each bot's own tab groups.

To unlock the **full experience** — the real Threebot chat inside Chrome/Brave/Edge's Side Panel, one-click **Share active tab**, live MCP status & theme/language sync, and independent Side Panel bot selection — you can apply the optional **Embed v3** patch included in this repository:

- Patch file: [`patches/threebot-embed-v3.patch`](../patches/threebot-embed-v3.patch)
- Verified base version: **Threebot `v0.1.63`** (source checkout)
- Protocol & security details: [`docs/embed-v3.md`](embed-v3.md)

> **Before you start:** This patch modifies your local Threebot source checkout and rebuilds Threebot's web frontend. If you run Threebot from a prebuilt package without a local git checkout, you can still use Threebot Browser in upstream mode today until Embed v3 lands upstream.

---

## Option 1 — Ask your Threebot agent to set everything up (easiest)

If you want one of your coding agents (or a Threebot bot with shell/git access) to install **Threebot Browser** and enable the **full Embed v3 experience** for you, copy and paste this prompt:

```text
Please install Threebot Browser and enable its full Side Panel experience (Embed v3) on this machine:

1. Clone this repository (or use my existing local copy of threebot-browser), install dependencies for bridge/ and extension/, build the extension (`npm --prefix extension run build`), and start the bridge service (`npm run bridge` or a user systemd/launchd service).
2. Locate my local Threebot git repository, check `git status` so you don't overwrite uncommitted changes, and create a backup branch or tag first.
3. Apply `patches/threebot-embed-v3.patch` from threebot-browser onto my Threebot repo (`git apply --check` first; if my Threebot version is newer than v0.1.63, carefully resolve any small conflicts without weakening any security checks in `server/browser-devices.mts`, `server/gateway-auth.mts`, `server/gateway-http.mts`, or `web/src/lib/browserEmbed.ts`).
4. Verify the Threebot changes by running:
   - `node --test server/browser-devices.test.mts web/tests/browserEmbed.test.mts`
   - `npm --prefix web run build`
5. Restart my Threebot gateway and confirm `/api/health` is healthy.
6. Run `npm run pair` inside threebot-browser and give me:
   - the `tbsetup1.…` connection code,
   - the exact path to `extension/dist` to load in Chrome/Brave/Edge (`chrome://extensions` → Developer mode → Load unpacked),
   - and the final 2 clicks to approve the browser in Threebot.
```

---

## Option 2 — Already using Threebot Browser? Add Embed v3 only

If the extension and bridge are already installed and you only want to add the embedded Side Panel chat + **Share active tab** to your Threebot checkout, copy and paste this prompt to your agent:

```text
Please enable the optional Embed v3 Side Panel integration in my local Threebot git repository using `patches/threebot-embed-v3.patch` from threebot-browser:

1. Verify my Threebot repo is clean (`git status`) and create a safety tag/branch before making changes.
2. Check and apply `patches/threebot-embed-v3.patch` (`git apply --check` then `git apply`). If my Threebot version differs from v0.1.63, resolve any conflicts carefully while preserving all origin, cookie, and frame-ancestors security checks.
3. Run `node --test server/browser-devices.test.mts web/tests/browserEmbed.test.mts` and `npm --prefix web run build`.
4. Commit the change on my local branch, restart Threebot, and verify `/api/health`.
5. Let me know when it's ready so I can reopen the Threebot Browser Side Panel and approve this browser in Threebot.
```

---

## Option 3 — Apply manually (terminal)

From your local Threebot repository (tested on `v0.1.63`):

```bash
# 1. Create a rollback tag
git tag pre-embed-v3

# 2. Check and apply the patch (adjust the path to threebot-browser as needed)
git apply --check /path/to/threebot-browser/patches/threebot-embed-v3.patch
git apply /path/to/threebot-browser/patches/threebot-embed-v3.patch

# 3. Run the Embed v3 tests and rebuild the web UI
node --test server/browser-devices.test.mts web/tests/browserEmbed.test.mts
npm --prefix web run build

# 4. Restart your Threebot gateway, then reopen the Threebot Browser Side Panel
```

If your browser was already paired with the bridge, reopen the Side Panel and click **Continue authorization in Threebot** (or open `/?pair-browser=1…` when prompted) to approve the browser with the 4-character verification code.

### Reverting the patch

To remove Embed v3 and return to stock upstream Threebot:

```bash
git apply -R /path/to/threebot-browser/patches/threebot-embed-v3.patch
npm --prefix web run build
# Restart your Threebot gateway
```

Or reset to your `pre-embed-v3` tag if you have no other local commits on top of it.
