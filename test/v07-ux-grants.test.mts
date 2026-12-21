import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { WebSocket } from "../bridge/node_modules/ws/wrapper.mjs";
import { DeviceManager } from "../bridge/core/devices.mts";
import { TaskManager } from "../bridge/core/tasks.mts";
import { ToolExecutor } from "../bridge/core/tools.mts";
import { InMemoryBotRegistry } from "../bridge/adapters/admin-socket.mts";
import { LoopbackMcpServer } from "../bridge/adapters/mcp-http.mts";
import { ExtensionWsServer } from "../bridge/adapters/ws-server.mts";
import { PROTOCOL_VERSION } from "../shared/browser-protocol.mts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function mcpPost(port: number, urlPath: string, token: string, body: unknown, extraHeaders: Record<string, string> = {}): Promise<{ status: number; data: any }> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: urlPath,
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(payload),
          authorization: `Bearer ${token}`,
          ...extraHeaders,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          let data: any = null;
          try { data = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { /* ignore */ }
          resolve({ status: res.statusCode ?? 0, data });
        });
      },
    );
    req.on("error", reject);
    req.write(payload);
    req.end();
  });
}

test("v0.7.0 shared loopback MCP token authenticates any bot slug and rejects traversal slugs", async () => {
  const devices = new DeviceManager();
  const tasks = new TaskManager();
  const bots = new InMemoryBotRegistry();
  const { token: sharedToken } = bots.rotateSharedToken();
  const wsServer = new ExtensionWsServer({ host: "127.0.0.1", port: 0, threebotUrl: "http://127.0.0.1:3780/", devices, tasks });
  const tools = new ToolExecutor({ tasks, wsServer, devices });
  const mcp = new LoopbackMcpServer({ port: 0, bots, tools });
  const { port: wsPort } = await wsServer.listen();
  const { port: mcpPort } = await mcp.listen();

  // Connect a mock extension with allowAllBots: true and blockedBots: ["blocked-bot"].
  const pair = devices.createPairingCode();
  const extOrigin = "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const ws1 = new WebSocket(`ws://127.0.0.1:${wsPort}/ws`, { headers: { origin: extOrigin } });
  const paired: any = await new Promise((resolve) => {
    ws1.on("open", () => ws1.send(JSON.stringify({ v: PROTOCOL_VERSION, type: "pair", code: pair.code, deviceName: "Test" })));
    ws1.on("message", (buf) => {
      const m = JSON.parse(buf.toString("utf8"));
      if (m.type === "paired") resolve(m);
    });
  });
  ws1.close();

  const ws2 = new WebSocket(`ws://127.0.0.1:${wsPort}/ws`, { headers: { origin: extOrigin } });
  await new Promise<void>((resolve) => {
    ws2.on("open", () => ws2.send(JSON.stringify({
      v: PROTOCOL_VERSION, type: "hello", protocol: PROTOCOL_VERSION,
      deviceId: paired.deviceId, token: paired.token, extVersion: "0.7.0",
      allowAllBots: true, botsEnabled: [], botsBlocked: ["blocked-bot"], tasks: [],
    })));
    ws2.on("message", (buf) => {
      if (JSON.parse(buf.toString("utf8")).type === "welcome") resolve();
    });
  });

  try {
    // 1. Brand-new bot "tester" via ?bot=tester works without bots.json registration.
    const rTester = await mcpPost(mcpPort, "/mcp?bot=tester", sharedToken, {
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "mybrowser_status", arguments: {} },
    });
    assert.equal(rTester.status, 200);
    const parsedTester = JSON.parse(rTester.data.result.content[0].text);
    assert.equal(parsedTester.device, "online");
    assert.equal(parsedTester.enabledHere, true);

    // 2. X-Threebot-Bot header works too, and blocked-bot is denied.
    const rBlocked = await mcpPost(mcpPort, "/mcp", sharedToken, {
      jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "mybrowser_status", arguments: {} },
    }, { "x-threebot-bot": "blocked-bot" });
    assert.equal(rBlocked.status, 200);
    const parsedBlocked = JSON.parse(rBlocked.data.result.content[0].text);
    assert.equal(parsedBlocked.enabledHere, false);

    // 3. Traversal slugs ("..", ".") are rejected with 401.
    const rBad = await mcpPost(mcpPort, "/mcp?bot=..", sharedToken, {
      jsonrpc: "2.0", id: 3, method: "tools/list",
    });
    assert.equal(rBad.status, 401);

    // 4. Default slug ("threebot") when neither header nor query param is sent.
    const rDefault = await mcpPost(mcpPort, "/mcp", sharedToken, {
      jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "mybrowser_status", arguments: {} },
    });
    assert.equal(rDefault.status, 200);
    assert.equal(JSON.parse(rDefault.data.result.content[0].text).enabledHere, true);
  } finally {
    ws2.close();
    await Promise.all([wsServer.close(), mcp.close()]);
  }
});

test("v0.7.0 public OSS hygiene: no hardcoded personal Tailscale hostname or personal device labels in source", () => {
  const filesToCheck = [
    "extension/manifest.json",
    "extension/src/sw/sw.js",
    "extension/src/panel/swClient.ts",
    "extension/src/panel/App.tsx",
    "extension/src/overlay/page-overlay.js",
    "bridge/main.mts",
    "bridge/cli.mts",
    "bridge/core/tools.mts",
  ];
  const forbidden = [/cristianbdev-hp/i, /tail3c914c/i, /Brave-Lenovo/i, /Cristian's browser/i];
  for (const rel of filesToCheck) {
    const content = fs.readFileSync(path.join(ROOT, rel), "utf8");
    for (const pat of forbidden) {
      assert.equal(pat.test(content), false, `${rel} must not contain personal identifier matching ${pat}`);
    }
  }
});
