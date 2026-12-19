import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MCP_PORT = Number(process.env.THREEBOT_BROWSER_MCP_PORT ?? 3792);
const DATA_DIR = process.env.THREEBOT_BROWSER_DATA_DIR ?? path.resolve(__dirname, "../.data");
const BASE = `http://127.0.0.1:${MCP_PORT}`;

const [cmd, arg] = process.argv.slice(2);

if (cmd === "pair") {
  const res = await fetch(`${BASE}/admin/pair`, { method: "POST" });
  if (!res.ok) {
    console.error(`Bridge error: HTTP ${res.status}`);
    process.exit(1);
  }
  const data = await res.json();
  console.log(`Bridge WSS: wss://cristianbdev-hp.tail3c914c.ts.net:10007/ws`);
  console.log(`One-time code (10 min TTL, max 5 tries): ${data.code}`);
  process.exit(0);
}

if (cmd === "status") {
  const res = await fetch(`${BASE}/admin/status`);
  if (!res.ok) {
    console.error(`Bridge error: HTTP ${res.status}`);
    process.exit(1);
  }
  console.log(JSON.stringify(await res.json(), null, 2));
  process.exit(0);
}

if (cmd === "enable-bot") {
  if (!arg) {
    console.error("Usage: node bridge/cli.mts enable-bot <botSlug>");
    process.exit(1);
  }
  const res = await fetch(`${BASE}/admin/bots/enable`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ botSlug: arg }),
  });
  if (!res.ok) {
    console.error(`Bridge error: HTTP ${res.status}`);
    process.exit(1);
  }
  const data = await res.json();
  console.log(`MCP URL: http://127.0.0.1:${MCP_PORT}/mcp`);
  console.log(`Bot: ${data.botSlug}`);
  console.log(`Bearer token (save in Threebot Settings → Apps, shown once): ${data.token}`);
  process.exit(0);
}

if (cmd === "doctor") {
  const checks = [];
  // 1. Bridge health
  try {
    const r = await fetch(`${BASE}/admin/status`);
    checks.push({ check: "bridge_loopback_admin", ok: r.ok });
  } catch {
    checks.push({ check: "bridge_loopback_admin", ok: false });
  }
  // 2. Data dir permissions
  if (fs.existsSync(DATA_DIR)) {
    const mode = fs.statSync(DATA_DIR).mode & 0o777;
    checks.push({ check: "data_dir_mode_0700", ok: mode === 0o700, mode: mode.toString(8) });
    for (const f of ["devices.json", "bots.json", "audit.jsonl"]) {
      const p = path.join(DATA_DIR, f);
      if (fs.existsSync(p)) {
        const fm = fs.statSync(p).mode & 0o777;
        checks.push({ check: `file_${f}_mode_0600`, ok: fm === 0o600, mode: fm.toString(8) });
      }
    }
  }
  // 3. Tailscale serve tailnet-only (no Funnel on 10007)
  try {
    const out = execFileSync("tailscale", ["serve", "status"], { encoding: "utf8" });
    const has10007Tailnet = out.includes(":10007 (tailnet only)");
    const has10007Funnel = /Funnel on:[\s\S]*?:10007/.test(out);
    checks.push({ check: "tailscale_serve_10007_tailnet_only", ok: has10007Tailnet && !has10007Funnel });
  } catch (err) {
    checks.push({ check: "tailscale_serve_10007_tailnet_only", ok: false, error: String(err) });
  }
  console.log(JSON.stringify({ ok: checks.every((c) => c.ok), checks }, null, 2));
  process.exit(checks.every((c) => c.ok) ? 0 : 1);
}

console.log("Usage: node bridge/cli.mts <pair | status | enable-bot <slug> | doctor>");
