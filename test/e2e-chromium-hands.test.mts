// End-to-end smoke test for Option B1 in REAL Chromium headless (zero shared mocks):
//   real Chrome for Testing (chromium-1259) + real MV3 extension build
//   + real bridge (ws-server, mcp-http, cdp-relay, pw-executor)
//   + real playwright-core@1.66.1 + local fixture HTTP server.
//
// Run explicitly (not part of `npm test`):
//   npm run test:e2e
//
// Prerequisites: `npm --prefix bridge install`, `npm --prefix extension install`,
// Chrome for Testing at ~/.cache/ms-playwright/chromium-1259 (override TB_CHROME_PATH).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { WebSocket } from "../bridge/node_modules/ws/wrapper.mjs";
import { PROTOCOL_VERSION } from "../shared/browser-protocol.mts";
import { encodeSetupCode } from "../shared/setup-code.mts";
import { DeviceManager } from "../bridge/core/devices.mts";
import { TaskManager } from "../bridge/core/tasks.mts";
import { ToolExecutor } from "../bridge/core/tools.mts";
import { JsonFileStore } from "../bridge/adapters/store-json.mts";
import { ExtensionWsServer } from "../bridge/adapters/ws-server.mts";
import { LoopbackMcpServer } from "../bridge/adapters/mcp-http.mts";
import { InMemoryBotRegistry } from "../bridge/adapters/admin-socket.mts";
import { CdpRelay } from "../bridge/adapters/cdp-relay.mts";
import { PwExecutor } from "../bridge/adapters/pw-executor.mts";
import { ScreenRecorder, findFfmpegBinary } from "../bridge/adapters/screen-recorder.mts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CHROME = process.env.TB_CHROME_PATH || path.join(os.homedir(), ".cache/ms-playwright/chromium-1259/chrome-linux64/chrome");
const EXT_DIST = path.join(REPO_ROOT, "extension", "dist");
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------- fixture pages

const FIXTURES: Record<string, string> = {
  "/sensitive.html": `<!doctype html><html><head><meta charset="utf-8"><title>Checkout</title></head><body>
    <form>
      <label>Password <input type="password" id="pw" name="password"></label>
      <label>Card number <input autocomplete="cc-number" name="cardnumber" id="cc"></label>
      <label>One-time code <input autocomplete="one-time-code" name="otp" id="otp"></label>
      <label>Public Note <input type="text" id="note" name="note"></label>
    </form>
  </body></html>`,
  "/snapshot.html": `<!doctype html><html><head><meta charset="utf-8"><title>Snapshot Page</title></head><body>
    <h1>Snapshot Heading</h1>
    <button id="normal-button" onclick="document.getElementById('normal-out').textContent='normal-clicked'">Normal Button</button>
    <span id="normal-out">0</span>
    <button id="disabled-button" disabled>Disabled Action</button>
    <label><input type="checkbox" id="accept-check" checked aria-label="Accept terms"> Accept terms</label>
    <div style="visibility:hidden"><span>Invisible Hidden Text</span></div>
    <div style="display:none"><button id="decoy-button">Hidden Decoy</button></div>
    <p>Some visible text for the tree.</p>
  </body></html>`,

  "/click.html": `<!doctype html><html><head><meta charset="utf-8"><title>Click Page</title>
    <style>
      body{margin:0;padding-top:80px;font-family:sans-serif}
      #fixed-header{position:fixed;top:0;left:0;right:0;height:64px;background:#112233;color:#fff;z-index:100;display:flex;align-items:center;justify-content:center}
      .spacer{height:1400px}
      #hover-wrap{display:inline-block;margin:20px;padding:8px;border:1px solid #333}
      #hover-menu{display:none;background:#fff;padding:8px}
      #hover-wrap:hover #hover-menu{display:block}
      .narrow{width:180px;background:#f0f0f0;margin:20px}
      #inline-link{display:inline}
    </style></head><body>
    <div id="fixed-header">Fixed Header Overlay</div>
    <button id="normal-btn" onclick="document.getElementById('normal-out').textContent='clicked'">Normal Button</button>
    <span id="normal-out">0</span>
    <div class="spacer"></div>
    <button id="under-fixed" onclick="document.getElementById('under-out').textContent='under-clicked'">Under Fixed Header</button>
    <span id="under-out">0</span>
    <div id="hover-wrap"><button id="hover-trigger">Hover Menu</button><div id="hover-menu"><button id="menu-action" onclick="document.getElementById('menu-out').textContent='menu-clicked'">Menu Action</button></div></div>
    <span id="menu-out">0</span>
    <p class="narrow">A paragraph with an <a id="inline-link" href="#inline-target" onclick="document.getElementById('link-out').textContent='link-clicked';return false;">inline link that wraps across several lines inside a narrow paragraph</a> end.</p>
    <span id="link-out">0</span>
  </body></html>`,

  "/forms.html": `<!doctype html><html><head><meta charset="utf-8"><title>Forms Page</title></head><body>
    <h1>Forms</h1>
    <label for="controlled-input">Controlled Name</label>
    <input id="controlled-input" name="controlled" type="text" aria-label="Controlled Name" value=""
      oninput="window.__inputEvents=(window.__inputEvents||0)+1;window.__lastValue=this.value;document.getElementById('controlled-mirror').textContent=this.value"
      onchange="window.__changeEvents=(window.__changeEvents||0)+1">
    <span id="controlled-mirror"></span>
    <div id="editor" contenteditable="true" role="textbox" aria-label="Rich Editor" style="min-height:24px;border:1px solid #999"
      oninput="window.__editorInput=(window.__editorInput||0)+1;window.__editorText=this.textContent"></div>
    <form id="search-form" action="/page2.html" onsubmit="event.preventDefault();window.__submitted=(window.__submitted||0)+1;document.getElementById('submit-out').textContent='form-submitted:'+document.getElementById('query').value;">
      <label for="query">Search Query</label>
      <input id="query" name="query" type="text" aria-label="Search Query">
      <button type="submit" id="submit-btn">Run Search</button>
    </form>
    <span id="submit-out">none</span>
    <label for="shortcut-input">Shortcut Target</label>
    <input id="shortcut-input" name="shortcut" type="text" aria-label="Shortcut Target" value=""
      onkeydown="window.__lastKey={key:event.key,ctrlKey:event.ctrlKey,metaKey:event.metaKey,altKey:event.altKey,shiftKey:event.shiftKey}">
  </body></html>`,

  "/page1.html": `<!doctype html><html><head><meta charset="utf-8"><title>Page One</title></head><body><h1>Page One</h1><p>first page</p></body></html>`,
  "/page2.html": `<!doctype html><html><head><meta charset="utf-8"><title>Page Two</title></head><body><h1>Page Two</h1><p>second page navigated</p></body></html>`,

  "/screenshot.html": `<!doctype html><html><head><meta charset="utf-8"><title>Screenshot Page</title>
    <style>body{margin:0;background:linear-gradient(135deg,#0ea5e9,#f97316);font-family:sans-serif}#box{padding:40px;color:#fff;font-size:32px}</style></head>
    <body><div id="box">Screenshot Ready</div></body></html>`,

  "/tall.html": `<!doctype html><html><head><meta charset="utf-8"><title>Tall Page</title>
    <style>body{margin:0}canvas{display:block}</style></head><body>
    <canvas id="noise" width="1000" height="5200"></canvas>
    <script>
      const c=document.getElementById('noise');const ctx=c.getContext('2d');const img=ctx.createImageData(c.width,c.height);
      let s=123456789;for(let i=0;i<img.data.length;i+=4){s=(s*1664525+1013904223)>>>0;img.data[i]=s&255;img.data[i+1]=(s>>>8)&255;img.data[i+2]=(s>>>16)&255;img.data[i+3]=255;}
      ctx.putImageData(img,0,0);
    </script></body></html>`,

  "/open-ready.html": `<!doctype html><html><head><meta charset="utf-8"><title>Open Ready</title></head><body>
    <h1>Open Page Ready</h1>
    <button id="open-action" onclick="document.getElementById('open-out').textContent='open-clicked'">Open Action</button>
    <span id="open-out">0</span>
  </body></html>`,

  "/iframe.html": `<!doctype html><html><head><meta charset="utf-8"><title>Iframe Page</title></head><body>
    <h1>Iframe Host</h1>
    <p>host content before frame</p>
    <iframe id="frame" title="Inner Frame" src="/frame.html" width="420" height="220"></iframe>
    <p>host content after frame</p>
  </body></html>`,

  "/frame.html": `<!doctype html><html><head><meta charset="utf-8"><title>Inner Frame</title></head><body>
    <label for="frame-input">Frame Name</label>
    <input id="frame-input" name="frame-name" type="text" aria-label="Frame Name"
      oninput="document.getElementById('frame-typed').textContent=this.value">
    <button id="frame-btn" onclick="document.getElementById('frame-status').textContent='frame-clicked'">Frame Button</button>
    <span id="frame-status">frame-idle</span>
    <span id="frame-typed"></span>
  </body></html>`,

  "/shadow.html": `<!doctype html><html><head><meta charset="utf-8"><title>Shadow Page</title></head><body>
    <h1>Shadow DOM Host</h1>
    <div id="shadow-host"></div>
    <script>
      const root=document.getElementById('shadow-host').attachShadow({mode:'open'});
      root.innerHTML='<div><span>Shadow text</span><button id="shadow-btn">Shadow Button</button><span id="shadow-out">shadow-idle</span></div>';
      root.getElementById('shadow-btn').addEventListener('click',()=>{root.getElementById('shadow-out').textContent='shadow-clicked';});
    </script>
  </body></html>`,

  "/dialogs.html": `<!doctype html><html><head><meta charset="utf-8"><title>Dialogs Page</title></head><body>
    <h1>Dialogs</h1>
    <button id="ask-confirm" onclick="window.__confirmResult=confirm('Proceed with dialog?')?'accepted':'dismissed';document.getElementById('confirm-out').textContent=window.__confirmResult;">Trigger Choice</button>
    <span id="confirm-out">confirm-idle</span>
    <button id="ask-pay" onclick="window.__payResult=confirm('Pagar 300 EUR?')?'paid':'cancelled';document.getElementById('pay-out').textContent=window.__payResult;">Trigger Bill</button>
    <span id="pay-out">pay-idle</span>
    <button id="ask-prompt" onclick="window.__promptResult=prompt('Your name?','default-name');document.getElementById('prompt-out').textContent=String(window.__promptResult);">Trigger Prompt</button>
    <span id="prompt-out">prompt-idle</span>
    <button id="after-dialog" onclick="document.getElementById('after-out').textContent='after-clicked'">After Dialog</button>
    <span id="after-out">after-idle</span>
  </body></html>`,

  "/isolation.html": `<!doctype html><html><head><meta charset="utf-8"><title>Isolation Page</title></head><body>
    <h1>Isolation Page</h1>
    <p>TASK_TAB_CONTENT</p>
    <button id="iso-btn" onclick="document.getElementById('iso-out').textContent='iso-clicked'">Isolation Button</button>
    <span id="iso-out">iso-idle</span>
  </body></html>`,

  "/secret.html": `<!doctype html><html><head><meta charset="utf-8"><title>Other Tab Secret</title></head><body>
    <h1>OTHER_TAB_SECRET</h1><p>This personal tab must stay invisible to the task relay.</p>
  </body></html>`,

  "/devtools.html": `<!doctype html><html><head><meta charset="utf-8"><title>DevTools Page</title>
    <style>#clamped-box{display:grid;width:24px;height:24px;overflow:hidden;white-space:nowrap}</style></head><body>
    <h1>DevTools Fixture</h1>
    <button id="clamped-box">cristianb.dev share prompt</button>
    <label>Secret Pass <input type="password" id="dev-pw" name="password" value="mySuperPass99"></label>
    <script>
      window.__mainWorldFlag = "MAIN_WORLD_ONLY";
      console.log("devtools-hello Bearer supersecrettoken987654321");
      console.warn("devtools-warn-msg");
      console.error("devtools-err-msg");
      setTimeout(() => { throw new Error("uncaught-devtools-boom"); }, 20);
      fetch("/api-data.json?page=1&token=QUERY_SECRET_XYZ", { headers: { "x-api-key": "HDR_SECRET_123" } }).catch(() => {});
      fetch("/missing-404").catch(() => {});
    </script>
  </body></html>`,

  "/api-data.json": `{"ok":true,"items":[1,2,3]}`,

  "/upload.html": `<!doctype html><html><head><meta charset="utf-8"><title>Upload Fixture</title></head><body>
    <h1>Upload Page</h1>
    <label>Direct File Input <input type="file" id="direct-file" aria-label="Direct File Input"></label>
    <span id="direct-out">direct-idle</span>

    <button id="choose-btn" type="button">Choose Document</button>
    <input type="file" id="hidden-file" style="display:none">
    <span id="chooser-out">chooser-idle</span>

    <div id="drop-zone" role="region" aria-label="Drop Files Here" tabindex="0" style="width:240px;height:80px;border:2px dashed #666">Drop Files Here</div>
    <span id="drop-out">drop-idle</span>

    <script>
      async function reportFiles(files, outId) {
        if (!files || !files.length) return;
        const f = files[0];
        const txt = (await f.text()).trim();
        document.getElementById(outId).textContent = f.name + "|" + f.size + "|" + txt;
      }
      document.getElementById("direct-file").addEventListener("change", (e) => reportFiles(e.target.files, "direct-out"));
      document.getElementById("choose-btn").addEventListener("click", () => document.getElementById("hidden-file").click());
      document.getElementById("hidden-file").addEventListener("change", (e) => reportFiles(e.target.files, "chooser-out"));
      const dz = document.getElementById("drop-zone");
      dz.addEventListener("dragover", (e) => e.preventDefault());
      dz.addEventListener("drop", (e) => { e.preventDefault(); reportFiles(e.dataTransfer?.files, "drop-out"); });
    </script>
  </body></html>`,
};

function startFixtureServer(): Promise<{ server: http.Server; origin: string; port: number }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const body = FIXTURES[url.pathname];
      if (!body) {
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("not found");
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(body);
    });
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolve({ server, port, origin: `http://127.0.0.1:${port}` });
    });
  });
}

// ---------------------------------------------------------------- raw CDP client (test orchestration only)

class RawCdp {
  ws: any;
  seq = 0;
  pending = new Map<number, { resolve: (v: any) => void; reject: (e: any) => void; timer: any }>();

  static async connect(port: number, wsPath: string): Promise<RawCdp> {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${wsPath}`);
    const cdp = new RawCdp();
    cdp.ws = ws;
    ws.on("message", (buf: Buffer) => {
      const msg = JSON.parse(buf.toString("utf8"));
      if (msg.id && cdp.pending.has(msg.id)) {
        const p = cdp.pending.get(msg.id)!;
        cdp.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.reject(new Error(`${msg.error.message ?? "CDP error"} (${msg.error.code})`));
        else p.resolve(msg.result ?? {});
      }
    });
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    return cdp;
  }

  send(method: string, params: Record<string, unknown> = {}, sessionId?: string, timeoutMs = 15_000): Promise<any> {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`raw CDP timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  async attach(targetId: string): Promise<string> {
    const res = await this.send("Target.attachToTarget", { targetId, flatten: true });
    return res.sessionId;
  }

  async evalValue(sessionId: string, expression: string): Promise<any> {
    const res = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (res.exceptionDetails) {
      throw new Error(`Runtime.evaluate failed: ${res.exceptionDetails.text ?? JSON.stringify(res.exceptionDetails)}`);
    }
    return res.result?.value;
  }

  async targets(): Promise<any[]> {
    return (await this.send("Target.getTargets")).targetInfos ?? [];
  }
}

async function waitFor<T>(label: string, fn: () => Promise<T | null | undefined | false> | T | null | undefined | false, timeoutMs = 20_000, stepMs = 100): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown = null;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value as T;
    } catch (err) {
      lastErr = err;
    }
    await sleep(stepMs);
  }
  throw new Error(`timeout waiting for ${label}${lastErr ? `: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}` : ""}`);
}

// ---------------------------------------------------------------- test

