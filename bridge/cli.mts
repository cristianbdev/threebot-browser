import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { normalizeScopes } from "./core/devices.mts";
import { resolveAdminSocketPath, resolveStateDir } from "./adapters/store-json.mts";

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

function parseScopesFlag(): string[] {
  const idx = argv.indexOf("--scope");
  if (idx === -1) return ["browser"];
  const raw = argv[idx + 1] ?? "";
  const scopes = normalizeScopes(raw.split(",").map((s) => s.trim()).filter(Boolean));
  if (!scopes || scopes.length === 0) {
    console.error("Usage: --scope browser|chat|browser,chat");
    process.exit(1);
  }
  return scopes;
}

if (cmd === "pair") {
  const data = await mustAdmin("POST", "/pair", { scopes: parseScopesFlag() });
  console.log(`Bridge WSS: wss://cristianbdev-hp.tail3c914c.ts.net:10007/ws`);
  console.log(`Scopes: ${(data.scopes as string[]).join(",")}`);
  console.log(`One-time code (10 min TTL, max 5 tries): ${data.code}`);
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
    if (scope !== "browser" && scope !== "chat") {
      console.error(`Usage: node bridge/cli.mts devices ${arg} <deviceId> <browser|chat>`);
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
    const data = await mustAdmin("POST", `/bots/${arg}`, { botSlug: arg2 });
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
  const data = await mustAdmin("POST", "/bots/enable", { botSlug: arg });
  console.log(`MCP URL: http://127.0.0.1:${MCP_PORT}/mcp`);
  console.log(`Bot: ${data.botSlug}`);
  console.log(`Bearer token (save in Threebot Settings → Apps, shown once): ${data.token}`);
  process.exit(0);
}

if (cmd === "t3" && arg === "setup") {
  let token: string;
  try {
    token = execFileSync("t3", [
      "auth", "session", "issue",
      "--label", "threebot-browser",
      "--ttl", "365d",
      "--scope", "orchestration:read",
      "--scope", "orchestration:operate",
      "--token-only",
    ], { encoding: "utf8", timeout: 30_000 }).trim();
  } catch (err) {
    console.error(`t3 auth session issue failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
  if (!token) {
    console.error("t3 returned an empty token.");
    process.exit(1);
  }
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  const tokenPath = path.join(DATA_DIR, "t3-token");
  const tmp = `${tokenPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, token + "\n", { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, tokenPath);
  console.log(`T3 token stored at ${tokenPath} (0600). Revoke with: t3 auth session revoke`);
  process.exit(0);
}

if (cmd === "doctor") {
  const checks: Array<Record<string, unknown>> = [];
  try {
    const data = await mustAdmin("GET", "/status");
    checks.push({ check: "admin_unix_socket", ok: data.ok === true });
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
    for (const f of ["devices.json", "bots.json", "audit.jsonl", "t3-token"]) {
      const p = path.join(DATA_DIR, f);
      if (fs.existsSync(p)) {
        const fm = fs.statSync(p).mode & 0o777;
        checks.push({ check: `file_${f}_mode_0600`, ok: fm === 0o600, mode: fm.toString(8) });
      }
    }
    checks.push({ check: "t3_token_present", ok: fs.existsSync(path.join(DATA_DIR, "t3-token")) });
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
  console.log(JSON.stringify({ ok: allOk, checks }, null, 2));
  process.exit(allOk ? 0 : 1);
}

console.log("Usage: node bridge/cli.mts <pair [--scope browser,chat] | status | devices <list|grant|revoke ...> | bots <enable|disable> <slug> | t3 setup | doctor>");
