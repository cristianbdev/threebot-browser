import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { JsonFileStore } from "../bridge/adapters/store-json.mts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("S10 package.json exposes npm run pair/doctor/bridge/bot-token and version 0.9.1", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  assert.equal(pkg.version, "0.9.1");
  assert.equal(pkg.scripts.pair, "node bridge/cli.mts pair");
  assert.equal(pkg.scripts.doctor, "node bridge/cli.mts doctor");
  assert.equal(pkg.scripts.bridge, "node bridge/main.mts");
  assert.equal(pkg.scripts["bot-token"], "node bridge/cli.mts bot-token");
  const panel = fs.readFileSync(path.join(ROOT, "extension/src/panel/App.tsx"), "utf8");
  assert.equal(/node bridge\/cli\.mts/.test(panel), false, "panel must not use bare node bridge/cli.mts commands");
  assert.match(panel, /npm run pair/);
  assert.match(panel, /strip\.updateBridgeHint/);
  const enCatalog = JSON.parse(fs.readFileSync(path.join(ROOT, "shared/i18n/en.json"), "utf8"));
  const esCatalog = JSON.parse(fs.readFileSync(path.join(ROOT, "shared/i18n/es.json"), "utf8"));
  assert.match(enCatalog["strip.updateBridgeHint"], /npm run bot-token -- /);
  assert.match(esCatalog["strip.updateBridgeHint"], /npm run bot-token -- /);
  assert.equal(/node bridge\/main\.mts/.test(panel), false);
});

test("S10 CLI: pair prints absolute npm --prefix line; bot-token normalizes human slug and exits 2 on invalid; doctor reports slug migration", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-v09-cli-"));
  t.after(() => { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ } });
  const store = new JsonFileStore(tmpDir);
  store.saveMcpMasterSecret("a".repeat(64), ["Tester", "tester"]);
  store.saveBots([{ botSlug: "Tester", tokenHash: "b".repeat(64), createdAt: 1 }]);
  const env = {
    ...process.env,
    THREEBOT_BROWSER_DATA_DIR: tmpDir,
    THREEBOT_BROWSER_ADMIN_SOCK: path.join(tmpDir, "admin.sock"),
    THREEBOT_BROWSER_WS_PORT: "0",
    THREEBOT_BROWSER_MCP_PORT: "0",
    THREEBOT_URL: "http://127.0.0.1:3780/",
    THREEBOT_BROWSER_PUBLIC_WSS_URL: "",
  };
  const child = spawn(process.execPath, ["bridge/main.mts"], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  let err = "";
  child.stdout.on("data", (d: Buffer) => { out += d.toString(); });
  child.stderr.on("data", (d: Buffer) => { err += d.toString(); });
  t.after(() => { try { child.kill("SIGKILL"); } catch { /* ignore */ } });
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (out.split("\n").some((line) => line.includes('"event":"bridge.started"'))) break;
    if (child.exitCode !== null) throw new Error(`bridge exited early: ${err}`);
    await sleep(50);
  }
  assert.match(out, /"event":"bridge\.started"/);
  const audit = path.join(tmpDir, "audit.jsonl");
  assert.match(fs.readFileSync(audit, "utf8"), /"event":"bots\.slug_migrated"/);
  assert.deepEqual(store.loadBots(), [], "uppercase BotTokenRecord removed at load");
  assert.deepEqual(store.loadOrCreateMcpMasterSecret().revokedSlugs, ["tester"]);

  const cliEnv = {
    ...process.env,
    THREEBOT_BROWSER_DATA_DIR: tmpDir,
    THREEBOT_BROWSER_ADMIN_SOCK: path.join(tmpDir, "admin.sock"),
  };
  const pairOut = execFileSync(process.execPath, ["bridge/cli.mts", "pair"], { cwd: ROOT, env: cliEnv, encoding: "utf8", timeout: 10_000 });
  assert.match(pairOut, new RegExp(`La próxima vez, desde cualquier carpeta: npm --prefix ${ROOT.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} run pair`));

  const tokenOut = execFileSync(process.execPath, ["bridge/cli.mts", "bot-token", " Tester "], { cwd: ROOT, env: cliEnv, encoding: "utf8", timeout: 10_000 });
  assert.match(tokenOut, /note: using "tester"/);
  assert.match(tokenOut, /Bot: tester/);
  assert.match(tokenOut, /Authorization header: Bearer tbb1\.tester\.[0-9a-f]{64}/);

  const invalid = spawnSync(process.execPath, ["bridge/cli.mts", "bot-token", "../x"], { cwd: ROOT, env: cliEnv, encoding: "utf8", timeout: 10_000 });
  assert.equal(invalid.status, 2);
  assert.match(invalid.stderr, /Identificador de Bot inválido/);

  const doctor = spawnSync(process.execPath, ["bridge/cli.mts", "doctor"], { cwd: ROOT, env: cliEnv, encoding: "utf8", timeout: 15_000 });
  const doctorJson = JSON.parse(doctor.stdout.slice(doctor.stdout.indexOf("{")));
  assert.ok(Array.isArray(doctorJson.notices), `expected migration notices: ${doctor.stdout}`);
  assert.ok(doctorJson.notices.some((n: string) => n.includes("tester quedó revocado por la migración")), doctor.stdout);
  assert.ok(doctorJson.notices.some((n: string) => n.includes("slug no canónico (Tester)")), doctor.stdout);
});
