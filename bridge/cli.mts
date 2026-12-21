import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { resolveAdminSocketPath, resolveStateDir } from "./adapters/store-json.mts";
import { formatShortCode } from "../shared/setup-code.mts";
import { normalizeBotSlugInput } from "../shared/bot-slug.mts";

const ADMIN_SOCK = resolveAdminSocketPath();
const DATA_DIR = resolveStateDir();
const MCP_PORT = Number(process.env.THREEBOT_BROWSER_MCP_PORT ?? 3792);

function adminRequest(method: string, route: string, body?: unknown): Promise<{ status: number; data: any }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? "" : JSON.stringify(body);
    const req = http.request(
      {
        socketPath: ADMIN_SOCK,
        path: route,
        method,
        headers: payload ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {},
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
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function mustAdmin(method: string, route: string, body?: unknown): Promise<any> {
  try {
    const { status, data } = await adminRequest(method, route, body);
    if (status >= 400) {
      console.error(`Bridge error: HTTP ${status} ${data?.error ?? ""}`.trim());
      process.exit(1);
    }
    return data;
  } catch (err) {
    console.error(`Cannot reach bridge admin socket at ${ADMIN_SOCK} (${err instanceof Error ? err.message : String(err)}). Is the bridge running?`);
    process.exit(1);
  }
}

const argv = process.argv.slice(2);
const [cmd, arg, arg2] = argv;

function resolveHumanSlug(raw: string | undefined): string {
  const slug = normalizeBotSlugInput(raw);
  if (!slug) {
    console.error("Identificador de Bot inválido.");
    process.exit(2);
  }
  if (raw !== slug) console.log(`note: using "${slug}"`);
  return slug;
}

function parseTtlFlag(): string {
  const idx = argv.indexOf("--ttl");
  if (idx === -1) return "24h";
  const raw = argv[idx + 1] ?? "";
  if (!["1h", "24h", "7d"].includes(raw)) {
    console.error("Usage: --ttl 1h|24h|7d (the one-time code redemption window; default 24h)");
    process.exit(1);
  }
  return raw;
}

if (cmd === "pair") {
  const ttl = parseTtlFlag();
  // ADA-06: the bridge admin socket is the single source of truth for URLs and the setup code.
  const data = await mustAdmin("POST", "/pair", { scopes: ["browser"], ttl });
  if (typeof data.setupCode === "string" && data.setupCode) {
    // Full connection code alone on its own line (copy-paste friendly).
    console.log(data.setupCode);
  } else {
    if (data.setupCodeError === "threebot_url_loopback_with_public_wss") {
      console.log("No connection code: THREEBOT_BROWSER_PUBLIC_WSS_URL is remote but THREEBOT_URL points to loopback. Configure THREEBOT_URL with the public address of your Threebot (for example https://your-server.ts.net:10005/).");
    } else {
      console.log(`No connection code: ${data.setupCodeError || "invalid_configuration"}`);
    }
  }
  console.log(`Short code (only if Threebot and the browser are on this same computer): ${formatShortCode(data.code)}`);
  console.log(`Bridge URL: ${data.bridgeWssUrl || `ws://127.0.0.1:${process.env.THREEBOT_BROWSER_WS_PORT ?? 3791}/ws`}`);
  console.log(`Threebot URL: ${data.threebotUrl || "http://127.0.0.1:3780/"}`);
  console.log(`Scopes: ${(data.scopes as string[]).join(",")}`);
  console.log(`One-time code (redeem within ${ttl}; max 5 tries). The TTL is only the window to redeem this code once. After pairing, the device stays paired until revoked.`);
  console.log(`La próxima vez, desde cualquier carpeta: npm --prefix ${path.resolve(import.meta.dirname, "..")} run pair`);
  process.exit(0);
}

if (cmd === "bot-token") {
  const botSlug = resolveHumanSlug(arg);
  const data = await mustAdmin("POST", "/bots/token", { botSlug });
  console.log(`MCP URL: http://127.0.0.1:${MCP_PORT}/mcp`);
  console.log(`Bot: ${data.botSlug}`);
  console.log(`Authorization header: Bearer ${data.token}`);
  console.log("Cryptographically bound to this bot slug (cannot impersonate other bots). Works automatically unless blocked in the extension.");
  process.exit(0);
}

if (cmd === "mcp-secret" && arg === "--rotate") {
  await mustAdmin("POST", "/mcp-secret/rotate", {});
  console.log("MCP master secret rotated. Previously derived tbb1.* tokens are now invalid.");
  process.exit(0);
}

if (cmd === "status") {
  console.log(JSON.stringify(await mustAdmin("GET", "/status"), null, 2));
  process.exit(0);
}

if (cmd === "devices") {
  if (arg === "list") {
    const data = await mustAdmin("GET", "/status");
    console.log(JSON.stringify(data.devices, null, 2));
    process.exit(0);
  }
  if ((arg === "grant" || arg === "revoke") && arg2) {
    const scope = argv[3];
    if (scope !== "browser") {
      console.error(`Usage: node bridge/cli.mts devices ${arg} <deviceId> browser`);
      process.exit(1);
    }
    const data = await mustAdmin("POST", `/devices/${arg}`, { deviceId: arg2, scope });
    console.log(JSON.stringify(data, null, 2));
    process.exit(0);
  }
  console.error("Usage: node bridge/cli.mts devices <list|grant <id> <scope>|revoke <id> <scope>>");
  process.exit(1);
}

if (cmd === "bots") {
  if ((arg === "enable" || arg === "disable") && arg2) {
    const botSlug = resolveHumanSlug(arg2);
    const data = await mustAdmin("POST", `/bots/${arg}`, { botSlug });
    if (arg === "enable") {
      console.log(`MCP URL: http://127.0.0.1:${MCP_PORT}/mcp`);
      console.log(`Bot: ${data.botSlug}`);
      console.log(`Bearer token (save in Threebot Settings → Apps, shown once): ${data.token}`);
    } else {
      console.log(JSON.stringify(data, null, 2));
    }
    process.exit(0);
  }
  console.error("Usage: node bridge/cli.mts bots <enable|disable> <botSlug>");
  process.exit(1);
}

// Backwards-compatible alias from Phase 0.
if (cmd === "enable-bot" && arg) {
  const botSlug = resolveHumanSlug(arg);
  const data = await mustAdmin("POST", "/bots/enable", { botSlug });
  console.log(`MCP URL: http://127.0.0.1:${MCP_PORT}/mcp`);
  console.log(`Bot: ${data.botSlug}`);
  console.log(`Bearer token (save in Threebot Settings → Apps, shown once): ${data.token}`);
  process.exit(0);
}

if (cmd === "doctor") {
  const checks: Array<Record<string, unknown>> = [];
  let statusData: any = null;
  try {
    statusData = await mustAdmin("GET", "/status");
    checks.push({ check: "admin_unix_socket", ok: statusData.ok === true });
  } catch {
    checks.push({ check: "admin_unix_socket", ok: false });
  }
  try {
    const mode = fs.statSync(ADMIN_SOCK).mode & 0o777;
    checks.push({ check: "admin_socket_mode_0600", ok: mode === 0o600, mode: mode.toString(8) });
  } catch {
    checks.push({ check: "admin_socket_mode_0600", ok: false });
  }
  if (fs.existsSync(DATA_DIR)) {
    const mode = fs.statSync(DATA_DIR).mode & 0o777;
    checks.push({ check: "data_dir_mode_0700", ok: mode === 0o700, mode: mode.toString(8) });
    for (const f of ["devices.json", "bots.json", "mcp-secret.json", "audit.jsonl"]) {
      const p = path.join(DATA_DIR, f);
      if (fs.existsSync(p)) {
        const fm = fs.statSync(p).mode & 0o777;
        checks.push({ check: `file_${f}_mode_0600`, ok: fm === 0o600, mode: fm.toString(8) });
      }
    }
  }
  try {
    const out = execFileSync("tailscale", ["serve", "status"], { encoding: "utf8" });
    const has10007Tailnet = out.includes(":10007 (tailnet only)");
    const has10007Funnel = out.includes(":10007 (Funnel on)");
    checks.push({ check: "tailscale_serve_10007_tailnet_only", ok: has10007Tailnet && !has10007Funnel });
  } catch (err) {
    checks.push({ check: "tailscale_serve_10007_tailnet_only", ok: false, error: String(err) });
  }
  const allOk = checks.every((c) => c.ok);
  const notices: string[] = [];
  const migration = statusData?.slugMigration;
  if (migration && Array.isArray(migration.notices)) {
    for (const notice of migration.notices) {
      const slug = typeof notice?.slug === "string" ? notice.slug : "";
      if (!slug) continue;
      if (notice.kind === "revoked_normalized") {
        notices.push(`${slug} quedó revocado por la migración; npm run bot-token -- ${slug}… o bots enable ${slug} para reactivarlo.`);
      } else if (notice.kind === "bot_record_removed") {
        notices.push(`Se eliminó un registro de token de Bot con slug no canónico (${slug}); usa npm run bot-token -- ${slug} si necesitas uno nuevo.`);
      }
    }
  }
  console.log(JSON.stringify({ ok: allOk, checks, ...(notices.length ? { notices } : {}) }, null, 2));
  process.exit(allOk ? 0 : 1);
}

console.log("Usage: npm run pair [-- --ttl 1h|24h|7d] | npm run bot-token -- <slug> | node bridge/cli.mts mcp-secret --rotate | status | devices <list|grant|revoke ...> | bots <enable|disable> <slug> | doctor");
