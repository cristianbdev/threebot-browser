import http from "node:http";
import { PROTOCOL_VERSION } from "../../shared/browser-protocol.mts";
import { safeHexEqual, sha256Hex } from "../core/devices.mts";
import { MCP_SERVER_INSTRUCTIONS, ToolExecutor } from "../core/tools.mts";
import type { BotRegistry } from "./admin-socket.mts";
import type { InMemoryBotRegistry } from "./admin-socket.mts";
import type { JsonFileStore } from "./store-json.mts";

const LOOPBACK_RE = /^(127\.0\.0\.1|::1|::ffff:127\.0\.0\.1|\[::1\])$/;
const PROXY_HEADERS = ["x-forwarded-for", "forwarded", "cf-ray", "via", "x-real-ip"] as const;

export interface McpHttpServerOptions {
  port: number;
  bots: InMemoryBotRegistry;
  tools: ToolExecutor;
  store?: JsonFileStore;
  /** Shared signal (Embed v3 row 3): slug -> last authenticated MCP call (epoch ms). */
  mcpSeenAt?: Map<string, number>;
  onMcpSeen?: (botSlug: string) => void;
}

/**
 * Loopback MCP listener only. No admin routes live here (ADA-01): administration is on the
 * 0600 Unix socket. Every request must carry a loopback Host matching the bound port, a
 * JSON content type (POST), no Origin, and no proxy/tunnel headers.
 */
export class LoopbackMcpServer {
  private server: http.Server;
  private opts: McpHttpServerOptions;
  private observedMcpHeaderNames: string[][] = [];

