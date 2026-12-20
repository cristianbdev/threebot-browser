import { DeviceManager } from "./core/devices.mts";
import { TaskManager } from "./core/tasks.mts";
import { ToolExecutor } from "./core/tools.mts";
import { JsonFileStore, resolveAdminSocketPath, resolveStateDir } from "./adapters/store-json.mts";
import { ExtensionWsServer } from "./adapters/ws-server.mts";
import { LoopbackMcpServer } from "./adapters/mcp-http.mts";
import { AdminSocketServer, InMemoryBotRegistry } from "./adapters/admin-socket.mts";
import { T3ChatAdapter } from "./adapters/t3-chat.mts";

const DATA_DIR = resolveStateDir();
const ADMIN_SOCK = resolveAdminSocketPath();
const WS_PORT = Number(process.env.THREEBOT_BROWSER_WS_PORT ?? 3791);
const MCP_PORT = Number(process.env.THREEBOT_BROWSER_MCP_PORT ?? 3792);
const THREEBOT_URL = process.env.THREEBOT_URL ?? "https://cristianbdev-hp.tail3c914c.ts.net:10005/";
const BOTS_ROOT = process.env.THREEBOT_BROWSER_BOTS_ROOT ?? "/home/cristianbdev/threebot/home/bots";
const T3_BASE_URL = process.env.THREEBOT_BROWSER_T3_URL ?? "http://127.0.0.1:3773";

const store = new JsonFileStore(DATA_DIR);
const devices = new DeviceManager({
  initialDevices: store.loadDevices(),
  onChange: () => store.saveDevices(devices.listDevices()),
});
const tasks = new TaskManager();
const bots = new InMemoryBotRegistry(store.loadBots(), (list) => store.saveBots(list));

// Late binding: chat needs the WS server (shared-task creation) and vice versa.
let wsServerRef: ExtensionWsServer | null = null;
const requireWs = (): ExtensionWsServer => {
  if (!wsServerRef) throw new Error("ws server not ready");
  return wsServerRef;
};

const chat = new T3ChatAdapter({
  botsRoot: BOTS_ROOT,
  baseUrl: T3_BASE_URL,
  getToken: () => store.loadT3Token(),
  tasks,
  createSharedTask: async (deviceId, payload) => requireWs().request(deviceId, "task.createShared", payload),
  findDeviceForBot: (slug) => requireWs().findDeviceForBot(slug),
  onTaskDispatchFailed: (deviceId, taskId, epochBeforeEnd) => {
    // ARGUS-07: the epoch captured before the bridge record was ended, plus an
    // ungated task.end so the extension cannot keep a zombie task alive.
    const ws = requireWs();
    void ws.request(deviceId, "cmd", {
      cmd: { taskId, epoch: epochBeforeEnd, op: "close", args: {} },
    }, 5_000).catch(() => {});
    ws.sendToDevice(deviceId, { type: "task.end", taskId, reason: "dispatch_failed" });
  },
});

const wsServer = new ExtensionWsServer({
  host: "127.0.0.1",
  port: WS_PORT,
  threebotUrl: THREEBOT_URL,
  devices,
  tasks,
  store,
  chat,
});
wsServerRef = wsServer;

const tools = new ToolExecutor({ tasks, wsServer, devices, store });
const mcpServer = new LoopbackMcpServer({ port: MCP_PORT, bots, tools, store });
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
    t3TokenPresent: Boolean(store.loadT3Token()),
    botsRoot: BOTS_ROOT,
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
  chat.close();
  await Promise.all([wsServer.close(), mcpServer.close(), adminServer.close()]);
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
