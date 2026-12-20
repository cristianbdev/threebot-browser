// Reproducible vendoring of pure Threebot modules (ADR-0002, Ada §1.2).
// Usage: node scripts/sync-threebot.mts <path-to-threebot-repo> [expected-sha]
// Copies the import closure of the seed modules plus shared/i18n and the chat
// styles into vendor/threebot/, failing if any import escapes into store/,
// components/ or the gateway, and writes vendor/threebot/MANIFEST.json.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sourceArg = process.argv[2];
const expectedSha = process.argv[3];
if (!sourceArg) {
  console.error("Usage: node scripts/sync-threebot.mts <path-to-threebot-repo> [expected-sha]");
  process.exit(1);
}
const sourceRepo = path.resolve(sourceArg);
const vendorRoot = path.join(repoRoot, "vendor", "threebot");

const SEEDS = [
  "server/t3rpc.mts",
  "web/src/lib/transcript.ts",
  "web/src/lib/botThreads.ts",
  "web/src/lib/modelPicker.ts",
];
const EXTRA_FILES = [
  "web/src/styles/tokens.css",
  "web/src/styles/chat.css",
  "web/src/threebot.css",
];
const EXTRA_DIRS = ["shared/i18n"];
const ALLOWED_EXTERNALS = new Set(["react", "react-dom", "open-bot-avatar"]);
const FORBIDDEN_PREFIXES = ["web/src/store/", "web/src/components/"];

function sha256Hex(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

function isAllowedExternal(spec: string): boolean {
  if (spec.startsWith("node:")) return true;
  if (ALLOWED_EXTERNALS.has(spec)) return true;
  for (const base of ALLOWED_EXTERNALS) {
    if (spec.startsWith(`${base}/`)) return true;
  }
  return false;
}

function assertAllowed(rel: string, importer: string): void {
  if (FORBIDDEN_PREFIXES.some((p) => rel.startsWith(p)) || rel.startsWith("server/gateway")) {
    throw new Error(`Import from ${importer} escapes into forbidden territory: ${rel}`);
  }
}

const IMPORT_RE = /(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?(?:[^"'\n]*?\s+from\s+)?["']([^"']+)["']/g;

function resolveRelative(importerAbs: string, spec: string): string | null {
  const base = path.resolve(path.dirname(importerAbs), spec);
  const candidates = [
    base,
    `${base}.ts`, `${base}.mts`, `${base}.tsx`, `${base}.js`, `${base}.mjs`, `${base}.json`,
    path.join(base, "index.ts"), path.join(base, "index.mts"), path.join(base, "index.tsx"),
  ];
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch { /* try next */ }
  }
  return null;
}

function computeClosure(): string[] {
  const seen = new Set<string>();
  const queue = SEEDS.map((s) => path.join(sourceRepo, s));
  while (queue.length > 0) {
    const abs = queue.pop()!;
    const rel = path.relative(sourceRepo, abs).split(path.sep).join("/");
    if (seen.has(rel)) continue;
    seen.add(rel);
    assertAllowed(rel, "closure seed");
    if (!/\.(ts|mts|tsx|js|mjs)$/.test(rel)) continue;
    const text = fs.readFileSync(abs, "utf8");
    for (const match of text.matchAll(IMPORT_RE)) {
      const spec = match[1]!;
      if (spec.startsWith(".")) {
        const resolved = resolveRelative(abs, spec);
        if (!resolved) throw new Error(`Unresolved import "${spec}" in ${rel}`);
        const resolvedRel = path.relative(sourceRepo, resolved).split(path.sep).join("/");
        assertAllowed(resolvedRel, rel);
        if (!seen.has(resolvedRel)) queue.push(resolved);
      } else if (!isAllowedExternal(spec)) {
        throw new Error(`External import "${spec}" in ${rel} is not on the vendor allowlist (react, open-bot-avatar, node builtins).`);
      }
    }
  }
  for (const extra of EXTRA_FILES) {
    assertAllowed(extra, "explicit vendor file");
    seen.add(extra);
  }
  for (const dir of EXTRA_DIRS) {
    const walk = (current: string) => {
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile()) seen.add(path.relative(sourceRepo, full).split(path.sep).join("/"));
      }
    };
    walk(path.join(sourceRepo, dir));
  }
  return [...seen].sort();
}

function gitHead(repo: string): string {
  return execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
}

const sha = expectedSha ?? gitHead(sourceRepo);
if (expectedSha) {
  const actual = gitHead(sourceRepo);
  if (actual !== expectedSha) {
    console.error(`Source repo HEAD is ${actual}, expected ${expectedSha}. Refusing to sync.`);
    process.exit(1);
  }
}

const files = computeClosure();
fs.rmSync(vendorRoot, { recursive: true, force: true });
const manifestFiles: Array<{ path: string; sha256: string; bytes: number }> = [];
for (const rel of files) {
  const src = path.join(sourceRepo, rel);
  const dest = path.join(vendorRoot, rel);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const buffer = fs.readFileSync(src);
  fs.writeFileSync(dest, buffer);
  manifestFiles.push({ path: rel, sha256: sha256Hex(buffer), bytes: buffer.length });
}
const manifest = {
  sourceRepo: path.basename(sourceRepo),
  sha,
  generatedBy: "scripts/sync-threebot.mts",
  files: manifestFiles,
};
fs.writeFileSync(path.join(vendorRoot, "MANIFEST.json"), JSON.stringify(manifest, null, 2) + "\n");
console.log(`Vendored ${manifestFiles.length} files from ${sourceRepo} @ ${sha} into vendor/threebot/`);
