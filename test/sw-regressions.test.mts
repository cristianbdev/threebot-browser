import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const harness = path.join(repoRoot, "test", "fixtures", "sw-harness.mjs");

function runCase(which: string): string {
  return execFileSync(process.execPath, [harness, repoRoot, which], { encoding: "utf8", timeout: 30_000 });
}

for (const which of [
  "coldstop",
  "coldorigin",
  "sensitive_type",
  "sensitive_press",
  "sensitive_navigate",
  "lockedorigin_snapshot",
  "lockedorigin_act",
]) {
  test(`SW harness ${which}: NOT_REPRODUCED on fixed sw.js`, () => {
    const out = runCase(which);
    assert.match(out, /^NOT_REPRODUCED:/m, `${which}: ${out}`);
    assert.doesNotMatch(out, /^REPRODUCED:/m, `${which}: ${out}`);
  });
}