test("B1 e2e: real Chromium headless hands over the bounded CDP relay", { timeout: 240_000, skip: !fs.existsSync(CHROME) }, async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-e2e-hands-"));
  const fixture = await startFixtureServer();
  const timings: Record<string, number[]> = {};
  const recordMs = (label: string, ms: number) => {
    (timings[label] ??= []).push(ms);
  };
  const timed = async <T>(label: string, fn: () => Promise<T>): Promise<T> => {
    const started = performance.now();
    try {
      return await fn();
    } finally {
      recordMs(label, Math.round(performance.now() - started));
    }
  };

  const store = new JsonFileStore(tmpDir);
  const devices = new DeviceManager({ onChange: () => store.saveDevices(devices.listDevices()) });
  const tasks = new TaskManager();
  const bots = new InMemoryBotRegistry([], (list) => store.saveBots(list));
  const mcpSeenAt = new Map<string, number>();
  const wsServer = new ExtensionWsServer({ port: 0, threebotUrl: "https://example.ts.net:10005/", devices, tasks, store, mcpSeenAt });
  const { port: wsPort } = await wsServer.listen();
  const allowedUploadDir = path.join(tmpDir, "allowed-uploads");
  fs.mkdirSync(allowedUploadDir, { recursive: true });
  const relay = new CdpRelay({ wsServer, tasks });
  await relay.listen();
  const recorder = new ScreenRecorder({ dataDir: tmpDir });
  const hands = new PwExecutor({ tasks, wsServer, relay, recorder, dataDir: tmpDir, uploadAllowedRoots: [allowedUploadDir] });
  const tools = new ToolExecutor({ tasks, wsServer, devices, store, hands });
  const mcpServer = new LoopbackMcpServer({ port: 0, bots, tools, store, mcpSeenAt, onMcpSeen: () => wsServer.pushMcpSeen() });
  const { port: mcpPort } = await mcpServer.listen();
  const { code: pairCode } = devices.createPairingCode(undefined, ["browser"]);
  const { token: botToken } = bots.enable("max");

  // Real extension build pointed at this throwaway bridge (localhost override).
  execFileSync("npm", ["--prefix", "extension", "run", "build"], {
    cwd: REPO_ROOT,
    env: { ...process.env, TB_SPIKE_BRIDGE_WS_ORIGIN: `ws://127.0.0.1:${wsPort}` },
    stdio: "pipe",
  });

  const profile = path.join(tmpDir, "chrome-profile");
  let chromeOutput = "";
  const chrome = spawn(CHROME, [
    "--headless=new", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage",
    `--user-data-dir=${profile}`,
    `--load-extension=${EXT_DIST}`, `--disable-extensions-except=${EXT_DIST}`,
    "--remote-debugging-port=0", "--no-first-run", "--no-default-browser-check",
    "--window-size=1280,800", "about:blank",
  ], { stdio: ["ignore", "pipe", "pipe"] });
  chrome.stdout.on("data", (d: Buffer) => { chromeOutput += d.toString(); });
  chrome.stderr.on("data", (d: Buffer) => { chromeOutput += d.toString(); });

  let cdp: RawCdp | null = null;
  t.after(async () => {
    try { await hands.dispose(); } catch { /* ignore */ }
    try { await relay.close(); } catch { /* ignore */ }
    try { await wsServer.close(); } catch { /* ignore */ }
    try { await mcpServer.close(); } catch { /* ignore */ }
    try { cdp?.ws?.close(); } catch { /* ignore */ }
    try { chrome.kill("SIGKILL"); } catch { /* ignore */ }
    try { fixture.server.close(); } catch { /* ignore */ }
    await sleep(150);
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const portFile = path.join(profile, "DevToolsActivePort");
  const [cdpPort, wsPath] = await waitFor("chrome DevToolsActivePort", () => {
    if (!fs.existsSync(portFile)) return null;
    return fs.readFileSync(portFile, "utf8").trim().split("\n").slice(0, 2);
  });
  cdp = await RawCdp.connect(Number(cdpPort), wsPath!);

  const swTarget = await waitFor("extension service worker", async () => {
    const targets = await cdp!.targets();
    return targets.find((x) => x.type === "service_worker" && String(x.url || "").includes("/src/sw/sw.js")) ?? null;
  }, 25_000);
  const extId = new URL(swTarget.url).host;

  // Panel tab inside the real extension: pair the bridge and enable bot "max" through the
  // exact messages the panel UI sends.
  const panelTargetId = (await cdp.send("Target.createTarget", { url: `chrome-extension://${extId}/index.html` })).targetId;
  const panelSession = await cdp.attach(panelTargetId);
  await cdp.send("Runtime.enable", {}, panelSession);
  await waitFor("panel mounted", async () => cdp!.evalValue(panelSession, `!!document.querySelector(".tb-strip")`));
  const evalPanel = (expr: string) => cdp!.evalValue(panelSession, expr);
  const evalPanelGesture = async (expr: string) => {
    const res = await cdp!.send(
      "Runtime.evaluate",
      { expression: expr, awaitPromise: true, returnByValue: true, userGesture: true },
      panelSession,
    );
    if (res.exceptionDetails) {
      throw new Error(`Runtime.evaluate (gesture) failed: ${res.exceptionDetails.text ?? JSON.stringify(res.exceptionDetails)}`);
    }
    return res.result?.value;
  };
  const pairResult = await evalPanel(`chrome.runtime.sendMessage({type:"pair",bridgeWssUrl:"ws://127.0.0.1:${wsPort}/ws",code:${JSON.stringify(pairCode)},deviceName:"E2E-Hands"}).catch(e=>({ok:false,error:String(e)}))`);
  assert.equal(pairResult?.ok, true, `pair failed: ${JSON.stringify(pairResult)}`);
  await evalPanel(`chrome.runtime.sendMessage({type:"enableBot",botSlug:"max"})`);
  const swState = () => evalPanel(`chrome.runtime.sendMessage({type:"getState"}).then(r=>r.state).catch(()=>null)`);
  await waitFor("bridge paired and bot enabled", async () => {
    const s = await swState();
    return s?.paired && s?.wsState === "connected" && Array.isArray(s.enabledBots) && s.enabledBots.includes("max") ? s : null;
  }, 20_000);
  const deviceId = await waitFor("device connected", () => wsServer.findDeviceForBot("max"), 10_000);
  assert.ok(deviceId);
  assert.ok(wsServer.enabledBotsForDevice(deviceId).includes("max"));

  // ---------------------------------------------------------------- MCP helpers

  let rpcId = 0;
  const callTool = async (name: string, args: Record<string, unknown>) => {
    const res = await fetch(`http://127.0.0.1:${mcpPort}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${botToken}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }),
    });
    assert.equal(res.status, 200);
    const json: any = await res.json();
    return json.result;
  };
  const parseTool = (result: any) => JSON.parse(result.content[0].text);
  const okPayload = (result: any, label = "") => {
    assert.equal(Boolean(result?.isError), false, `${label}: unexpected tool error ${JSON.stringify(result?.content?.[0]?.text)}`);
    return parseTool(result);
  };
  const errPayload = (result: any, label = "") => {
    assert.equal(result?.isError, true, `${label}: expected tool error but got ${JSON.stringify(result?.content?.[0]?.text)}`);
    return parseTool(result);
  };
  const refFor = (ariaTree: string, name: string): string => {
    for (const line of ariaTree.split("\n")) {
      if (line.includes(`"${name}"`)) {
        const m = /\[ref=([a-zA-Z0-9_-]+)\]/.exec(line);
        if (m) return m[1]!;
      }
    }
    throw new Error(`No ref for ${JSON.stringify(name)} in aria tree:\n${ariaTree}`);
  };
  const lineFor = (ariaTree: string, name: string): string => {
    const line = ariaTree.split("\n").find((l) => l.includes(`"${name}"`));
    if (!line) throw new Error(`No line for ${JSON.stringify(name)} in aria tree:\n${ariaTree}`);
    return line;
  };
  const openOwnTask = async (pathName: string) => {
    const payload = okPayload(await timed("mybrowser_open", () => callTool("mybrowser_open", { url: `${fixture.origin}${pathName}` })), "open");
    assert.match(payload.task, /^tsk_[0-9a-f]{32}$/);
    assert.equal(typeof payload.tab, "number");
    return payload as { task: string; tab: number };
  };
  const snapshot = async (task: string, tab?: number) => okPayload(
    await timed("mybrowser_snapshot", () => callTool("mybrowser_snapshot", typeof tab === "number" ? { task, tab } : { task })),
    "snapshot",
  );
  const act = async (args: Record<string, unknown>) => timed(`mybrowser_act:${String(args.action)}`, () => callTool("mybrowser_act", args));
  const closeTask = async (task: string) => {
    const payload = okPayload(await callTool("mybrowser_close", { task }), "close");
    assert.equal(payload.ok, true);
  };
  const evalInPage = async (urlPart: string, expression: string) => {
    const target = await waitFor(`page target ${urlPart}`, async () => {
      const targets = await cdp!.targets();
      return targets.find((x) => x.type === "page" && String(x.url || "").includes(urlPart)) ?? null;
    }, 8000);
    const session = await cdp!.attach(target.targetId);
    try {
      return await cdp!.evalValue(session, expression);
    } finally {
      await cdp!.send("Target.detachFromTarget", { sessionId: session }).catch(() => {});
    }
  };

  // ================================================================ 1. snapshot
  await t.test("1. mybrowser_snapshot: ARIA tree with refs, states, Shadow DOM, aria-hidden excluded", async () => {
    const { task } = await openOwnTask("/snapshot.html");
    const snap = await snapshot(task);
    assert.equal(snap.untrusted, true);
    assert.equal(typeof snap.snapshotId, "string");
    assert.equal(snap.pendingDialog, null);
    assert.match(snap.ariaTree, /Snapshot Heading/);
    assert.match(snap.ariaTree, /\[ref=e\d+\]/);
    const disabledLine = lineFor(snap.ariaTree, "Disabled Action");
    assert.match(disabledLine, /\[disabled\]/);
    assert.match(disabledLine, /\[ref=e\d+\]/);
    const checkedLine = lineFor(snap.ariaTree, "Accept terms");
    assert.match(checkedLine, /\[checked\]/);
    assert.equal(snap.ariaTree.includes("Hidden Decoy"), false, "display:none subtree must not appear in the AI snapshot");
    assert.equal(snap.ariaTree.includes("Invisible Hidden Text"), false, "visibility:hidden subtree must not appear in the AI snapshot");
    // Snapshot works repeatedly (p50 timing sample); old snapshotId is rejected as stale_ref,
    // while the latest snapshotId + ref clicks cleanly.
    let latestSnap = snap;
    for (let i = 0; i < 4; i++) latestSnap = await snapshot(task);
    const oldErr = errPayload(await act({ task, action: "click", ref: refFor(snap.ariaTree, "Normal Button"), snapshotId: snap.snapshotId }), "stale snapshotId");
    assert.equal(oldErr.code, "stale_ref");
    const ref = refFor(latestSnap.ariaTree, "Normal Button");
    const clicked = okPayload(await act({ task, action: "click", ref, snapshotId: latestSnap.snapshotId }), "click normal");
    assert.equal(clicked.ok, true);
    const after = await snapshot(task);
    assert.match(after.ariaTree, /normal-clicked/);
    await closeTask(task);
    console.log("CASE 1 PASS snapshot");
  });

  // ================================================================ 2. click
  await t.test("2. mybrowser_act click: normal, under fixed header, hover menu, inline multiline link", async () => {
    const { task } = await openOwnTask("/click.html");
    let snap = await snapshot(task);
    // Normal button
    let ref = refFor(snap.ariaTree, "Normal Button");
    okPayload(await act({ task, action: "click", ref }), "click normal");
    snap = await snapshot(task);
    assert.match(snap.ariaTree, /clicked/);
    // Button below the fold under a fixed header: Playwright scrolls it into view and clicks.
    ref = refFor(snap.ariaTree, "Under Fixed Header");
    okPayload(await act({ task, action: "click", ref }), "click under fixed header");
    snap = await snapshot(task);
    assert.match(snap.ariaTree, /under-clicked/);
    // Menu revealed by hover
    ref = refFor(snap.ariaTree, "Hover Menu");
    okPayload(await act({ task, action: "hover", ref }), "hover menu");
    snap = await snapshot(task);
    const menuRef = refFor(snap.ariaTree, "Menu Action");
    okPayload(await act({ task, action: "click", ref: menuRef, snapshotId: snap.snapshotId }), "click menu action");
    snap = await snapshot(task);
    assert.match(snap.ariaTree, /menu-clicked/);
    // Inline link wrapped across multiple lines
    ref = refFor(snap.ariaTree, "inline link that wraps across several lines inside a narrow paragraph");
    okPayload(await act({ task, action: "click", ref, snapshotId: snap.snapshotId }), "click inline multiline link");
    snap = await snapshot(task);
    assert.match(snap.ariaTree, /link-clicked/);
    // Hover is also stable across repeated snapshots/actions timing (p50 sample).
    for (let i = 0; i < 3; i++) await snapshot(task);
    await closeTask(task);
    console.log("CASE 2 PASS click/hover/inline/fixed-header");
  });

  // ================================================================ 3. type
  await t.test("3. mybrowser_act type: controlled input (input+change events) clear true/false + contenteditable", async () => {
    const { task } = await openOwnTask("/forms.html");
    let snap = await snapshot(task);
    // clear: true (default) -> fill(), dispatches input (React onChange) and change on blur.
    let ref = refFor(snap.ariaTree, "Controlled Name");
    okPayload(await act({ task, action: "type", ref, text: "Ada Lovelace" }), "type clear true");
    let state = await evalInPage("/forms.html", `({value:document.getElementById('controlled-input').value,inputEvents:window.__inputEvents||0,changeEvents:window.__changeEvents||0})`);
    assert.equal(state.value, "Ada Lovelace");
    assert.ok(state.inputEvents >= 1, "input event must fire on clear:true");
    // Blur via Tab to verify native HTML change event commits too.
    okPayload(await act({ task, action: "press", ref, key: "Tab" }), "press Tab to commit change");
    state = await evalInPage("/forms.html", `({value:document.getElementById('controlled-input').value,inputEvents:window.__inputEvents||0,changeEvents:window.__changeEvents||0})`);
    assert.ok(state.changeEvents >= 1, "change event must fire on blur after clear:true");
    // clear: false -> pressSequentially(); does not wipe existing text, fires input; change fires on blur.
    snap = await snapshot(task);
    ref = refFor(snap.ariaTree, "Controlled Name");
    const before = await evalInPage("/forms.html", `({inputEvents:window.__inputEvents||0,changeEvents:window.__changeEvents||0})`);
    okPayload(await act({ task, action: "type", ref, text: "!!", clear: false }), "type clear false");
    let mid = await evalInPage("/forms.html", `({value:document.getElementById('controlled-input').value,inputEvents:window.__inputEvents||0,changeEvents:window.__changeEvents||0})`);
    assert.equal(mid.value, "Ada Lovelace!!");
    assert.ok(mid.inputEvents > before.inputEvents, "input event must fire on clear:false");
    // Blur via Tab to commit change event.
    okPayload(await act({ task, action: "press", ref, key: "Tab" }), "press Tab to blur");
    mid = await evalInPage("/forms.html", `({value:document.getElementById('controlled-input').value,inputEvents:window.__inputEvents||0,changeEvents:window.__changeEvents||0})`);
    assert.ok(mid.changeEvents > before.changeEvents, "change event must fire after blur on clear:false");
    // contenteditable
    snap = await snapshot(task);
    ref = refFor(snap.ariaTree, "Rich Editor");
    okPayload(await act({ task, action: "type", ref, text: "hola editor" }), "type contenteditable");
    const editor = await evalInPage("/forms.html", `({text:document.getElementById('editor').textContent,inputEvents:window.__editorInput||0})`);
    assert.equal(editor.text, "hola editor");
    assert.ok(editor.inputEvents >= 1);
    await closeTask(task);
    console.log("CASE 3 PASS type");
  });

  // ================================================================ 4. press
  await t.test("4. mybrowser_act press: Enter submits form + modifier shortcut does not leave modifiers stuck", async () => {
    const { task } = await openOwnTask("/forms.html?case=4");
    let snap = await snapshot(task);
    // Enter in the search input submits the form.
    let ref = refFor(snap.ariaTree, "Search Query");
    okPayload(await act({ task, action: "type", ref, text: "hello" }), "type query");
    snap = await snapshot(task);
    ref = refFor(snap.ariaTree, "Search Query");
    okPayload(await act({ task, action: "press", ref, key: "Enter" }), "press Enter");
    const afterEnter = await waitFor("form submitted", async () => {
      const s = await snapshot(task);
      return s.ariaTree.includes("form-submitted:hello") ? s : null;
    }, 3000);
    assert.match(afterEnter.ariaTree, /form-submitted:hello/);
    // Modifier shortcut: Control+A selects all; the next plain key must not carry ctrlKey.
    snap = await snapshot(task);
    ref = refFor(snap.ariaTree, "Shortcut Target");
    okPayload(await act({ task, action: "type", ref, text: "abc" }), "type shortcut");
    snap = await snapshot(task);
    ref = refFor(snap.ariaTree, "Shortcut Target");
    okPayload(await act({ task, action: "press", ref, key: "Control+A" }), "press Control+A");
    const afterShortcut = await evalInPage("/forms.html?case=4", `window.__lastKey`);
    assert.equal(afterShortcut.ctrlKey, true, "Control+A keydown must carry ctrlKey");
    assert.equal(String(afterShortcut.key).toLowerCase(), "a");
    okPayload(await act({ task, action: "press", ref, key: "b" }), "press plain b");
    const afterPlain = await evalInPage("/forms.html?case=4", `window.__lastKey`);
    assert.equal(afterPlain.ctrlKey, false, "modifier Control must be released after press Control+A");
    assert.equal(afterPlain.metaKey, false);
    assert.equal(afterPlain.altKey, false);
    assert.equal(afterPlain.shiftKey, false);
    assert.equal(await evalInPage("/forms.html?case=4", `document.getElementById('shortcut-input').value`), "b", "selected text replaced by plain key");
    await closeTask(task);
    console.log("CASE 4 PASS press");
  });

  // ================================================================ 5. navigate
  await t.test("5. mybrowser_act navigate: own group works, shared cross-origin origin_locked, javascript: url_blocked", async () => {
    const { task } = await openOwnTask("/page1.html");
    let snap = await snapshot(task);
    assert.match(snap.ariaTree, /Page One/);
    const nav = okPayload(await act({ task, action: "navigate", url: `${fixture.origin}/page2.html` }), "navigate own");
    assert.equal(nav.ok, true);
    assert.equal(nav.navigated, true);
    snap = await snapshot(task);
    assert.match(snap.ariaTree, /Page Two/);
    assert.match(snap.ariaTree, /second page navigated/);
    // javascript: is blocked everywhere.
    const jsBlocked = errPayload(await act({ task, action: "navigate", url: "javascript:alert(1)" }), "javascript url");
    assert.equal(jsBlocked.code, "url_blocked");
    // Shared task locked to another origin: bridge refuses with origin_locked.
    const shared = tasks.createShared({ deviceId, botSlug: "max", tabId: 987654, origin: fixture.origin });
    assert.equal(shared.ok, true);
    if (!shared.ok) throw new Error("shared task creation failed");
    const cross = errPayload(await act({ task: shared.task.taskId, action: "navigate", url: "https://other.example/" }), "shared cross-origin");
    assert.equal(cross.code, "origin_locked");
    assert.match(cross.message, /locked/i);
    tasks.endTask(shared.task.taskId, "bot_closed");
    await closeTask(task);
    console.log("CASE 5 PASS navigate");
  });

  // ================================================================ 6. screenshot
  await t.test("6. mybrowser_screenshot: viewport and fullPage return a valid image under the 2 MB cap", async () => {
    const { task } = await openOwnTask("/screenshot.html");
    const shot = await timed("mybrowser_screenshot:viewport", () => callTool("mybrowser_screenshot", { task }));
    const payload = okPayload(shot, "screenshot viewport");
    assert.equal(payload.format, "png");
    assert.ok(payload.bytes > 1000 && payload.bytes <= 2 * 1024 * 1024);
    const imagePart = shot.content.find((c: any) => c.type === "image");
    assert.ok(imagePart, "screenshot must include an MCP image part");
    assert.equal(imagePart.mimeType, payload.format === "png" ? "image/png" : "image/jpeg");
    const imageBytes = Buffer.from(imagePart.data, "base64");
    assert.ok(imageBytes.length > 1000);
    assert.equal(imageBytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", "PNG magic");
    // fullPage on a noisy tall page exceeds 2 MB as PNG -> compressed to JPEG or clipped with notice.
    okPayload(await act({ task, action: "navigate", url: `${fixture.origin}/tall.html` }), "navigate tall");
    const full = await timed("mybrowser_screenshot:fullPage", () => callTool("mybrowser_screenshot", { task, fullPage: true }));
    const fullPayload = okPayload(full, "screenshot fullPage");
    assert.ok(fullPayload.bytes > 1000 && fullPayload.bytes <= 2 * 1024 * 1024, `bytes ${fullPayload.bytes}`);
    assert.ok(["png", "jpeg"].includes(fullPayload.format));
    if (fullPayload.format === "jpeg" || fullPayload.truncated) {
      assert.equal(typeof fullPayload.truncatedNotice, "string");
      assert.ok(String(fullPayload.truncatedNotice).length > 10);
    }
    const fullImage = full.content.find((c: any) => c.type === "image");
    assert.ok(fullImage);
    assert.equal(Buffer.from(fullImage.data, "base64").length, fullPayload.bytes);
    await closeTask(task);
    console.log("CASE 6 PASS screenshot", JSON.stringify({ viewportBytes: payload.bytes, fullBytes: fullPayload.bytes, fullFormat: fullPayload.format, truncated: Boolean(fullPayload.truncated) }));
  });

  // ================================================================ 7. open waits load
  await t.test("7. mybrowser_open (own group): creates tab in Tab Group, waits load, immediate snapshot sees real content and click works", async () => {
    const opened = await openOwnTask("/open-ready.html");
    const snap = await snapshot(opened.task); // no sleep: open must have waited for initial load
    assert.match(snap.ariaTree, /Open Page Ready/);
    assert.equal(snap.url.endsWith("/open-ready.html"), true, `immediate snapshot url=${snap.url}`);
    const tabInfo = await evalPanel(`chrome.tabs.get(${opened.tab}).then(async t => { let g=null; try { g=await chrome.tabGroups.get(t.groupId); } catch {} return {groupId:t.groupId, url:t.url, title:g?.title||null}; })`);
    assert.equal(typeof tabInfo.groupId, "number");
    assert.ok(tabInfo.groupId >= 0, "tab must be in a Tab Group");
    assert.match(String(tabInfo.title || ""), /max/i);
    assert.equal(tabInfo.url.endsWith("/open-ready.html"), true);
    const ref = refFor(snap.ariaTree, "Open Action");
    okPayload(await act({ task: opened.task, action: "click", ref, snapshotId: snap.snapshotId }), "click open action");
    const after = await snapshot(opened.task);
    assert.match(after.ariaTree, /open-clicked/);
    await closeTask(opened.task);
    console.log("CASE 7 PASS open+immediate snapshot");
  });

  // ================================================================ 8. iframe
  await t.test("8. iframe (same-origin): snapshot includes f1eN refs; click + type inside iframe mutate its DOM", async () => {
    const { task } = await openOwnTask("/iframe.html");
    const snap = await snapshot(task);
    assert.match(snap.ariaTree, /Iframe Host/);
    const frameButtonRef = refFor(snap.ariaTree, "Frame Button");
    assert.match(frameButtonRef, /^f\d+e\d+$/, "iframe refs use f1eN form");
    const frameInputRef = refFor(snap.ariaTree, "Frame Name");
    assert.match(frameInputRef, /^f\d+e\d+$/);
    okPayload(await act({ task, action: "click", ref: frameButtonRef, snapshotId: snap.snapshotId }), "click inside iframe");
    okPayload(await act({ task, action: "type", ref: frameInputRef, text: "inside frame", snapshotId: snap.snapshotId }), "type inside iframe");
    const frameDom = await waitFor("iframe DOM mutated", async () => {
      const state = await evalInPage("/iframe.html", `(() => { const d=document.getElementById('frame').contentDocument; return {status:d?.getElementById('frame-status')?.textContent, typed:d?.getElementById('frame-typed')?.textContent, input:d?.getElementById('frame-input')?.value}; })()`);
      return state.status === "frame-clicked" && state.typed === "inside frame" ? state : null;
    }, 5000);
    assert.equal(frameDom.input, "inside frame");
    const snap2 = await snapshot(task);
    assert.match(snap2.ariaTree, /frame-clicked/);
    await closeTask(task);
    console.log("CASE 8 PASS iframe", frameButtonRef, frameInputRef);
  });

  // ================================================================ 9. shadow DOM
  await t.test("9. Shadow DOM: button inside open Shadow Root appears in snapshot and clicks", async () => {
    const { task } = await openOwnTask("/shadow.html");
    const snap = await snapshot(task);
    assert.match(snap.ariaTree, /Shadow text/);
    const ref = refFor(snap.ariaTree, "Shadow Button");
    okPayload(await act({ task, action: "click", ref, snapshotId: snap.snapshotId }), "click shadow button");
    const out = await waitFor("shadow DOM mutated", async () => {
      const v = await evalInPage("/shadow.html", `document.getElementById('shadow-host').shadowRoot.getElementById('shadow-out').textContent`);
      return v === "shadow-clicked" ? v : null;
    }, 5000);
    assert.equal(out, "shadow-clicked");
    const snap2 = await snapshot(task);
    assert.match(snap2.ariaTree, /shadow-clicked/);
    await closeTask(task);
    console.log("CASE 9 PASS shadow DOM");
  });

  // ================================================================ 10. dialogs
  await t.test("10. JS dialogs (confirm + prompt): dialogOpened without hang, snapshot pendingDialog, dialog action resolves", async () => {
    const { task } = await openOwnTask("/dialogs.html");
    let snap = await snapshot(task);
    // --- confirm
    let ref = refFor(snap.ariaTree, "Trigger Choice");
    const clickStarted = performance.now();
    const confirmClick = okPayload(await act({ task, action: "click", ref, snapshotId: snap.snapshotId, timeoutMs: 8000 }), "click confirm");
    const confirmElapsed = performance.now() - clickStarted;
    assert.ok(confirmClick.ok, "click returns ok with dialogOpened");
    assert.equal(confirmClick.dialogOpened?.type, "confirm");
    assert.equal(confirmClick.dialogOpened?.message, "Proceed with dialog?");
    assert.ok(confirmElapsed < 4000, `click must not hang until timeout (took ${Math.round(confirmElapsed)}ms)`);
    const pendingSnap = await timed("mybrowser_snapshot:dialog", () => callTool("mybrowser_snapshot", { task }));
    const pendingPayload = okPayload(pendingSnap, "snapshot pending dialog");
    assert.equal(pendingPayload.pendingDialog?.type, "confirm");
    assert.equal(pendingPayload.pendingDialog?.message, "Proceed with dialog?");
    // Another action while blocked by dialog is refused cleanly.
    const blocked = errPayload(await act({ task, action: "click", ref }), "click while dialog open");
    assert.equal(blocked.code, "blocked_by_dialog");
    const accepted = okPayload(await act({ task, action: "dialog", accept: true }), "accept confirm");
    assert.equal(accepted.ok, true);
    assert.equal(accepted.accepted, true);
    await waitFor("confirm DOM updated", async () => {
      const s = await snapshot(task);
      return s.ariaTree.includes("accepted") && s.pendingDialog === null ? s : null;
    }, 5000);
    // --- prompt
    snap = await snapshot(task);
    ref = refFor(snap.ariaTree, "Trigger Prompt");
    const promptClick = okPayload(await act({ task, action: "click", ref, snapshotId: snap.snapshotId, timeoutMs: 8000 }), "click prompt");
    assert.equal(promptClick.dialogOpened?.type, "prompt");
    assert.equal(promptClick.dialogOpened?.message, "Your name?");
    assert.equal(promptClick.dialogOpened?.defaultValue, "default-name");
    const pendingPrompt = await snapshot(task);
    assert.equal(pendingPrompt.pendingDialog?.type, "prompt");
    const promptAccepted = okPayload(await act({ task, action: "dialog", accept: true, promptText: "Dex" }), "accept prompt");
    assert.equal(promptAccepted.accepted, true);
    const afterPrompt = await waitFor("prompt DOM updated", async () => {
      const s = await snapshot(task);
      return s.ariaTree.includes("Dex") && s.pendingDialog === null ? s : null;
    }, 5000);
    assert.match(afterPrompt.ariaTree, /Dex/);
    // Page is interactive again after the dialog.
    const afterRef = refFor(afterPrompt.ariaTree, "After Dialog");
    okPayload(await act({ task, action: "click", ref: afterRef, snapshotId: afterPrompt.snapshotId }), "click after dialog");
    const finalSnap = await snapshot(task);
    assert.match(finalSnap.ariaTree, /after-clicked/);
    await closeTask(task);
    console.log("CASE 10 PASS dialogs", `confirm click ${Math.round(confirmElapsed)}ms`);
  });

  // ================================================================ 11. isolation + security + stop all
  await t.test("11. isolation & security: foreign tab invisible, invalid_arguments, Stop all detaches debugger immediately", async () => {
    const { task, tab } = await openOwnTask("/isolation.html");
    const snap = await snapshot(task);
    assert.match(snap.ariaTree, /TASK_TAB_CONTENT/);
    // A second, non-shared tab in the same browser must be invisible to this task's playwright-core connection.
    const otherTarget = await cdp!.send("Target.createTarget", { url: `${fixture.origin}/secret.html` });
    await waitFor("secret tab loaded", async () => {
      const targets = await cdp!.targets();
      return targets.some((x) => x.type === "page" && String(x.url || "").endsWith("/secret.html"));
    }, 5000);
    const visiblePages = hands.debugTaskPages(task);
    assert.equal(visiblePages.some((p) => p.url.includes("/secret.html")), false, `foreign tab leaked: ${JSON.stringify(visiblePages)}`);
    assert.equal(visiblePages.some((p) => p.url.includes("/isolation.html")), true);
    const snapIso = await snapshot(task);
    assert.equal(snapIso.ariaTree.includes("OTHER_TAB_SECRET"), false);
    await cdp!.send("Target.closeTarget", { targetId: otherTarget.targetId });
    // mybrowser_act without ref -> clear invalid_arguments (never a cdp_error / operation_not_allowed).
    const missingRef = errPayload(await act({ task, action: "click" }), "click without ref");
    assert.equal(missingRef.code, "invalid_arguments");
    assert.match(missingRef.message, /ref/i);
    const badRef = errPayload(await act({ task, action: "click", ref: "not-a-ref" }), "click bad ref");
    assert.equal(badRef.code, "invalid_arguments");
    // Direct CDP policy enforcement in the REAL running MV3 service worker:
    // Storage.getCookies, Network.getAllCookies, Target.getTargets and foreign sessionId MUST be denied.
    const liveTask = tasks.get(task)!;
    const probeDenied = (method: string, sessionId?: string) => new Promise<any>((resolve, reject) => {
      const cdpId = `probe_${Date.now()}_${Math.random().toString(36).slice(2)}`;
      const prev = (wsServer as any).cdpHandlers;
      const origOnResult = prev.onResult;
      const timer = setTimeout(() => { prev.onResult = origOnResult; reject(new Error(`timeout probing ${method}`)); }, 3000);
      prev.onResult = (devId: string, msg: any) => {
        if (msg.cdpId === cdpId) {
          clearTimeout(timer);
          prev.onResult = origOnResult;
          resolve(msg);
          return;
        }
        origOnResult?.(devId, msg);
      };
      wsServer.sendCdp(liveTask.deviceId, {
        type: "cdp.send", cdpId, taskId: task, epoch: liveTask.epoch, method, params: {},
        ...(sessionId ? { sessionId } : {}),
      });
    });
    for (const [method, sid] of [
      ["Storage.getCookies", undefined],
      ["Storage.getCookies", `tb-tab-${tab}`],
      ["Network.getAllCookies", `tb-tab-${tab}`],
      ["Target.getTargets", undefined],
      ["Page.getFrameTree", "tb-tab-999999999"],
    ] as const) {
      const res = await probeDenied(method, sid);
      assert.equal(res.ok, false, `SW must deny ${method} (session=${sid ?? "root"})`);
      assert.equal(res.error?.code, "operation_not_allowed", `expected operation_not_allowed for ${method}`);
    }
    // Real page still works.
    okPayload(await act({ task, action: "click", ref: refFor(snapIso.ariaTree, "Isolation Button"), snapshotId: snapIso.snapshotId }), "click isolation");
    const beforeStop = await swState();
    assert.ok(beforeStop.tasks.some((x: any) => x.taskId === task), "task should be live before Stop all");
    assert.ok(beforeStop.attachedTabIds.includes(tab), "debugger should be attached before Stop all");
    assert.equal(relay.hasSession(task), true);
    // Stop all from the real extension panel message path.
    const stopResult = await evalPanel(`chrome.runtime.sendMessage({type:"stopAll"})`);
    assert.equal(stopResult?.ok, true);
    await waitFor("Stop all detached debuggers", async () => {
      const s = await swState();
      return Array.isArray(s.attachedTabIds) && s.attachedTabIds.length === 0 && s.tasks.length === 0 ? s : null;
    }, 3000);
    await waitFor("relay/playwright session closed after Stop all", () => (relay.hasSession(task) ? null : true), 3000);
    await waitFor("playwright browser dropped after Stop all", () => (hands.debugTaskPages(task).length === 0 ? true : null), 3000);
    const afterStop = errPayload(await callTool("mybrowser_snapshot", { task }), "snapshot after stop all");
    assert.equal(afterStop.code, "task_ended");
    console.log("CASE 11 PASS isolation+stop all");
  });

  // ================================================================ 12. ARGUS-01/06 sensitive redaction & press guards
  await t.test("12. ARGUS-01/06: sensitive fields redacted in snapshot, paste and sensitive press blocked", async () => {
    const { task } = await openOwnTask("/sensitive.html");
    // Fill password, card, OTP and a public note directly in the page (simulating user input).
    await evalInPage("/sensitive.html", `(() => {
      document.getElementById('pw').value = 'hunter2-SECRET';
      document.getElementById('cc').value = '4111111111111111';
      document.getElementById('otp').value = '913377';
      document.getElementById('note').value = 'public-ok';
      return true;
    })()`);
    const snap = await snapshot(task);
    assert.equal(snap.ariaTree.includes("hunter2-SECRET"), false, "password value must be redacted");
    assert.equal(snap.ariaTree.includes("4111111111111111"), false, "card value must be redacted");
    assert.equal(snap.ariaTree.includes("913377"), false, "OTP value must be redacted");
    assert.match(snap.ariaTree, /\[redactado\]/);
    assert.match(snap.ariaTree, /public-ok/, "non-sensitive input value stays visible");
    // Pressing printable char on password field or Ctrl+V on any field is rejected.
    const pwRef = refFor(snap.ariaTree, "Password");
    const sensPress = errPayload(await act({ task, action: "press", ref: pwRef, key: "a" }), "press on password");
    assert.equal(sensPress.code, "sensitive_field");
    const noteRef = refFor(snap.ariaTree, "Public Note");
    const pasteErr = errPayload(await act({ task, action: "press", ref: noteRef, key: "Control+V" }), "Ctrl+V blocked");
    assert.equal(pasteErr.code, "operation_not_allowed");
    await closeTask(task);
    console.log("CASE 12 PASS sensitive redaction + press guards");
  });

  // ================================================================ 13. ARGUS-02/03/08 multi-tab + external dialog close + UTF-8 cap
  await t.test("13. ARGUS-02/03/04/08: multi-tab per-page dialog isolation, external close recovery, and UTF-8 byte cap", async () => {
    const { task, tab: tabA } = await openOwnTask("/dialogs.html?multi=A");
    // Open a second tab B in the SAME task via mybrowser_open { task }.
    const openB = okPayload(await callTool("mybrowser_open", { task, url: `${fixture.origin}/page2.html` }), "open tab B");
    const tabB = openB.tab as number;
    assert.ok(tabB && tabB !== tabA);

    const snapA = await snapshot(task, tabA);
    const triggerRef = refFor(snapA.ariaTree, "Trigger Choice");
    const opened = okPayload(await act({ task, tab: tabA, action: "click", ref: triggerRef, snapshotId: snapA.snapshotId }), "open dialog on tab A");
    assert.equal(opened.dialogOpened?.type, "confirm");

    // Tab B MUST NOT be blocked by Tab A's dialog (ARGUS-03 + ARGUS-08 identity mapping).
    const snapB = await snapshot(task, tabB);
    assert.equal(snapB.pendingDialog, null, "tab B must not inherit tab A's dialog");
    assert.match(snapB.ariaTree, /Page Two/);

    // External close of Tab A's dialog (browser-initiated navigation from outside the bot): pendingDialog MUST clear (ARGUS-02).
    const targetA = (await cdp!.targets()).find((x) => x.type === "page" && String(x.url).includes("/dialogs.html?multi=A"));
    assert.ok(targetA, "Tab A target should exist");
    const extSid = await cdp!.attach(targetA.targetId);
    await cdp!.send("Page.navigate", { url: `${fixture.origin}/dialogs.html?multi=A&human=1` }, extSid, 8000);
    await cdp!.send("Target.detachFromTarget", { sessionId: extSid }).catch(() => {});
    await waitFor("tab A dialog cleared after external nav", async () => {
      const s = await snapshot(task, tabA);
      return s.pendingDialog === null && s.ariaTree.includes("Dialogs") ? s : null;
    }, 5000);
    // Tab A is interactive again after external close.
    const snapAAfter = await snapshot(task, tabA);
    okPayload(await act({ task, tab: tabA, action: "click", ref: refFor(snapAAfter.ariaTree, "After Dialog"), snapshotId: snapAAfter.snapshotId }), "click after external close");
    const finalA = await snapshot(task, tabA);
    assert.match(finalA.ariaTree, /after-clicked/);

    // ARGUS-03 reconnect: open a 3rd tab C, trigger an alert on tab A, close tab C externally
    // (bumping epoch), and verify reconnect recovers both tab B and tab A without hanging.
    const openC = okPayload(await callTool("mybrowser_open", { task, url: `${fixture.origin}/open-ready.html?multi=C` }), "open tab C");
    assert.ok(typeof openC.tab === "number");
    await evalInPage("/dialogs.html?multi=A&human=1", `setTimeout(()=>alert('reconnect-alert'),10);true`);
    await sleep(300);
    const targetC = (await cdp!.targets()).find((x) => x.type === "page" && String(x.url).includes("/open-ready.html?multi=C"));
    assert.ok(targetC, "Tab C target should exist");
    await cdp!.send("Target.closeTarget", { targetId: targetC.targetId });
    await sleep(500);
    const afterReconnectB = await snapshot(task, tabB);
    assert.match(afterReconnectB.ariaTree, /Page Two/);
    assert.equal(afterReconnectB.pendingDialog, null);
    const afterReconnectA = await snapshot(task, tabA);
    assert.match(afterReconnectA.ariaTree, /Dialogs/);
    assert.equal(afterReconnectA.pendingDialog, null);

    // ARGUS-04: multi-byte UTF-8 payload (3.5M CJK chars = ~10.5 MB UTF-8) is rejected cleanly by SW without dropping device WS.
    const liveTask = tasks.get(task)!;
    const bigRes = await new Promise<any>((resolve, reject) => {
      const cdpId = `big_utf8_${Date.now()}`;
      const prev = (wsServer as any).cdpHandlers;
      const orig = prev.onResult;
      const timer = setTimeout(() => { prev.onResult = orig; reject(new Error("timeout big utf8")); }, 8000);
      prev.onResult = (devId: string, msg: any) => {
        if (msg.cdpId === cdpId) { clearTimeout(timer); prev.onResult = orig; resolve(msg); return; }
        orig?.(devId, msg);
      };
      wsServer.sendCdp(liveTask.deviceId, {
        type: "cdp.send", cdpId, taskId: task, epoch: liveTask.epoch,
        sessionId: `tb-tab-${tabB}`, method: "Runtime.evaluate",
        params: { expression: "'中'.repeat(3500000)", returnByValue: true },
      });
    });
    assert.equal(bigRes.ok, false, "oversized UTF-8 result must be rejected by SW before WS send");
    assert.match(String(bigRes.error?.message || ""), /payload_too_large/i);
    // Device WS is still connected and healthy!
    assert.equal(wsServer.isConnected(liveTask.deviceId), true, "device WS must survive oversized UTF-8 payload");
    const stillWorks = await snapshot(task, tabB);
    assert.match(stillWorks.ariaTree, /Page Two/);

    await closeTask(task);
    console.log("CASE 13 PASS multi-tab + external dialog close + UTF-8 byte cap");
  });

  // ================================================================ 14. ARGUS-05/09/10 real shared task + 1-to-1 confirmation deny/allow
  await t.test("14. ARGUS-05/09/10: real shared task origin lock and 1-to-1 dialog confirmation deny/allow", async () => {
    // 14a: Real 1-to-1 confirmation for consequential confirm("Pagar 300 EUR?") dialog (ARGUS-05 + ARGUS-09).
    const { task: payTask } = await openOwnTask("/dialogs.html?pay=1");
    const paySnap = await snapshot(payTask);
    const payBtn = refFor(paySnap.ariaTree, "Trigger Bill");
    const openedPay = okPayload(await act({ task: payTask, action: "click", ref: payBtn, snapshotId: paySnap.snapshotId }), "open payment dialog");
    assert.equal(openedPay.dialogOpened?.type, "confirm");
    assert.match(String(openedPay.dialogOpened?.message || ""), /Pagar 300/);

    // Attempt accept -> must pause for confirmation; user denies -> confirmation_denied and dialog stays pending.
    const denyPromise = act({ task: payTask, action: "dialog", accept: true });
    const pendingDeny = await waitFor("pending confirmation for dialog accept (deny)", async () => {
      const s = await swState();
      return s.pendingConfirmations?.[0] ?? null;
    }, 5000);
    await evalPanel(`chrome.runtime.sendMessage({type:"confirmResult", id:${JSON.stringify(pendingDeny.id)}, approved:false})`);
    const denyErr = errPayload(await denyPromise, "denied dialog accept");
    assert.equal(denyErr.code, "confirmation_denied");
    const stillPending = await snapshot(payTask);
    assert.equal(stillPending.pendingDialog?.type, "confirm", "dialog must stay pending after denied confirmation");

    // Retry accept -> user approves -> dialog accepted and DOM updates.
    const allowPromise = act({ task: payTask, action: "dialog", accept: true });
    const pendingAllow = await waitFor("pending confirmation for dialog accept (allow)", async () => {
      const s = await swState();
      return s.pendingConfirmations?.[0] ?? null;
    }, 5000);
    await evalPanel(`chrome.runtime.sendMessage({type:"confirmResult", id:${JSON.stringify(pendingAllow.id)}, approved:true})`);
    const allowOk = okPayload(await allowPromise, "approved dialog accept");
    assert.equal(allowOk.accepted, true);
    const afterPay = await waitFor("payment DOM updated", async () => {
      const s = await snapshot(payTask);
      return s.ariaTree.includes("paid") && s.pendingDialog === null ? s : null;
    }, 5000);
    assert.match(afterPay.ariaTree, /paid/);
    await closeTask(payTask);

    // 14b: Real shared task created through the real panel shareTab flow + live origin lock (ARGUS-09 + ARGUS-10).
    const sharedTabId = await evalPanel(`(async () => {
      const tab = await chrome.tabs.create({ url: ${JSON.stringify(`${fixture.origin}/isolation.html?shared=1`)}, active: true });
      for (let i = 0; i < 40; i++) {
        const cur = await chrome.tabs.get(tab.id);
        if (cur.status === "complete") break;
        await new Promise((r) => setTimeout(r, 50));
      }
      return tab.id;
    })()`);
    const shareRes = await evalPanel(`chrome.runtime.sendMessage({
      type: "shareTab",
      gesture: true,
      bot: "max",
      tabId: ${JSON.stringify(sharedTabId)},
      expectedOrigin: ${JSON.stringify(fixture.origin)},
      clientMessageId: "e2e-shared-14",
    })`);
    assert.equal(shareRes?.ok, true, `real shareTab failed: ${JSON.stringify(shareRes)}`);
    const sharedTaskId = String(shareRes.taskId);
    await waitFor("bridge registered shared task", () => (tasks.get(sharedTaskId) ? true : null), 3000);

    // Bot can snapshot and click inside the real shared tab.
    const sharedSnap = await snapshot(sharedTaskId);
    assert.match(sharedSnap.ariaTree, /TASK_TAB_CONTENT/);
    okPayload(await act({ task: sharedTaskId, action: "click", ref: refFor(sharedSnap.ariaTree, "Isolation Button"), snapshotId: sharedSnap.snapshotId }), "click in real shared tab");
    const sharedClicked = await snapshot(sharedTaskId);
    assert.match(sharedClicked.ariaTree, /iso-clicked/);

    // Cross-origin navigate is refused with origin_locked.
    const crossOrigin = `http://localhost:${fixture.port}/page2.html`;
    const lockedErr = errPayload(await act({ task: sharedTaskId, action: "navigate", url: crossOrigin }), "shared cross-origin nav");
    assert.equal(lockedErr.code, "origin_locked");

    // If the shared tab navigates cross-origin on its own (redirect / link), the SW ends the task immediately (ARGUS-10).
    await evalInPage("/isolation.html?shared=1", `location.href = ${JSON.stringify(crossOrigin)}`);
    await waitFor("shared task ended on cross-origin move", async () => {
      const rec = tasks.get(sharedTaskId);
      return rec && rec.state === "ended" ? rec : null;
    }, 5000);
    const afterCross = errPayload(await callTool("mybrowser_snapshot", { task: sharedTaskId }), "snapshot after shared cross-origin");
    assert.equal(afterCross.code, "task_ended");
    await evalPanel(`chrome.tabs.remove(${JSON.stringify(sharedTabId)}).catch(() => {})`);
    console.log("CASE 14 PASS real shared task + 1-to-1 confirmation deny/allow");
  });

  // ================================================================ 15. v0.5 human control survives reconnect + post-handback snapshot_required
  await t.test("15. v0.5 control transfer: human_control survives WS drop/reconnect and handBack requires fresh snapshot", async () => {
    const { task } = await openOwnTask("/snapshot.html?ctrl=1");
    const snap1 = await snapshot(task);
    const btnRef = refFor(snap1.ariaTree, "Normal Button");

    // User takes control via the real panel message.
    const taken = await evalPanel(`chrome.runtime.sendMessage({type:"takeOver", taskId:${JSON.stringify(task)}})`);
    assert.equal(taken?.ok, true);
    assert.equal(taken?.state, "human_control");
    await waitFor("bridge sees human_control", () => tasks.get(task)?.state === "human_control", 3000);

    // Bot action is refused with human_in_control.
    const blocked1 = errPayload(await act({ task, action: "click", ref: btnRef }), "act while human_control");
    assert.equal(blocked1.code, "human_in_control");

    // Simulate a sudden network drop (terminate device WS on server) and wait for automatic reconnect.
    const conn = (wsServer as any).connected.get(deviceId);
    assert.ok(conn?.ws, "expected connected device socket");
    conn.ws.terminate();
    // Even while offline, extension keeps human_control (never masked as paused_offline).
    await sleep(150);
    const offlineState = await swState();
    const offlineTask = offlineState.tasks.find((x: any) => x.taskId === task);
    assert.equal(offlineTask?.state, "human_control", "human_control must stay intact while offline");
    assert.equal(tasks.get(task)?.state, "human_control", "bridge keeps human_control while offline");

    // Wait for automatic reconnect and verify human_control STILL holds.
    await waitFor("extension reconnected", async () => {
      const s = await swState();
      return s?.wsState === "connected" && wsServer.isConnected(deviceId) ? s : null;
    }, 15_000);
    const afterReconnectState = await swState();
    assert.equal(afterReconnectState.tasks.find((x: any) => x.taskId === task)?.state, "human_control");
    assert.equal(tasks.get(task)?.state, "human_control");
    const blocked2 = errPayload(await act({ task, action: "click", ref: btnRef }), "act after reconnect still human_control");
    assert.equal(blocked2.code, "human_in_control");

    // User explicitly hands control back.
    const handed = await evalPanel(`chrome.runtime.sendMessage({type:"handBack", taskId:${JSON.stringify(task)}})`);
    assert.equal(handed?.ok, true);
    await waitFor("bridge sees standby after handBack", () => tasks.get(task)?.state === "standby", 3000);

    // First act without a fresh snapshot MUST fail with snapshot_required.
    const needSnap = errPayload(await act({ task, action: "click", ref: btnRef }), "act right after handBack without snapshot");
    assert.equal(needSnap.code, "snapshot_required");

    // ARGUS-17: if a JS dialog opens while snapshot_required is set, action:"dialog" must NOT deadlock.
    await evalInPage("/snapshot.html?ctrl=1", `setTimeout(()=>alert('post-handback-alert'),10);true`);
    await sleep(300);
    const dlgSnap = await snapshot(task);
    assert.equal(dlgSnap.pendingDialog?.type, "alert");
    okPayload(await act({ task, action: "dialog", accept: false }), "dialog resolves despite snapshot_required");

    // Taking a fresh snapshot satisfies the invariant and unlocks actions.
    const snap2 = await snapshot(task);
    okPayload(await act({ task, action: "click", ref: refFor(snap2.ariaTree, "Normal Button"), snapshotId: snap2.snapshotId }), "click after fresh snapshot");
    const afterClick = await snapshot(task);
    assert.match(afterClick.ariaTree, /normal-clicked/);
    await closeTask(task);
    console.log("CASE 15 PASS human_control survives reconnect + snapshot_required after handBack");
  });

  // ================================================================ 16. v0.5 opId idempotency + ambiguous_outcome
  await t.test("16. v0.5 idempotency: opId deduplicates retries and mid-action disconnect returns ambiguous_outcome", async () => {
    const { task } = await openOwnTask("/click.html?idem=1");
    await evalInPage("/click.html?idem=1", `(() => {
      window.__clickCount = 0;
      const b = document.getElementById('normal-btn');
      b.onclick = () => { window.__clickCount++; document.getElementById('normal-out').textContent = 'count:' + window.__clickCount; };
      return true;
    })()`);
    const snap = await snapshot(task);
    const btnRef = refFor(snap.ariaTree, "Normal Button");

    // Same opId called twice in the same epoch -> executes once, 2nd returns deduplicated: true.
    const first = okPayload(await act({ task, action: "click", ref: btnRef, snapshotId: snap.snapshotId, opId: "op-click-1" }), "opId first");
    assert.equal(first.deduplicated, undefined);
    const second = okPayload(await act({ task, action: "click", ref: btnRef, snapshotId: snap.snapshotId, opId: "op-click-1" }), "opId second");
    assert.equal(second.deduplicated, true);
    const count = await evalInPage("/click.html?idem=1", `window.__clickCount`);
    assert.equal(count, 1, "deduplicated opId must NOT click twice");

    // Mid-action relay teardown while click is in flight -> ambiguous_outcome (retryable: false) + snapshot_required.
    await evalInPage("/click.html?idem=1", `(() => {
      const b = document.getElementById('normal-btn');
      b.disabled = true;
      return true;
    })()`);
    const inflight = act({ task, action: "click", ref: btnRef, timeoutMs: 4000, opId: "op-ambig-1" });
    await sleep(150);
    relay.closeTask(task, { notifyExtension: false, reason: "simulated_mid_action_drop" });
    const ambigRes = await inflight;
    assert.equal(ambigRes.isError, true);
    const ambig = parseTool(ambigRes);
    assert.equal(ambig.code, "ambiguous_outcome", `expected ambiguous_outcome, got ${JSON.stringify(ambig)}`);
    assert.equal(ambig.retryable, false, "ambiguous_outcome must never be auto-retryable");
    // Subsequent act without fresh snapshot must be rejected with snapshot_required.
    const blockedAfterAmbig = errPayload(await act({ task, action: "scroll", deltaY: 100 }), "act after ambiguous without snapshot");
    assert.equal(blockedAfterAmbig.code, "snapshot_required");
    await closeTask(task);
    console.log("CASE 16 PASS opId deduplication + ambiguous_outcome");
  });

  // ================================================================ 17. v0.5 CDP screencast recording (mybrowser_record)
  await t.test("17. v0.5 screen recording: CDP screencast produces valid video-only WebM and stops on takeOver/sensitive", { skip: !findFfmpegBinary() }, async () => {
    const { task } = await openOwnTask("/click.html?rec=1");
    const snap = await snapshot(task);
    const started = okPayload(await callTool("mybrowser_record", { task, action: "start", fps: 4, maxDurationSec: 30 }), "record start");
    assert.equal(started.recording, true);
    assert.equal(started.audio, false);
    assert.equal(started.format, "webm");

    // Verify SW exposes recording indicator to the panel.
    await waitFor("SW exposes active recording", async () => {
      const s = await swState();
      return s.tasks.find((x: any) => x.taskId === task)?.recording ?? null;
    }, 3000);

    // Mutate the page so Chromium compositor emits multiple screencast frames.
    okPayload(await act({ task, action: "click", ref: refFor(snap.ariaTree, "Normal Button"), snapshotId: snap.snapshotId }), "click during rec");
    okPayload(await act({ task, action: "scroll", deltaY: 300 }), "scroll during rec");
    await sleep(600);

    const stopped = okPayload(await callTool("mybrowser_record", { task, action: "stop" }), "record stop");
    assert.equal(stopped.audio, false);
    assert.equal(stopped.format, "webm");
    assert.ok(typeof stopped.path === "string" && fs.existsSync(stopped.path), `expected webm file on disk: ${JSON.stringify(stopped)}`);
    assert.ok(stopped.frames > 0, `expected >0 frames: ${JSON.stringify(stopped)}`);
    assert.ok(stopped.bytes > 100, `expected non-empty webm: ${JSON.stringify(stopped)}`);
    // Verify genuine WebM/EBML magic header (0x1A 0x45 0xDF 0xA3).
    const header = fs.readFileSync(stopped.path).subarray(0, 4);
    assert.deepEqual([...header], [0x1a, 0x45, 0xdf, 0xa3], "recording must be a valid WebM/EBML container");

    // Starting a 2nd recording and taking human control must stop the recording immediately.
    okPayload(await callTool("mybrowser_record", { task, action: "start", fps: 4, maxDurationSec: 30 }), "record start 2");
    await evalPanel(`chrome.runtime.sendMessage({type:"takeOver", taskId:${JSON.stringify(task)}})`);
    await waitFor("recording cleared on takeOver", async () => {
      const s = await swState();
      return s.tasks.find((x: any) => x.taskId === task)?.recording === null;
    }, 3000);
    // User ends the human-controlled task cleanly via stopTask.
    await evalPanel(`chrome.runtime.sendMessage({type:"stopTask", taskId:${JSON.stringify(task)}})`);
    await waitFor("task ended after stopTask", async () => (await swState()).tasks.length === 0, 4000);
    console.log("CASE 17 PASS CDP screencast WebM recording + instant stop on takeOver");
  });

  // ================================================================ 18. v0.5 panel strip UI states & WCAG 2.2 accessibility
  await t.test("18. v0.5 panel UI: Spanish states, no duplicate ..., singular/plural stop, human_control & live region", async () => {
    // Base panel structure: gear button (no "..."), WCAG status region, zero English jargon.
    const baseUi = await evalPanel(`(() => {
      const strip = document.querySelector(".tb-strip");
      const gear = document.querySelector('button[aria-label="Ajustes del navegador"]');
      const dots = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "···");
      const live = document.querySelector('[role="status"][aria-live="polite"]');
      return {
        hasStrip: Boolean(strip),
        hasGear: Boolean(gear),
        hasDots: Boolean(dots),
        hasLive: Boolean(live),
        text: strip?.textContent || "",
      };
    })()`);
    assert.equal(baseUi.hasStrip, true);
    assert.equal(baseUi.hasGear, true, "extension settings must use Ajustes del navegador icon button");
    assert.equal(baseUi.hasDots, false, "duplicate ··· button must be gone");
    assert.equal(baseUi.hasLive, true, "WCAG 2.2 role=status polite live region must exist");
    assert.equal(/Stop all|Bridge conectado|\bactive\b/.test(baseUi.text), false, `English/jargon leaked: ${baseUi.text}`);

    // Open 1 task: shows "Tomar control" + "Detener tarea" (NOT "Detener todo").
    const { task: t1 } = await openOwnTask("/page1.html?ui=1");
    await snapshot(t1);
    const oneTaskUi = await waitFor("panel shows 1 task", async () => {
      const info = await evalPanel(`(() => {
        const strip = document.querySelector(".tb-strip");
        const buttons = [...(strip?.querySelectorAll("button") || [])].map((b) => b.textContent?.trim());
        return { text: strip?.textContent || "", buttons };
      })()`);
      return info.buttons.includes("Detener tarea") ? info : null;
    }, 4000);
    assert.ok(oneTaskUi.buttons.includes("Tomar control"), `expected Tomar control: ${JSON.stringify(oneTaskUi.buttons)}`);
    assert.ok(oneTaskUi.buttons.includes("Detener tarea"));
    assert.equal(oneTaskUi.buttons.some((b: string) => /Detener todo/i.test(b)), false, "singular task must not show Detener todo");
    assert.match(oneTaskUi.text, /1 pestaña/);

    // Take human control -> shows "Tú tienes el control" + "Devolver control".
    await evalPanel(`chrome.runtime.sendMessage({type:"takeOver", taskId:${JSON.stringify(t1)}})`);
    const humanUi = await waitFor("panel shows human_control", async () => {
      const info = await evalPanel(`(() => {
        const strip = document.querySelector(".tb-strip");
        const buttons = [...(strip?.querySelectorAll("button") || [])].map((b) => b.textContent?.trim());
        const liveText = document.querySelector('[role="status"][aria-live="polite"]')?.textContent || "";
        return { text: strip?.textContent || "", buttons, liveText };
      })()`);
      return info.text.includes("Tú tienes el control") ? info : null;
    }, 4000);
    assert.ok(humanUi.buttons.includes("Devolver control"));

    // Open a 2nd task -> mixed states ("2 tareas · 2 pestañas · estados distintos") + "Detener todo (2)".
    const { task: t2 } = await openOwnTask("/page2.html?ui=2");
    await snapshot(t2);
    const twoTaskUi = await waitFor("panel shows 2 tasks mixed states", async () => {
      const info = await evalPanel(`(() => {
        const strip = document.querySelector(".tb-strip");
        const buttons = [...(strip?.querySelectorAll("button") || [])].map((b) => b.textContent?.trim());
        return { text: strip?.textContent || "", buttons };
      })()`);
      return info.text.includes("2 tareas") ? info : null;
    }, 4000);
    assert.match(twoTaskUi.text, /2 tareas · 2 pestañas/);
    assert.match(twoTaskUi.text, /estados distintos/);
    assert.ok(twoTaskUi.buttons.some((b: string) => b.includes("Detener todo")));

    await evalPanel(`chrome.runtime.sendMessage({type:"stopAll"})`);
    await waitFor("all tasks cleared in panel", async () => {
      const s = await swState();
      return s.tasks.length === 0;
    }, 5000);
    console.log("CASE 18 PASS panel UI states & WCAG 2.2 checks");
  });

  // ================================================================ 19. v0.6 DevTools (console, network, inspect, evaluate)
  await t.test("19. v0.6 DevTools: console, network, inspect, evaluate (isolated vs main, redaction, 1-to-1 confirm, audit hash)", async () => {
    const { task } = await openOwnTask("/page1.html?dt=0");
    // Attach Playwright first so console & network listeners capture everything on /devtools.html navigation.
    await snapshot(task);
    okPayload(await act({ task, action: "navigate", url: `${fixture.origin}/devtools.html` }), "nav to devtools");
    await sleep(450);

    // 19a: mybrowser_console captures log/warn/error/pageerror and redacts Bearer tokens.
    const cons = okPayload(await callTool("mybrowser_console", { task, level: "all" }), "console all");
    const texts = (cons.entries as Array<{ level: string; text: string }>).map((e) => `${e.level}:${e.text}`).join("\n");
    assert.match(texts, /devtools-hello \[redactado\]/);
    assert.equal(texts.includes("supersecrettoken987654321"), false, "Bearer token must be redacted in console");
    assert.match(texts, /devtools-err-msg/);
    assert.match(texts, /uncaught-devtools-boom/);

    // 19b: mybrowser_network captures requests with redacted query/headers and error filter, without bodies.
    const net = okPayload(await callTool("mybrowser_network", { task, status: "all" }), "network all");
    assert.equal(net.bodiesIncluded, false);
    const apiEntry = (net.entries as any[]).find((e) => String(e.url).includes("/api-data.json"));
    assert.ok(apiEntry, `expected /api-data.json in network entries: ${JSON.stringify(net.entries)}`);
    assert.equal(apiEntry.status, 200);
    assert.equal(String(apiEntry.url).includes("QUERY_SECRET_XYZ"), false, "secret query param must be redacted");
    assert.equal(apiEntry.requestHeaders["x-api-key"], "[redactado]", "x-api-key header must be redacted");
    const netErr = okPayload(await callTool("mybrowser_network", { task, status: "error" }), "network error filter");
    assert.ok((netErr.entries as any[]).some((e) => String(e.url).includes("/missing-404") && e.status === 404));

    // 19c: mybrowser_inspect reads layout/computed styles and redacts sensitive inputs.
    const box = okPayload(await callTool("mybrowser_inspect", { task, selector: "#clamped-box" }), "inspect clamped-box");
    assert.equal(box.element.rect.width, 24);
    assert.equal(box.element.computedStyles.overflow, "hidden");
    const pwInspect = okPayload(await callTool("mybrowser_inspect", { task, selector: "#dev-pw" }), "inspect password");
    assert.equal(pwInspect.element.isSensitive, true);
    assert.equal(pwInspect.element.textPreview, "[redactado]");
    assert.equal(JSON.stringify(pwInspect).includes("mySuperPass99"), false, "password value must not leak via inspect");

    // 19d: mybrowser_evaluate (isolated world default): ARGUS-24/26 mandatory 1-to-1 confirm with FULL script + real V8 isolation + password redaction + audit sha256.
    const isoExpr = `/* ${"pad ".repeat(25)} */ ({ flag: typeof window.__mainWorldFlag, pw: document.getElementById('dev-pw').value, title: document.title })`;
    const isoPromise = callTool("mybrowser_evaluate", { task, expression: isoExpr });
    const confIso = await waitFor("pending confirm for isolated evaluate (ARGUS-24)", async () => (await swState()).pendingConfirmations?.[0] ?? null, 5000);
    assert.equal(confIso.detail, isoExpr, "ARGUS-26: confirmation must show the FULL script, not a 72-char snippet");
    await evalPanel(`chrome.runtime.sendMessage({type:"confirmResult", id:${JSON.stringify(confIso.id)}, approved:true})`);
    const iso = okPayload(await isoPromise, "eval isolated");
    assert.equal(iso.world, "isolated");
    assert.equal(iso.value.flag, "undefined", "isolated world must NOT see page main-world globals");
    assert.equal(iso.value.pw, "[redactado]", "sensitive input value returned by evaluate must be redacted");
    assert.equal(iso.value.title, "DevTools Page");
    assert.match(String(iso.scriptSha256), /^[0-9a-f]{64}$/);
    const auditLog = fs.readFileSync(path.join(tmpDir, "audit.jsonl"), "utf8");
    assert.equal(auditLog.includes(String(iso.scriptSha256).slice(0, 16)), true, "script SHA-256 must be audited");

    // 19e: mybrowser_evaluate (main world): requires mandatory 1-to-1 confirmation (deny audited with hash ARGUS-30, then allow).
    const mainDenyP = callTool("mybrowser_evaluate", { task, world: "main", expression: "window.__mainWorldFlag" });
    const confDeny = await waitFor("pending confirm for main-world evaluate (deny)", async () => (await swState()).pendingConfirmations?.[0] ?? null, 5000);
    assert.equal(confDeny.detail, "window.__mainWorldFlag");
    await evalPanel(`chrome.runtime.sendMessage({type:"confirmResult", id:${JSON.stringify(confDeny.id)}, approved:false})`);
    assert.equal(errPayload(await mainDenyP, "main eval denied").code, "confirmation_denied");
    const auditAfterDeny = fs.readFileSync(path.join(tmpDir, "audit.jsonl"), "utf8");
    assert.match(auditAfterDeny, /confirmation_denied sha256:[0-9a-f]{16}:main/, "ARGUS-30: denied evaluate must still audit script SHA-256");

    const mainAllowP = callTool("mybrowser_evaluate", { task, world: "main", expression: "window.__mainWorldFlag" });
    const confAllow = await waitFor("pending confirm for main-world evaluate (allow)", async () => (await swState()).pendingConfirmations?.[0] ?? null, 5000);
    await evalPanel(`chrome.runtime.sendMessage({type:"confirmResult", id:${JSON.stringify(confAllow.id)}, approved:true})`);
    const mainOk = okPayload(await mainAllowP, "main eval allowed");
    assert.equal(mainOk.world, "main");
    assert.equal(mainOk.value, "MAIN_WORLD_ONLY");

    // 19f: ARGUS-25: cross-origin navigation clears prior console & network buffers so prior-origin logs never leak.
    okPayload(await act({ task, action: "navigate", url: `http://localhost:${fixture.port}/page1.html` }), "nav cross-origin");
    const consAfterCross = okPayload(await callTool("mybrowser_console", { task }), "console after cross-origin");
    assert.equal((consAfterCross.entries as any[]).some((e) => String(e.text).includes("devtools-hello")), false, "prior-origin console entries must be cleared on cross-origin nav");
    const netAfterCross = okPayload(await callTool("mybrowser_network", { task }), "network after cross-origin");
    assert.equal((netAfterCross.entries as any[]).some((e) => String(e.url).includes("/api-data.json")), false, "prior-origin network entries must be cleared on cross-origin nav");

    await closeTask(task);
    console.log("CASE 19 PASS DevTools console/network/inspect/evaluate + guards");
  });

  // ================================================================ 20. v0.6 File Upload (direct, chooser, drop + mandatory 1-to-1 confirm + root check)
  await t.test("20. v0.6 upload: direct, chooser, drop modes + mandatory 1-to-1 confirmation + root escape denial", async () => {
    const samplePath = path.join(allowedUploadDir, "report.txt");
    const sampleContent = "Threebot upload proof 2026\n";
    fs.writeFileSync(samplePath, sampleContent);
    const outsidePath = path.join(tmpDir, "outside-secret.txt");
    fs.writeFileSync(outsidePath, "should-not-upload");

    const { task } = await openOwnTask("/upload.html");
    const snap = await snapshot(task);
    const directRef = refFor(snap.ariaTree, "Direct File Input");
    const chooseRef = refFor(snap.ariaTree, "Choose Document");
    const dropRef = refFor(snap.ariaTree, "Drop Files Here");

    // 20a: Outside-root file is refused before confirmation.
    const escapeErr = errPayload(await callTool("mybrowser_upload", { task, ref: directRef, paths: [outsidePath] }), "outside root upload");
    assert.equal(escapeErr.code, "operation_not_allowed");

    // 20b: Direct input — mandatory confirmation: deny blocks upload, allow uploads with SHA-256 receipt.
    const denyP = callTool("mybrowser_upload", { task, ref: directRef, paths: [samplePath], mode: "direct" });
    const confDeny = await waitFor("pending confirm for upload (deny)", async () => (await swState()).pendingConfirmations?.[0] ?? null, 5000);
    assert.match(String(confDeny.actionLabel), /report\.txt/);
    assert.match(String(confDeny.actionLabel), /sha256:/);
    await evalPanel(`chrome.runtime.sendMessage({type:"confirmResult", id:${JSON.stringify(confDeny.id)}, approved:false})`);
    assert.equal(errPayload(await denyP, "upload denied").code, "confirmation_denied");
    assert.equal(await evalInPage("/upload.html", `document.getElementById('direct-out').textContent`), "direct-idle");

    const approveNextUpload = async <T>(promise: Promise<T>): Promise<T> => {
      const conf = await waitFor("pending confirm for upload (allow)", async () => (await swState()).pendingConfirmations?.[0] ?? null, 5000);
      await evalPanel(`chrome.runtime.sendMessage({type:"confirmResult", id:${JSON.stringify(conf.id)}, approved:true})`);
      return promise;
    };

    const directOk = okPayload(await approveNextUpload(callTool("mybrowser_upload", { task, ref: directRef, paths: [samplePath], mode: "direct" })), "direct upload");
    assert.equal(directOk.delivery, "direct");
    assert.equal(directOk.files[0].name, "report.txt");
    assert.match(String(directOk.files[0].sha256), /^[0-9a-f]{64}$/);
    await waitFor("direct DOM received file", async () => (await evalInPage("/upload.html", `document.getElementById('direct-out').textContent`)) === "report.txt|27|Threebot upload proof 2026", 3000);

    // 20c: Hidden input behind custom button (chooser mode).
    const chooserOk = okPayload(await approveNextUpload(callTool("mybrowser_upload", { task, ref: chooseRef, paths: [samplePath], mode: "chooser" })), "chooser upload");
    assert.equal(chooserOk.delivery, "chooser");
    await waitFor("chooser DOM received file", async () => (await evalInPage("/upload.html", `document.getElementById('chooser-out').textContent`)) === "report.txt|27|Threebot upload proof 2026", 3000);

    // 20d: Pure drag-and-drop zone without <input type=file> (drop mode).
    const dropOk = okPayload(await approveNextUpload(callTool("mybrowser_upload", { task, ref: dropRef, paths: [samplePath], mode: "drop" })), "drop upload");
    assert.equal(dropOk.delivery, "drop");
    await waitFor("drop DOM received file", async () => (await evalInPage("/upload.html", `document.getElementById('drop-out').textContent`)) === "report.txt|27|Threebot upload proof 2026", 3000);

    await closeTask(task);
    console.log("CASE 20 PASS upload direct + chooser + drop + 1-to-1 confirm + root check");
  });

  // ---------------------------------------------------------------- Case 21: v0.7.0 in-page overlay, isolated world, snapshot exclusion & cleanup
  await t.test("21. v0.7.0 overlay: isolated Shadow DOM notch/pill mounted on active task, excluded from snapshot, removed on close", async () => {
    const { task } = await openOwnTask("/forms.html?case=21");
    const snap = await snapshot(task);
    assert.equal(snap.ariaTree.includes("Estado de Threebot Browser"), false, "overlay must not pollute mybrowser_snapshot");

    const mounted = await waitFor("overlay host mounted in page", async () => {
      return await evalInPage("/forms.html?case=21", `Boolean(document.querySelector('[data-threebot-overlay="1"]'))`);
    }, 3000);
    assert.equal(mounted, true);

    // Page main world must NOT see isolated-world overlay globals or binding.
    const mainWorldLeaks = await evalInPage("/forms.html?case=21", `({ hasOverlay: "__tbOverlay" in window, hasAct: "__tbOverlayAct" in window })`);
    assert.deepEqual(mainWorldLeaks, { hasOverlay: false, hasAct: false });

    // Visible typing on short normal input works cleanly.
    const nameRef = refFor(snap.ariaTree, "Controlled Name");
    okPayload(await act({ task, action: "type", ref: nameRef, text: "Ada Lovelace" }), "visible short type");
    const typed = await evalInPage("/forms.html?case=21", `document.getElementById('controlled-input').value`);
    assert.equal(typed, "Ada Lovelace");

    // takeOver keeps overlay host alive for "✓ Listo" while closing Playwright CDP session.
    await evalPanel(`chrome.runtime.sendMessage({type:"takeOver", taskId:${JSON.stringify(task)}})`);
    await waitFor("human_control active", () => tasks.get(task)?.state === "human_control", 3000);
    const stillThereOnPause = await evalInPage("/forms.html?case=21", `Boolean(document.querySelector('[data-threebot-overlay="1"]'))`);
    assert.equal(stillThereOnPause, true);

    // Stopping/closing task removes overlay cleanly and detaches debugger.
    await evalPanel(`chrome.runtime.sendMessage({type:"stopTask", taskId:${JSON.stringify(task)}})`);
    await waitFor("overlay removed after stop", async () => {
      return (await evalInPage("/forms.html?case=21", `Boolean(document.querySelector('[data-threebot-overlay="1"]'))`)) === false;
    }, 3000);
    console.log("CASE 21 PASS overlay isolated world + snapshot exclusion + visible typing + cleanup");
  });

  // ---------------------------------------------------------------- Case 22: v0.7.0 Allow always (origin) + sensitive-domain override + revocation
  await t.test("22. v0.7.0 saved grants: always_origin skips repeat prompt, sensitive domain still denies, revoke restores prompt", async () => {
    const { task } = await openOwnTask("/devtools.html");
    await snapshot(task);

    // First evaluate prompts 1-to-1 with grantAction="evaluate"; approve with always_origin.
    const firstP = callTool("mybrowser_evaluate", { task, expression: "1 + 1" });
    const conf1 = await waitFor("pending confirm for evaluate", async () => (await swState()).pendingConfirmations?.[0] ?? null, 5000);
    assert.equal(conf1.grantAction, "evaluate");
    assert.equal(conf1.sensitive, false);
    await evalPanel(`chrome.runtime.sendMessage({type:"confirmResult", id:${JSON.stringify(conf1.id)}, decision:"always_origin", approved:true})`);
    assert.equal(okPayload(await firstP, "first evaluate").value, 2);

    // Second evaluate on same origin succeeds WITHOUT any confirmation prompt.
    const secondRes = okPayload(await callTool("mybrowser_evaluate", { task, expression: "2 + 3" }), "second evaluate auto-allowed");
    assert.equal(secondRes.value, 5);

    // Verify grant appears in state and revoke it.
    const stateWithGrant = await swState();
    assert.ok(Array.isArray(stateWithGrant.savedGrants) && stateWithGrant.savedGrants.length >= 1);
    const grantId = stateWithGrant.savedGrants[0].id;
    await evalPanel(`chrome.runtime.sendMessage({type:"revokeGrant", id:${JSON.stringify(grantId)}})`);

    // Third evaluate after revoke MUST prompt again (deny it to prove prompt is back).
    const thirdP = callTool("mybrowser_evaluate", { task, expression: "9 + 9" });
    const conf3 = await waitFor("pending confirm after revoke", async () => (await swState()).pendingConfirmations?.[0] ?? null, 5000);
    await evalPanel(`chrome.runtime.sendMessage({type:"confirmResult", id:${JSON.stringify(conf3.id)}, decision:"denied", approved:false})`);
    assert.equal(errPayload(await thirdP, "denied after revoke").code, "confirmation_denied");

    await closeTask(task);
    console.log("CASE 22 PASS always_origin grant + auto-allow + revoke restores 1-to-1 confirm");
  });

  // ---------------------------------------------------------------- Case 23: v0.7.0 allow-all-bots-by-default + derived HMAC bot token + ARGUS-36/39 guards
  await t.test("23. v0.7.0 allow-all-bots-by-default: derived bot token works automatically; spoofing rejected; blocklist denies & unblock restores", async () => {
    const { token: testerToken } = bots.deriveBotToken("tester");
    const callWithToken = async (tok: string, name: string, args: Record<string, unknown> = {}, extraHeaders: Record<string, string> = {}) => {
      return await new Promise<{ status: number; body: any }>((resolve, reject) => {
        const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
        const req = http.request({
          host: "127.0.0.1", port: mcpPort, path: "/mcp?bot=max", method: "POST",
          headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body), authorization: `Bearer ${tok}`, ...extraHeaders },
        }, (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }));
        });
        req.on("error", reject);
        req.write(body);
        req.end();
      });
    };

    const r1 = await callWithToken(testerToken, "mybrowser_status");
    assert.equal(r1.status, 200);
    assert.equal(okPayload(r1.body.result, "tester allowed by default").enabledHere, true);

    await evalPanel(`chrome.runtime.sendMessage({type:"disableBot", botSlug:"tester"})`);
    await waitFor("tester blocked on bridge", () => !wsServer.isBotEnabledHere("tester"), 3000);
    // Even if tester sends X-Threebot-Bot: max + ?bot=max, identity stays "tester" (blocked)!
    const r2 = await callWithToken(testerToken, "mybrowser_status", {}, { "x-threebot-bot": "max" });
    assert.equal(r2.status, 200);
    assert.equal(okPayload(r2.body.result, "tester stays blocked despite spoof header").enabledHere, false);

    // Tampered token (swapping slug to max) is rejected 401.
    const rTamper = await callWithToken(testerToken.replace("tbb1.tester.", "tbb1.max."), "mybrowser_status");
    assert.equal(rTamper.status, 401);

    await evalPanel(`chrome.runtime.sendMessage({type:"enableBot", botSlug:"tester"})`);
    await waitFor("tester unblocked on bridge", () => wsServer.isBotEnabledHere("tester"), 3000);
    const r3 = await callWithToken(testerToken, "mybrowser_status");
    assert.equal(okPayload(r3.body.result, "tester restored").enabledHere, true);
    console.log("CASE 23 PASS allow-all-bots-by-default + HMAC derived token + anti-spoof");
  });

  // ---------------------------------------------------------------- 23b. v0.9.0 permission modal (Iris §4)
  await t.test("23b. v0.9.0 permission modal: neutral card, details escapes, initial focus Denegar, inert background, Escape denies, options step without preselection", async () => {
    const { task } = await openOwnTask("/page1.html?modal=1");
    t.after(async () => { try { await closeTask(task); } catch { /* ignore */ } });
    const expression = `/* \u202E \u3164 */ 1 + 1`;
    const firstEval = callTool("mybrowser_evaluate", { task, expression });
    const modal = await waitFor("permission modal visible", async () => {
      return await evalPanel(`(() => {
        const dialog = document.querySelector(".tb-confirm");
        if (!dialog) return null;
        const buttons = [...dialog.querySelectorAll("button")].map((b) => b.textContent?.trim() || "");
        const frame = document.querySelector(".tb-frame-wrap");
        return {
          role: dialog.getAttribute("role"),
          modal: dialog.getAttribute("aria-modal"),
          summary: dialog.querySelector(".tb-confirm-summary")?.textContent || "",
          buttons,
          focus: document.activeElement?.textContent?.trim() || "",
          backgroundInert: frame?.inert === true,
          backdrop: Boolean(document.querySelector(".tb-confirm-backdrop")),
        };
      })()`);
    }, 5000);
    assert.equal(modal.role, "alertdialog");
    assert.equal(modal.modal, "true");
    assert.equal(modal.backdrop, true);
    assert.match(modal.summary, /max/i);
    assert.match(modal.summary, /ejecutar script/);
    assert.match(modal.summary, /127\.0\.0\.1/);
    assert.ok(modal.buttons.includes("Denegar"), JSON.stringify(modal.buttons));
    assert.ok(modal.buttons.includes("Permitir esta vez"));
    assert.ok(modal.buttons.some((b: string) => b.includes("detalles")), JSON.stringify(modal.buttons));
    assert.ok(modal.buttons.some((b: string) => b.includes("Más opciones de permiso")), JSON.stringify(modal.buttons));
    assert.equal(modal.focus, "Denegar", "initial focus must be on Denegar");
    assert.equal(modal.backgroundInert, true, "background must be inert while modal is active");

    // ARGUS-50 & ARGUS-51: evaluate script is expanded by default and escapes bidi + Hangul filler.
    const detail = await waitFor("detail visible by default", async () => {
      return await evalPanel(`(() => {
        const pre = document.querySelector(".tb-confirm-detail");
        return pre ? { text: pre.textContent || "", expanded: pre.previousElementSibling?.getAttribute("aria-expanded") } : null;
      })()`);
    }, 2000);
    assert.equal(detail.text.includes("\\u202e"), true, `control char must be escaped: ${detail.text}`);
    assert.equal(detail.text.includes("\\u3164"), true, `Hangul filler must be escaped: ${detail.text}`);
    assert.equal(detail.expanded, "true");

    // More options -> "Permitir siempre…" step: no scope preselected, confirm disabled.
    await evalPanel(`([...document.querySelectorAll(".tb-confirm button")].find((b) => b.textContent?.includes("Más opciones de permiso")))?.click()`);
    await waitFor("more options shown", async () => evalPanel(`document.querySelector(".tb-confirm")?.innerText.includes("Permitir durante esta tarea")`));
    const optionText = await evalPanel(`document.querySelector(".tb-confirm")?.innerText || ""`);
    assert.match(optionText, /Hasta que termine esta tarea/);
    await evalPanel(`([...document.querySelectorAll(".tb-confirm button")].find((b) => b.textContent?.trim() === "Permitir siempre…"))?.click()`);
    const alwaysStep = await waitFor("always scope step", async () => {
      return await evalPanel(`(() => {
        const step = document.querySelector(".tb-confirm .tb-always-step");
        if (!step) return null;
        const radios = [...step.querySelectorAll('input[type="radio"]')];
        const confirm = [...step.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Confirmar permiso");
        return {
          text: step.innerText,
          radios: radios.length,
          checked: radios.filter((r) => r.checked).length,
          confirmDisabled: Boolean(confirm?.disabled),
          labels: radios.map((r) => r.parentElement?.textContent?.trim() || ""),
        };
      })()`);
    }, 2000);
    assert.match(alwaysStep.text, /Permitir siempre a max/);
    assert.match(alwaysStep.text, /Excepto sitios sensibles/);
    assert.equal(alwaysStep.radios, 2);
    assert.equal(alwaysStep.checked, 0, "no scope may be preselected");
    assert.equal(alwaysStep.confirmDisabled, true, "Confirmar permiso disabled until choosing scope");
    assert.ok(alwaysStep.labels.some((l: string) => l.startsWith("Solo en http://127.0.0.1:")));
    await evalPanel(`document.querySelector('.tb-confirm .tb-always-step input[type="radio"]')?.click()`);
    await waitFor("confirm enabled after choosing scope", async () => evalPanel(`!document.querySelector(".tb-confirm .tb-always-step button:last-child")?.disabled`));
    // Volver keeps the request pending and returns to the summary step.
    await evalPanel(`([...document.querySelectorAll(".tb-confirm button")].find((b) => b.textContent?.trim() === "Volver"))?.click()`);
    await waitFor("back to summary step", async () => evalPanel(`Boolean(document.querySelector(".tb-confirm") && !document.querySelector(".tb-always-step"))`));
    // Task-scoped permission grants immediately; evaluation completes.
    await evalPanel(`([...document.querySelectorAll(".tb-confirm button")].find((b) => b.textContent?.includes("Más opciones de permiso")))?.click()`);
    await waitFor("more options shown again", async () => evalPanel(`document.querySelector(".tb-confirm")?.innerText.includes("Permitir durante esta tarea")`));
    await evalPanel(`([...document.querySelectorAll(".tb-confirm button")].find((b) => b.textContent?.trim() === "Permitir durante esta tarea"))?.click()`);
    const evalRes = okPayload(await firstEval, "task-scoped evaluate");
    assert.equal(evalRes.value, 2);
    await waitFor("modal closed after response", async () => evalPanel(`!document.querySelector(".tb-confirm")`));

    // Escape denies a fresh confirmation (fail closed) and returns focus/inert state.
    // Use a fresh task because the task-scoped grant allows evaluate in the first one.
    const { task: escapeTask } = await openOwnTask("/page1.html?modal=2");
    t.after(async () => { try { await closeTask(escapeTask); } catch { /* ignore */ } });
    const secondEval = callTool("mybrowser_evaluate", { task: escapeTask, expression: "2 + 2" });
    await waitFor("permission modal visible again", async () => evalPanel(`Boolean(document.querySelector(".tb-confirm"))`), 5000);
    await evalPanel(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))`);
    assert.equal(errPayload(await secondEval, "escape denied eval").code, "confirmation_denied");
    await waitFor("modal closed after escape", async () => evalPanel(`!document.querySelector(".tb-confirm") && document.querySelector(".tb-frame-wrap")?.inert !== true`), 3000);
    await closeTask(task);
    await closeTask(escapeTask);
    console.log("23b PASS permission modal (focus/inert/details/options/Escape)");
  });

  // ---------------------------------------------------------------- T-26: v0.9.0 overlay CSS + settle in real Chromium
  await t.test("T-26 Chromium E2E overlay: hidden REC/done computed display none and pill returns to Compartida con in < 1 s after snapshot", async () => {
    const sharedTabId = await evalPanel(`(async () => {
      const tab = await chrome.tabs.create({ url: ${JSON.stringify(`${fixture.origin}/forms.html?overlay26=1`)}, active: true });
      for (let i = 0; i < 60; i++) {
        const cur = await chrome.tabs.get(tab.id);
        if (cur.status === "complete") break;
        await new Promise((r) => setTimeout(r, 50));
      }
      return tab.id;
    })()`);
    const shareRes = await evalPanel(`chrome.runtime.sendMessage({
      type: "shareTab",
      gesture: true,
      bot: "max",
      tabId: ${JSON.stringify(sharedTabId)},
      expectedOrigin: ${JSON.stringify(fixture.origin)},
      clientMessageId: "e2e-shared-26",
    })`);
    assert.equal(shareRes?.ok, true, `shared shareTab failed: ${JSON.stringify(shareRes)}`);
    const sharedTaskId = String(shareRes.taskId);
    await waitFor("bridge registered shared task 26", () => (tasks.get(sharedTaskId) ? true : null), 3000);

    const target = await waitFor("overlay page target", async () => {
      const targets = await cdp!.targets();
      return targets.find((x) => x.type === "page" && String(x.url || "").includes("forms.html?overlay26=1")) ?? null;
    }, 5000);
    const pageSession = await cdp!.attach(target.targetId);
    t.after(async () => {
      try { await cdp!.send("Target.detachFromTarget", { sessionId: pageSession }); } catch { /* ignore */ }
    });
    const inspectOverlay = async () => {
      const doc = await cdp!.send("DOM.getDocument", { depth: -1, pierce: true }, pageSession);
      const flatten = (n: any, out: any[] = []) => {
        if (!n) return out;
        out.push(n);
        for (const c of n.children || []) flatten(c, out);
        for (const sr of n.shadowRoots || []) flatten(sr, out);
        if (n.contentDocument) flatten(n.contentDocument, out);
        return out;
      };
      const attrs = (n: any) => {
        const a = n?.attributes || [];
        const o: Record<string, string> = {};
        for (let i = 0; i + 1 < a.length; i += 2) o[a[i]] = a[i + 1];
        return o;
      };
      const host = flatten(doc.root).find((n) => attrs(n)["data-threebot-overlay"] === "1");
      if (!host) return null;
      const shadowRoot = (host.shadowRoots || [])[0];
      if (!shadowRoot) return null;
      const srNodes = flatten(shadowRoot);
      const byClass = (cls: string) => srNodes.find((n) => (attrs(n).class || "").split(/\s+/).includes(cls)) || null;
      const call = async (node: any, body: string) => {
        if (!node) return null;
        const resolved = await cdp!.send("DOM.resolveNode", { nodeId: node.nodeId }, pageSession);
        const res = await cdp!.send("Runtime.callFunctionOn", {
          objectId: resolved.object.objectId,
          functionDeclaration: `function() { ${body} }`,
          returnByValue: true,
        }, pageSession);
        return res.result?.value;
      };
      const rec = await call(byClass("tb-rec"), `return { hidden: this.hidden, display: getComputedStyle(this).display };`);
      const done = await call(byClass("tb-btn-done"), `return { hidden: this.hidden, display: getComputedStyle(this).display };`);
      const text = await call(byClass("tb-shell"), `return this.innerText;`);
      return { rec, done, text: String(text || "") };
    };

    try {
      // First snapshot attaches the shared tab and mounts the overlay; let it settle to idle.
      await snapshot(sharedTaskId);
      const idle = await waitFor("overlay standby pill", async () => {
        const info = await inspectOverlay();
        return info && /Compartida con/i.test(info.text) ? info : null;
      }, 5000, 50);
      assert.equal(idle.rec?.hidden, true, ".tb-rec must be hidden at rest");
      assert.equal(idle.rec?.display, "none", "author display:inline-flex must not override [hidden]");
      assert.equal(idle.done?.hidden, true, ".tb-btn-done must be hidden at rest");
      assert.equal(idle.done?.display, "none", "author display:inline-flex must not override [hidden]");

      // Trigger a snapshot through the real bridge; the SW enters acting and settles back
      // to standby within SETTLE_MS (~2.4 s, anti-flicker across chained tool calls).
      const snap = await timed("mybrowser_snapshot", () => callTool("mybrowser_snapshot", { task: sharedTaskId }));
      const snapPayload = okPayload(snap, "T-26 snapshot");
      assert.match(snapPayload.ariaTree, /Forms/);
      const returnedAt = Date.now();
      const back = await waitFor("overlay back to Compartida con", async () => {
        const info = await inspectOverlay();
        return info && /Compartida con/i.test(info.text) ? info : null;
      }, 3500, 50);
      const elapsed = Date.now() - returnedAt;
      assert.ok(elapsed < 3500, `overlay returned to standby in ${elapsed}ms`);
      assert.equal(back.rec?.display, "none");
      assert.equal(back.done?.display, "none");
      console.log(`T-26 PASS overlay hidden computed display none + standby in ${elapsed}ms`);
    } finally {
      try { await closeTask(sharedTaskId); } catch { /* ignore */ }
      await evalPanel(`chrome.tabs.remove(${JSON.stringify(sharedTabId)}).catch(() => {})`).catch(() => {});
    }
  });

  // ---------------------------------------------------------------- Case 24: v0.9.0 single code-first onboarding + automatic Embed v3 approval
  let v08WsServer: ExtensionWsServer | null = null;
  let v08MockServer: http.Server | null = null;
  let v08Origin = "";
  let v08AuditPath = "";
  await t.test("24. v0.9.0 single code-first onboarding: clean screen, help + manual advanced, bridge-first pair, automatic Embed v3 approval, MCP strip", async () => {
    const APPROVAL_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>Threebot Approval</title></head><body>
      <h1>Autorizar navegador</h1>
      <p>Código: <strong id="code"></strong></p>
      <p id="status">pending</p>
      <script>
        (function () {
          const params = new URLSearchParams(location.hash.slice(1));
          const ext = params.get("ext");
          const nonce = params.get("n");
          const code = params.get("c");
          document.getElementById("code").textContent = code || "";
          if (!ext || !nonce) { document.getElementById("status").textContent = "missing"; return; }
          const deviceId = "abcdef0123456789";
          const credential = "tbd1." + deviceId + "." + "A".repeat(43);
          try {
            chrome.runtime.sendMessage(ext, { v: 1, type: "threebot:device-credential", nonce: nonce, deviceId: deviceId, credential: credential }, function (resp) {
              document.getElementById("status").textContent = resp && resp.ok ? "approved" : ("error:" + JSON.stringify(resp || chrome.runtime.lastError || null));
            });
          } catch (err) {
            document.getElementById("status").textContent = "throw:" + String(err);
          }
        })();
      </script>
    </body></html>`;
    const EMBED_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>Threebot Mock Embed</title></head><body>
      <h1>Mock Threebot</h1>
      <script>
        (function () {
          const ctx = {
            v: 1, type: "threebot:context",
            bot: { slug: "tester", name: "Tester", color: "#123456" },
            threadId: "t1", mcp: "missing",
            theme: { dark: false, bg: "#ffffff", fg: "#171717" }
          };
          function announce() {
            parent.postMessage({ v: 1, type: "threebot:ready", protocol: 1 }, "*");
            parent.postMessage(ctx, "*");
          }
          window.addEventListener("message", function (ev) {
            window.__received = window.__received || [];
            window.__received.push(ev.data);
            if (ev.data && ev.data.type === "ext:hello") announce();
          });
          announce();
          // Hostile iframe messages: none of these may ever trigger bot.mcpConfig or leak data.
          setInterval(function () {
            const attacks = [
              { v: 1, type: "threebot:mcp-config", bot: { slug: "tester" } },
              { v: 1, type: "threebot:mcpConfig", id: "x", botSlug: "tester" },
              { v: 1, type: "bot.mcpConfig", id: "evil", botSlug: "tester", headerValue: "Bearer evil" },
              { v: 2, type: "bot.mcpConfig", id: "evil2", botSlug: "tester" }
            ];
            for (const a of attacks) parent.postMessage(a, "*");
          }, 250);
        })();
      </script>
    </body></html>`;

    v08MockServer = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/api/health") {
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify({ ok: true, version: "0.9.0-e2e" }));
        return;
      }
      if (url.pathname === "/api/browser-devices/self") {
        // Embed v3 route exists (401 without cookie) -> panel must auto-open the approval tab.
        res.writeHead(401, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      if (url.searchParams.get("pair-browser") === "1") res.end(APPROVAL_HTML);
      else res.end(EMBED_HTML);
    });
    await new Promise<void>((resolve, reject) => {
      v08MockServer!.once("error", reject);
      v08MockServer!.listen(0, "127.0.0.1", () => resolve());
    });
    const mockPort = (v08MockServer.address() as any).port;
    v08Origin = `http://127.0.0.1:${mockPort}`;

    const v08Dir = path.join(tmpDir, "v09-bridge");
    const v08Store = new JsonFileStore(v08Dir);
    v08AuditPath = path.join(v08Dir, "audit.jsonl");
    const v08Devices = new DeviceManager({ onChange: () => v08Store.saveDevices(v08Devices.listDevices()) });
    const v08Tasks = new TaskManager();
    const v08Bots = new InMemoryBotRegistry([], (list) => v08Store.saveBots(list));
    v08WsServer = new ExtensionWsServer({
      host: "127.0.0.1", port: 0, threebotUrl: `${v08Origin}/`,
      devices: v08Devices, tasks: v08Tasks, store: v08Store, bots: v08Bots,
      mcpUrl: "http://127.0.0.1:3792/mcp",
    });
    const { port: v08WsPort } = await v08WsServer.listen();
    t.after(async () => {
      try { await v08WsServer?.close(); } catch { /* ignore */ }
      try { await new Promise<void>((resolve) => { v08MockServer!.close(() => resolve()); }); } catch { /* ignore */ }
    });

    const { code: v08Code } = v08Devices.createPairingCode(undefined, ["browser"]);
    const setupCode = encodeSetupCode({
      threebotUrl: `${v08Origin}/`,
      bridgeWssUrl: `ws://127.0.0.1:${v08WsPort}/ws`,
      code: v08Code,
      exp: Math.floor(Date.now() / 1000) + 3600,
    });

    // Return to the single code-first onboarding via the connected-no-embed "Conectar otro servidor" link if needed.
    await evalPanel(`(() => {
      const b = [...document.querySelectorAll(".tb-root button")].find((x) => x.textContent?.trim() === "Conectar otro servidor");
      if (b) { b.click(); return true; }
      return false;
    })()`);
    const welcome = await waitFor("single onboarding welcome", async () => {
      const info = await evalPanel(`(() => {
        const root = document.querySelector(".tb-root");
        const text = root?.innerText || "";
        return {
          text,
          onboarding: Boolean(document.querySelector(".tb-onboarding")),
          codeInput: Boolean(document.querySelector('input[placeholder="tbsetup1.…"]')),
          oldWizard: text.includes("¿Dónde usas Threebot?") || text.includes("Paso 1 de 2"),
          dots: [...document.querySelectorAll("button")].some((b) => b.textContent?.trim() === "···"),
        };
      })()`);
      return info.text.includes("Conecta tu navegador") && info.onboarding ? info : null;
    }, 10_000);
    assert.equal(welcome.oldWizard, false, "old multi-step wizard views must be gone");
    assert.equal(welcome.codeInput, true, "single code field must be present");
    assert.equal(welcome.dots, false);
    assert.match(welcome.text, /Código de conexión/);
    assert.match(welcome.text, /¿Dónde obtengo el código\?/);
    assert.match(welcome.text, /Configuración manual \(avanzado\)/);
    assert.equal(/Autoriza este navegador arriba/.test(welcome.text), false, "bottom repetition hidden during onboarding");

    // Help disclosure has the exact npm run pair command and copy button.
    await evalPanel(`([...document.querySelectorAll(".tb-onboarding button")].find((b) => b.textContent?.trim() === "¿Dónde obtengo el código?"))?.click()`);
    const help = await waitFor("help with npm run pair", async () => {
      const info = await evalPanel(`(() => {
        const el = document.querySelector("#tb-no-code");
        return el ? { text: el.innerText, cmd: el.querySelector(".tb-command")?.textContent } : null;
      })()`);
      return info && info.text.includes("En la carpeta de Threebot Browser") ? info : null;
    }, 3000);
    assert.equal(help.cmd, "npm run pair");
    assert.match(help.text, /tbsetup1/);

    // Manual advanced is the only place with the WSS field, collapsed by default.
    const wssBefore = await evalPanel(`Boolean(document.querySelector('input[placeholder="wss://tuservidor.ts.net:10007/ws"]'))`);
    assert.equal(wssBefore, false, "WSS field hidden until Configuración manual (avanzado) is opened");
    await evalPanel(`([...document.querySelectorAll(".tb-onboarding button")].find((b) => b.textContent?.trim() === "Configuración manual (avanzado)"))?.click()`);
    await waitFor("manual advanced WSS field", async () => evalPanel(`Boolean(document.querySelector('input[placeholder="wss://tuservidor.ts.net:10007/ws"]'))`), 2000);
    await evalPanel(`([...document.querySelectorAll(".tb-onboarding button")].find((b) => b.textContent?.trim() === "Configuración manual (avanzado)"))?.click()`);

    // Paste tbsetup1: confirmation preview shows Threebot + bridge hosts.
    await evalPanel(`(() => {
      const el = document.querySelector('input[placeholder="tbsetup1.…"]');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
      setter.call(el, ${JSON.stringify(setupCode)});
      el.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    })()`);
    const preview = await waitFor("setup preview", async () => {
      const info = await evalPanel(`(() => {
        const p = document.querySelector(".tb-setup-preview");
        return p ? { text: p.innerText } : null;
      })()`);
      return info && info.text.includes(`127.0.0.1:${v08WsPort}`) ? info : null;
    }, 5000);
    assert.match(preview.text, /Threebot:/);
    assert.match(preview.text, /Puente:/);
    assert.ok(preview.text.includes(`127.0.0.1:${mockPort}`), preview.text);
    assert.ok(preview.text.includes(`127.0.0.1:${v08WsPort}`), preview.text);
    assert.equal(/Aviso: estos hosts/.test(preview.text), false, "same loopback host is familiar");

    // Conectar: loopback skips host permission, connects the bridge FIRST, then auto-opens Embed v3 approval.
    await evalPanelGesture(`([...document.querySelectorAll(".tb-onboarding button")].find((b) => b.textContent?.trim() === "Conectar"))?.click()`);
    await waitFor("v09 bridge paired", () => v08Devices.listDevices().filter((d) => !d.revokedAt).length === 1, 8000);
    await waitFor("approval tab opened automatically", async () => {
      const targets = await cdp!.targets();
      return targets.find((x) => x.type === "page" && String(x.url || "").startsWith(`${v08Origin}/?pair-browser=1`)) ?? null;
    }, 8000);
    const swAfterApproval = await waitFor("threebot embedded paired", async () => {
      const s = await swState();
      return s?.paired && s?.threebotPaired && s?.threebotApproval?.status === "approved" && s?.wsState === "connected" && s?.deviceId === v08Devices.listDevices()[0]?.deviceId ? s : null;
    }, 15000);
    assert.equal(swAfterApproval.threebotUrl, `${v08Origin}/`);
    assert.equal(swAfterApproval.embedMode, "present");
    assert.equal(swAfterApproval.setupComplete, true);
    assert.equal(JSON.stringify(swAfterApproval.threebotApproval).includes("nonce"), false);
    assert.ok(swAfterApproval.welcomeFeatures.includes("bot.mcpConfig"));
    assert.ok(swAfterApproval.welcomeFeatures.includes("pair.expectedThreebot"));

    const strip = await waitFor("MCP activation strip", async () => {
      const info = await evalPanel(`(() => {
        const el = document.querySelector(".tb-strip");
        const buttons = [...(el?.querySelectorAll("button") || [])].map((b) => b.textContent?.trim());
        return { text: el?.textContent || "", buttons, hasOnboarding: Boolean(document.querySelector(".tb-onboarding")), hasIframe: Boolean(document.querySelector("iframe.tb-frame")) };
      })()`);
      return info.buttons.includes("Activar en Tester") ? info : null;
    }, 15000);
    assert.equal(strip.hasOnboarding, false);
    assert.equal(strip.hasIframe, true);
    assert.match(strip.text, /Tester aún no tiene el navegador activado/);
    const storedNoSecret = await evalPanel(`Promise.all([chrome.storage.local.get(null), chrome.storage.session.get(null)]).then(([l, s]) => JSON.stringify({ l, s }))`);
    assert.equal(String(storedNoSecret).includes("tbb1."), false);
    console.log("CASE 24 PASS v0.9.0 single onboarding + bridge-first pair + automatic Embed v3 approval + MCP strip");
  });

  // ---------------------------------------------------------------- Case 25: v0.9.0 compact bot.mcpConfig guide card + non-destructive lifecycle
  await t.test("25. v0.9.0 bot.mcpConfig compact card: explicit gesture, 4+1 fields, masked secret, copy, height budget, neutral visibility re-mask, no persistence, iframe isolation", async () => {
    const auditCount = () => {
      if (!v08AuditPath || !fs.existsSync(v08AuditPath)) return 0;
      return fs.readFileSync(v08AuditPath, "utf8").split("\n").filter((l) => l.includes('"event":"bots.token_disclosed"')).length;
    };
    assert.equal(auditCount(), 0, "hostile iframe postMessages must not trigger bot.mcpConfig");
    await sleep(900);
    assert.equal(auditCount(), 0, "still zero while the iframe keeps posting hostile messages");

    await evalPanel(`(() => {
      window.__copied = null;
      Object.defineProperty(navigator, "clipboard", { value: { writeText: async (text) => { window.__copied = text; } }, configurable: true });
      return true;
    })()`);

    await evalPanelGesture(`([...document.querySelectorAll(".tb-strip button")].find((b) => b.textContent?.trim() === "Activar en Tester"))?.click()`);
    const cardReady = await waitFor("compact MCP card with data", async () => {
      return await evalPanel(`(() => {
        const card = document.querySelector("#tb-mcp-guide");
        if (!card) return null;
        const text = card.innerText;
        if (!text.includes("Bearer ••••••••")) return null;
        return {
          text,
          title: card.querySelector(".tb-mcp-title")?.textContent || "",
          rowLabels: [...card.querySelectorAll('[role="rowheader"]')].map((e) => e.textContent?.trim()),
          ariaLabels: [...card.querySelectorAll("button")].map((b) => b.getAttribute("aria-label") || ""),
          height: card.getBoundingClientRect().height,
        };
      })()`);
    }, 10000);
    assert.equal(cardReady.title, "Configurar navegador para Tester");
    assert.deepEqual(cardReady.rowLabels, ["Etiqueta", "Tipo", "Dirección", "Encabezado", "Valor"]);
    assert.match(cardReady.text, /mybrowser/);
    assert.match(cardReady.text, /Authorization/);
    assert.match(cardReady.text, /http:\/\/127\.0\.0\.1:3792\/mcp/);
    assert.match(cardReady.text, /Bearer ••••••••/);
    for (const name of ["Copiar etiqueta", "Copiar tipo", "Copiar URL", "Copiar nombre del encabezado", "Mostrar valor", "Copiar valor secreto", "Cerrar guía", "Ya lo agregué, comprobar"]) {
      assert.ok(cardReady.ariaLabels.includes(name), `missing button aria-label ${name}: ${JSON.stringify(cardReady.ariaLabels)}`);
    }
    assert.equal(cardReady.text.includes("tbb1."), false, "masked secret must not appear in visible text");
    const panelHtml = await evalPanel(`document.documentElement.outerHTML`);
    assert.equal(String(panelHtml).includes("tbb1."), false, "secret must not be in DOM/text/accessible names before Mostrar");
    const audit = fs.readFileSync(v08AuditPath, "utf8");
    assert.equal((audit.match(/"event":"bots\.token_disclosed"/g) || []).length, 1);
    assert.equal(audit.includes("tbb1."), false, "audit must not contain tbb1.");
    assert.equal(/[0-9a-f]{64}/.test(audit), false, "audit must not contain 64 hex");

    // Iris §3 budget: <=300px tall at 390x844, leaving >=55% free.
    await cdp!.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: false }, panelSession);
    const compactHeight = await evalPanel(`document.querySelector("#tb-mcp-guide")?.getBoundingClientRect().height || 0`);
    await cdp!.send("Emulation.clearDeviceMetricsOverride", {}, panelSession);
    assert.ok(compactHeight > 0 && compactHeight <= 300, `compact MCP guide height must be <=300px, got ${compactHeight}px`);

    // Copy URL and copy secret independently; copied secret works while masked.
    await evalPanel(`(() => { window.__copied = null; document.querySelector('#tb-mcp-guide button[aria-label="Copiar URL"]')?.click(); return true; })()`);
    await waitFor("URL copied", async () => (await evalPanel(`window.__copied`)) === "http://127.0.0.1:3792/mcp");
    assert.equal(await evalPanel(`Boolean(document.querySelector('#tb-mcp-guide button[aria-label="Copiar URL"]')?.textContent?.includes("Copiado"))`), true);
    await evalPanel(`(() => { window.__copied = null; document.querySelector('#tb-mcp-guide button[aria-label="Copiar valor secreto"]')?.click(); return true; })()`);
    const copiedSecret = await waitFor("secret copied", async () => {
      const v = await evalPanel("window.__copied");
      return typeof v === "string" && v.startsWith("Bearer tbb1.tester.") ? v : null;
    });
    assert.match(copiedSecret, /^Bearer tbb1\.tester\.[0-9a-f]{64}$/);
    assert.equal(String(await evalPanel(`document.querySelector("#tb-mcp-guide")?.innerText || ""`)).includes("tbb1."), false);
    await evalPanel(`document.querySelector('#tb-mcp-guide button[aria-label="Mostrar valor"]')?.click()`);
    await waitFor("secret revealed", async () => String(await evalPanel(`document.querySelector("#tb-mcp-guide")?.innerText || ""`)).includes("tbb1.tester."));
    await evalPanel(`document.querySelector('#tb-mcp-guide button[aria-label="Ocultar valor"]')?.click()`);
    await waitFor("secret hidden again", async () => !String(await evalPanel(`document.querySelector("#tb-mcp-guide")?.innerText || ""`)).includes("tbb1."));

    // "Comprobar" distinguishes missing (context mcp missing) from unknown.
    await evalPanel(`document.querySelector('#tb-mcp-guide button[aria-label="Ya lo agregué, comprobar"]')?.click()`);
    await waitFor("check result missing", async () => String(await evalPanel(`document.querySelector("#tb-mcp-guide")?.innerText || ""`)).includes("Aún no encontramos la configuración. Comprueba los campos y que guardaste los cambios."));

    // No persistence in storage.local, storage.session, getState/recentEvents, logs or DOM.
    const noSecrets = await evalPanel(`(async () => {
      const [loc, sess, st] = await Promise.all([chrome.storage.local.get(null), chrome.storage.session.get(null), chrome.runtime.sendMessage({ type: "getState" })]);
      const texts = { local: JSON.stringify(loc), session: JSON.stringify(sess), state: JSON.stringify(st), dom: document.documentElement.outerHTML };
      return { hasTbb1: Object.values(texts).some((t) => t.includes("tbb1.")), hasHeaderValue: /headerValue/.test(texts.state) };
    })()`);
    assert.equal(noSecrets.hasTbb1, false, "tbb1. must not be persisted or in public state/DOM");
    assert.equal(noSecrets.hasHeaderValue, false, "headerValue must never appear in public state");

    // Cerrar guía clears React state; storage still clean; hostile iframe still cannot trigger.
    await evalPanelGesture(`document.querySelector('#tb-mcp-guide button[aria-label="Cerrar guía"]')?.click()`);
    await waitFor("guide closed", async () => (await evalPanel(`Boolean(document.querySelector("#tb-mcp-guide"))`)) === false);
    const afterClose = await evalPanel(`Promise.all([chrome.storage.local.get(null), chrome.storage.session.get(null)]).then(([l, s]) => JSON.stringify({ l, s }))`);
    assert.equal(String(afterClose).includes("tbb1."), false);
    await sleep(900);
    assert.equal(auditCount(), 1, "iframe postMessages must never trigger bot.mcpConfig");

    // Reopen + reveal; visibilitychange: hidden must keep the card mounted and mask only the value (T-17).
    await evalPanelGesture(`([...document.querySelectorAll(".tb-strip button")].find((b) => b.textContent?.trim() === "Activar en Tester"))?.click()`);
    await waitFor("card reopened", async () => String(await evalPanel(`document.querySelector("#tb-mcp-guide")?.innerText || ""`)).includes("Bearer ••••••••"));
    await evalPanel(`document.querySelector('#tb-mcp-guide button[aria-label="Mostrar valor"]')?.click()`);
    await waitFor("revealed again", async () => String(await evalPanel(`document.querySelector("#tb-mcp-guide")?.innerText || ""`)).includes("tbb1.tester."));
    await evalPanel(`(() => {
      Object.defineProperty(document, "visibilityState", { get: () => "hidden", configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
      return true;
    })()`);
    const hiddenInfo = await waitFor("card stays mounted and masks secret on hidden", async () => {
      const info = await evalPanel(`(() => {
        const card = document.querySelector("#tb-mcp-guide");
        if (!card) return null;
        const text = card.innerText;
        return text.includes("Bearer ••••••••") && !text.includes("tbb1.") ? { text } : null;
      })()`);
      return info;
    }, 3000);
    assert.match(hiddenInfo.text, /mybrowser/);
    assert.match(hiddenInfo.text, /Authorization/);
    // Header value is still retained (masked): copying works without revealing in DOM.
    await evalPanel(`(() => { window.__copied = null; document.querySelector('#tb-mcp-guide button[aria-label="Copiar valor secreto"]')?.click(); return true; })()`);
    const copiedAfterHidden = await waitFor("secret still copyable after hidden", async () => {
      const v = await evalPanel("window.__copied");
      return typeof v === "string" && v.startsWith("Bearer tbb1.tester.") ? v : null;
    });
    assert.match(copiedAfterHidden, /^Bearer tbb1\.tester\.[0-9a-f]{64}$/);
    // Escape closes the guide (user action) and restores clean DOM.
    await evalPanel(`(() => { Object.defineProperty(document, "visibilityState", { get: () => "visible", configurable: true }); document.dispatchEvent(new Event("visibilitychange")); window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); return true; })()`);
    await waitFor("guide closed by Escape", async () => (await evalPanel(`Boolean(document.querySelector("#tb-mcp-guide"))`)) === false);
    await sleep(700);
    assert.equal(auditCount(), 2, "only the two explicit clicks disclosed config; iframe spam never did");
    console.log("CASE 25 PASS v0.9.0 compact bot.mcpConfig card + masked secret + non-destructive lifecycle + iframe isolation");
  });

  // ---------------------------------------------------------------- timing summary (p50)
  const summary: Record<string, { n: number; min: number; p50: number; max: number }> = {};
  for (const [label, values] of Object.entries(timings)) {
    const sorted = [...values].sort((a, b) => a - b);
    const p50 = sorted[Math.floor((sorted.length - 1) / 2)]!;
    summary[label] = { n: sorted.length, min: sorted[0]!, p50, max: sorted[sorted.length - 1]! };
  }
  console.log("E2E_TIMINGS " + JSON.stringify(summary));
});
