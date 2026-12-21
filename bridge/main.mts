import { DeviceManager } from "./core/devices.mts";
import { TaskManager } from "./core/tasks.mts";
import { ToolExecutor } from "./core/tools.mts";
import { JsonFileStore, resolveAdminSocketPath, resolveStateDir } from "./adapters/store-json.mts";
import { ExtensionWsServer } from "./adapters/ws-server.mts";
import { LoopbackMcpServer } from "./adapters/mcp-http.mts";
import { AdminSocketServer, InMemoryBotRegistry } from "./adapters/admin-socket.mts";
import { CdpRelay } from "./adapters/cdp-relay.mts";
import { PwExecutor } from "./adapters/pw-executor.mts";
import { ScreenRecorder } from "./adapters/screen-recorder.mts";

const DATA_DIR = resolveStateDir();
const ADMIN_SOCK = resolveAdminSocketPath();
const WS_PORT = Number(process.env.THREEBOT_BROWSER_WS_PORT ?? 3791);
const MCP_PORT = Number(process.env.THREEBOT_BROWSER_MCP_PORT ?? 3792);
const THREEBOT_URL = process.env.THREEBOT_URL ?? "http://127.0.0.1:3780/";

const store = new JsonFileStore(DATA_DIR);
const devices = new DeviceManager({
  initialDevices: store.loadDevices(),
  onChange: () => store.saveDevices(devices.listDevices()),
});
const tasks = new TaskManager();
const mcpMaster = store.loadOrCreateMcpMasterSecret();
const bots = new InMemoryBotRegistry(
  store.loadBots(),
  (list) => store.saveBots(list),
  mcpMaster.secret,
  (secret, revokedSlugs) => store.saveMcpMasterSecret(secret, revokedSlugs),
  mcpMaster.revokedSlugs,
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
  extraStatus: () => ({
    mcpListen: `http://127.0.0.1:${MCP_PORT}/mcp`,
    dataDir: DATA_DIR,
    mcpSeenAt: Object.fromEntries(mcpSeenAt),
    cdpRelaySessions: relay.sessionCount(),
  }),
});

const wsBound = await wsServer.listen();
const mcpBound = await mcpServer.listen();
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

const shutdown = async () => {
  await hands.dispose().catch(() => {});
  await Promise.all([wsServer.close(), mcpServer.close(), adminServer.close(), relay.close()]);
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
