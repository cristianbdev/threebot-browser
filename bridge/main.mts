import path from "node:path";
import { fileURLToPath } from "node:url";
import { DeviceManager } from "./core/devices.mts";
import { LeaseManager } from "./core/leases.mts";
import { JsonFileStore } from "./adapters/store-json.mts";
import { ExtensionWsServer } from "./adapters/ws-server.mts";
import { LoopbackMcpServer } from "./adapters/mcp-http.mts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.THREEBOT_BROWSER_DATA_DIR ?? path.resolve(__dirname, "../.data");
const WS_PORT = Number(process.env.THREEBOT_BROWSER_WS_PORT ?? 3791);
const MCP_PORT = Number(process.env.THREEBOT_BROWSER_MCP_PORT ?? 3792);
const THREEBOT_URL = process.env.THREEBOT_URL ?? "https://cristianbdev-hp.tail3c914c.ts.net:10005/";

const store = new JsonFileStore(DATA_DIR);
const devices = new DeviceManager({
  initialDevices: store.loadDevices(),
  onChange: () => store.saveDevices(devices.listDevices()),
});
const leases = new LeaseManager();

const wsServer = new ExtensionWsServer({
  host: "127.0.0.1",
  port: WS_PORT,
  threebotUrl: THREEBOT_URL,
  devices,
  leases,
  store,
});

const mcpServer = new LoopbackMcpServer({
  port: MCP_PORT,
  devices,
  leases,
  wsServer,
  store,
  initialBots: store.loadBots(),
});

const wsBound = await wsServer.listen();
const mcpBound = await mcpServer.listen();

console.log(
  JSON.stringify({
    event: "bridge.started",
    wsListen: `http://127.0.0.1:${wsBound.port}/ws`,
    mcpListen: `http://127.0.0.1:${mcpBound.port}/mcp`,
    threebotUrl: THREEBOT_URL,
    dataDir: DATA_DIR,
  }),
);

const shutdown = async () => {
  await Promise.all([wsServer.close(), mcpServer.close()]);
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