  constructor(opts: McpHttpServerOptions) {
    this.opts = opts;
    this.server = http.createServer(async (req, res) => {
      if (!this.passesGuards(req, res)) return;
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname.startsWith("/admin")) {
        this.sendJson(res, 404, { error: "not found" });
        return;
      }
      if (req.method === "POST" && url.pathname === "/mcp") {
        await this.handleMcp(req, res);
        return;
      }
      if (req.method === "GET" && url.pathname === "/mcp") {
        this.sendJson(res, 405, { error: "use POST for MCP JSON-RPC" });
        return;
      }
      this.sendJson(res, 404, { error: "not found" });
    });
  }

  mcpSeenAtFor(botSlug: string): number | null {
    return this.opts.mcpSeenAt?.get(botSlug) ?? null;
  }

  getObservedHeaderNames(): string[][] {
    return this.observedMcpHeaderNames.map((h) => [...h]);
  }

  async listen(): Promise<{ port: number }> {
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.opts.port, "127.0.0.1", () => {
        this.server.off("error", reject);
        resolve();
      });
    });
    const addr = this.server.address();
    return { port: typeof addr === "object" && addr ? addr.port : this.opts.port };
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private boundPort(): number {
    const addr = this.server.address();
    return typeof addr === "object" && addr ? addr.port : this.opts.port;
  }

  private passesGuards(req: http.IncomingMessage, res: http.ServerResponse): boolean {
    const port = this.boundPort();
    const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]);
    const host = req.headers.host ?? "";
    const remote = req.socket.remoteAddress ?? "";
    const hasProxyHeader = PROXY_HEADERS.some((h) => req.headers[h] !== undefined);
    const contentType = String(req.headers["content-type"] ?? "").toLowerCase();
    const isPost = req.method === "POST";
    const ok =
      LOOPBACK_RE.test(remote) &&
      allowedHosts.has(host) &&
      !hasProxyHeader &&
      req.headers.origin === undefined &&
      (!isPost || contentType.startsWith("application/json"));
    if (!ok) {
      this.opts.store?.appendAudit({ event: "mcp.guard_rejected", outcome: "denied" });
      this.sendJson(res, 403, { error: "forbidden" });
      return false;
    }
    return true;
  }

  private authenticateBot(req: http.IncomingMessage): string | null {
    const auth = req.headers.authorization;
    if (!auth || !auth.startsWith("Bearer ")) return null;
    const token = auth.slice("Bearer ".length).trim();
    if (!token) return null;
    const hash = sha256Hex(token);
    const rec: BotRegistry = this.opts.bots;
    const found = rec.list().find((b) => safeHexEqual(b.tokenHash, hash));
    if (found) return found.botSlug;
    // v0.7.0: shared loopback MCP token so any bot configured with the mybrowser MCP works
    // without separate bridge-side registration. Bot slug comes from X-Threebot-Bot or ?bot=.
    const sharedHash = rec.getSharedTokenHash?.();
    if (sharedHash && safeHexEqual(sharedHash, hash)) {
      const url = new URL(req.url ?? "/mcp", "http://127.0.0.1");
      const rawSlug = String(req.headers["x-threebot-bot"] ?? url.searchParams.get("bot") ?? "threebot").trim();
      if (!rawSlug || rawSlug === "." || rawSlug === ".." || !/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(rawSlug)) {
        return null;
      }
      return rawSlug;
    }
    return null;
  }

  private async handleMcp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    // Gate G3: record only header NAMES (never values/tokens).
    this.observedMcpHeaderNames.push(Object.keys(req.headers).sort());
    if (this.observedMcpHeaderNames.length > 20) this.observedMcpHeaderNames.shift();

    const botSlug = this.authenticateBot(req);
    if (botSlug) {
      this.opts.mcpSeenAt?.set(botSlug, Date.now());
      this.opts.onMcpSeen?.(botSlug);
    }
    if (!botSlug) {
      this.opts.store?.appendAudit({ event: "mcp.auth_failed", outcome: "denied" });
      this.sendJson(res, 401, { error: "unauthorized" });
      return;
    }

    const body = await this.readJsonBody(req);
    if (!body || body.jsonrpc !== "2.0" || typeof body.method !== "string") {
      this.sendJson(res, 400, { jsonrpc: "2.0", id: body?.id ?? null, error: { code: -32600, message: "invalid request" } });
      return;
    }
    const id = body.id ?? null;

    if (body.method === "initialize") {
      this.sendJson(res, 200, {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: "mybrowser", version: "0.3.0" },
          instructions: MCP_SERVER_INSTRUCTIONS,
        },
      });
      return;
    }

    if (body.method === "notifications/initialized") {
      res.writeHead(202);
      res.end();
      return;
    }

    if (body.method === "tools/list") {
      this.sendJson(res, 200, { jsonrpc: "2.0", id, result: { tools: this.opts.tools.listTools() } });
      return;
    }

    if (body.method === "tools/call") {
      const name = typeof body.params?.name === "string" ? body.params.name : "";
      const outcome = await this.opts.tools.call(botSlug, name, body.params?.arguments ?? {});
      if (!outcome.ok) {
        this.sendJson(res, 200, {
          jsonrpc: "2.0",
          id,
          result: {
            isError: true,
            content: [{ type: "text", text: JSON.stringify(outcome.error) }],
          },
        });
        return;
      }
      const content: unknown[] = [{ type: "text", text: JSON.stringify(outcome.payload) }];
      if (outcome.imageBase64) {
        content.push({ type: "image", data: outcome.imageBase64, mimeType: outcome.imageMimeType ?? "image/png" });
      }
      this.sendJson(res, 200, { jsonrpc: "2.0", id, result: { content } });
      return;
    }

    this.sendJson(res, 200, {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${body.method}` },
    });
  }

  private readJsonBody(req: http.IncomingMessage): Promise<any> {
    return new Promise((resolve) => {
      const chunks: Buffer[] = [];
      let total = 0;
      req.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total <= 1024 * 1024) chunks.push(chunk);
      });
      req.on("end", () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
        catch { resolve(null); }
      });
      req.on("error", () => resolve(null));
    });
  }

  private sendJson(res: http.ServerResponse, status: number, data: unknown): void {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(data));
  }
}

export { PROTOCOL_VERSION };
