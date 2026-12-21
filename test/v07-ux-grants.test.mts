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

test("v0.7.0 ARGUS-36 derived HMAC bot tokens bind identity cryptographically and resist spoofing", async () => {
  const devices = new DeviceManager();
  const tasks = new TaskManager();
  const bots = new InMemoryBotRegistry();
  const { token: testerToken } = bots.deriveBotToken("tester");
  const { token: blockedToken } = bots.deriveBotToken("blocked-bot");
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
    // 1. Derived token for "tester" authenticates cleanly without bots.json registration.
    const rTester = await mcpPost(mcpPort, "/mcp", testerToken, {
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "mybrowser_status", arguments: {} },
    });
    assert.equal(rTester.status, 200);
    const parsedTester = JSON.parse(rTester.data.result.content[0].text);
    assert.equal(parsedTester.device, "online");
    assert.equal(parsedTester.enabledHere, true);

    // 2. Spoofing X-Threebot-Bot or ?bot= with blocked-bot's token CANNOT bypass blocklist!
    const rSpoof = await mcpPost(mcpPort, "/mcp?bot=tester", blockedToken, {
      jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "mybrowser_status", arguments: {} },
    }, { "x-threebot-bot": "tester" });
    assert.equal(rSpoof.status, 200);
    const parsedSpoof = JSON.parse(rSpoof.data.result.content[0].text);
    assert.equal(parsedSpoof.enabledHere, false, "caller headers/query must never override cryptographically bound slug");

    // 3. Tampering with the slug segment in tbb1.<slug>.<mac> is rejected with 401.
    const tampered = blockedToken.replace("tbb1.blocked-bot.", "tbb1.tester.");
    const rTamper = await mcpPost(mcpPort, "/mcp", tampered, {
      jsonrpc: "2.0", id: 3, method: "tools/list",
    });
    assert.equal(rTamper.status, 401);

    // 4. Invalid/traversal slugs throw at derive time.
    assert.throws(() => bots.deriveBotToken(".."));
    assert.throws(() => bots.deriveBotToken("."));

    // 5. Rotating master secret invalidates old derived tokens immediately.
    bots.rotateMasterSecret();
    const rAfterRotate = await mcpPost(mcpPort, "/mcp", testerToken, {
      jsonrpc: "2.0", id: 4, method: "tools/list",
    });
    assert.equal(rAfterRotate.status, 401);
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
  const forbidden = [/\.tail[0-9a-f]{5,}\.ts\.net/i, /\/home\/[a-z0-9_-]+\/threebot/i, /Brave-Lenovo/i];
  for (const rel of filesToCheck) {
    const content = fs.readFileSync(path.join(ROOT, rel), "utf8");
    for (const pat of forbidden) {
      assert.equal(pat.test(content), false, `${rel} must not contain personal identifier matching ${pat}`);
    }
  }
});
