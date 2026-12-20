import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const vendorRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../vendor/threebot");

test("vendor manifest integrity: every vendored file matches its sha256", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(vendorRoot, "MANIFEST.json"), "utf8"));
  assert.equal(typeof manifest.sha, "string");
  assert.match(manifest.sha, /^[0-9a-f]{40}$/);
  assert.ok(manifest.files.length >= 40, `expected the full closure, got ${manifest.files.length}`);
  for (const file of manifest.files) {
    const buffer = fs.readFileSync(path.join(vendorRoot, file.path));
    const digest = createHash("sha256").update(buffer).digest("hex");
    assert.equal(digest, file.sha256, file.path);
    assert.equal(buffer.length, file.bytes, file.path);
  }
});

test("vendor closure never escapes into store/components/gateway", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(vendorRoot, "MANIFEST.json"), "utf8"));
  for (const file of manifest.files) {
    assert.equal(file.path.startsWith("web/src/store/"), false, file.path);
    assert.equal(file.path.startsWith("web/src/components/"), false, file.path);
    assert.equal(file.path.startsWith("server/gateway"), false, file.path);
  }
  const paths = manifest.files.map((f: any) => f.path);
  assert.ok(paths.includes("server/t3rpc.mts"));
  assert.ok(paths.includes("web/src/lib/transcript.ts"));
  assert.ok(paths.includes("web/src/lib/botThreads.ts"));
  assert.ok(paths.includes("web/src/lib/modelPicker.ts"));
  assert.ok(paths.includes("shared/i18n/types.mts"));
  assert.ok(paths.includes("web/src/styles/tokens.css"));
  assert.ok(paths.includes("web/src/styles/chat.css"));
  assert.ok(paths.includes("web/src/threebot.css"));
});
