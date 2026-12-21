import http from "node:http";
import { DeviceManager } from "./core/devices.mts";
import { TaskManager } from "./core/tasks.mts";
import { ToolExecutor } from "./core/tools.mts";
import { JsonFileStore, resolveAdminSocketPath, resolveStateDir } from "./adapters/store-json.mts";
import { ExtensionWsServer } from "./adapters/ws-server.mts";
import { LoopbackMcpServer } from "./adapters/mcp-http.mts";
import { AdminSocketServer, InMemoryBotRegistry, migrateBotSlugStateOnLoad } from "./adapters/admin-socket.mts";
import { CdpRelay } from "./adapters/cdp-relay.mts";
import { PwExecutor } from "./adapters/pw-executor.mts";
import { ScreenRecorder } from "./adapters/screen-recorder.mts";
import { formatShortCode } from "../shared/setup-code.mts";

const DATA_DIR = resolveStateDir();
const ADMIN_SOCK = resolveAdminSocketPath();
const WS_PORT = Number(process.env.THREEBOT_BROWSER_WS_PORT ?? 3791);
const MCP_PORT = Number(process.env.THREEBOT_BROWSER_MCP_PORT ?? 3792);
const THREEBOT_URL = process.env.THREEBOT_URL ?? "http://127.0.0.1:3780/";
// ADA-06: the bridge is the single source of truth for its public WSS URL.
const PUBLIC_WSS_URL = (process.env.THREEBOT_BROWSER_PUBLIC_WSS_URL ?? "").trim();
let mcpPortBound = MCP_PORT;

const store = new JsonFileStore(DATA_DIR);
const devices = new DeviceManager({
  initialDevices: store.loadDevices(),
  onChange: () => store.saveDevices(devices.listDevices()),
});
const tasks = new TaskManager();
const loadedMcpMaster = store.loadOrCreateMcpMasterSecret();
const slugMigration = migrateBotSlugStateOnLoad(
  store,
  store.loadBots(),
  loadedMcpMaster.secret,
  loadedMcpMaster.revokedSlugs,
);
const mcpMaster = { secret: loadedMcpMaster.secret };
const bots = new InMemoryBotRegistry(
  slugMigration.bots,
  (list) => store.saveBots(list),
  mcpMaster.secret,
  (secret, revokedSlugs) => store.saveMcpMasterSecret(secret, revokedSlugs),
  slugMigration.revokedSlugs,
);
const mcpSeenAt = new Map<string, number>();

const wsServer = new ExtensionWsServer({
  host: "127.0.0.1",
  port: WS_PORT,
  threebotUrl: THREEBOT_URL,
  devices,
  tasks,
  store,
  mcpSeenAt,
  bots,
  mcpUrl: () => `http://127.0.0.1:${mcpPortBound}/mcp`,
});

// Option B1: task-scoped loopback CDP relay + playwright-core hands + CDP screencast recorder.
const relay = new CdpRelay({ wsServer, tasks });
await relay.listen();
const recorder = new ScreenRecorder({ dataDir: DATA_DIR });
const hands = new PwExecutor({ tasks, wsServer, relay, recorder, dataDir: DATA_DIR });
const tools = new ToolExecutor({ tasks, wsServer, devices, store, hands });
const mcpServer = new LoopbackMcpServer({
  port: MCP_PORT, bots, tools, store, mcpSeenAt,
  onMcpSeen: () => wsServer.pushMcpSeen(),
});
const adminServer = new AdminSocketServer({
  socketPath: ADMIN_SOCK,
  devices,
  tasks,
  wsServer,
  bots,
  store,
  threebotUrl: THREEBOT_URL,
  publicWssUrl: PUBLIC_WSS_URL,
  extraStatus: () => ({
    mcpListen: `http://127.0.0.1:${mcpPortBound}/mcp`,
    dataDir: DATA_DIR,
    mcpSeenAt: Object.fromEntries(mcpSeenAt),
    cdpRelaySessions: relay.sessionCount(),
    ...(slugMigration.migrated
      ? { slugMigration: { migrated: true, notices: slugMigration.notices } }
      : {}),
  }),
});

const wsBound = await wsServer.listen();
const mcpBound = await mcpServer.listen();
mcpPortBound = mcpBound.port;
const adminBound = await adminServer.listen();

console.log(
  JSON.stringify({
    event: "bridge.started",
    wsListen: `http://127.0.0.1:${wsBound.port}/ws`,
    mcpListen: `http://127.0.0.1:${mcpBound.port}/mcp`,
    adminSocket: adminBound.socketPath,
    threebotUrl: THREEBOT_URL,
    dataDir: DATA_DIR,
  }),
);

function adminPost(route: string, body: unknown): Promise<{ status: number; data: any }> {
  return new Promise((resolve) => {
    const payload = JSON.stringify(body);
    const req = http.request(
      {
        socketPath: ADMIN_SOCK,
        path: route,
        method: "POST",
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(payload) },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          let data: any = null;
          try { data = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { /* leave null */ }
          resolve({ status: res.statusCode ?? 0, data });
        });
      },
    );
    req.on("error", () => resolve({ status: 0, data: null }));
    req.write(payload);
    req.end();
  });
}

// First-start helper (Ada §2.2): only in an interactive TTY with zero active devices.
// Never in non-interactive logs (systemd/journald). Single-use, 15 minutes, 5 attempts.
async function emitFirstRunSetupCode(): Promise<void> {
  if (process.stdout.isTTY !== true) return;
  if (devices.listDevices().some((d) => !d.revokedAt)) return;
  const { status, data } = await adminPost("/pair", { scopes: ["browser"], ttl: "15m" });
  if (status !== 200 || !data) return;
  console.log("Connect this browser with this one-time code (valid 15 min):");
  if (data.setupCode) console.log(data.setupCode);
  else console.log(`No connection code could be generated (${data.setupCodeError ?? "invalid_configuration"}).`);
  console.log(`Short code (only if Threebot and the browser are on this same computer): ${formatShortCode(data.code)}`);
}
await emitFirstRunSetupCode();

const shutdown = async () => {
  await hands.dispose().catch(() => {});
  await Promise.all([wsServer.close(), mcpServer.close(), adminServer.close(), relay.close()]);
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
