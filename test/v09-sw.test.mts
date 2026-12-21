import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HARNESS = path.join(ROOT, "test", "fixtures", "sw-v09-harness.mjs");

function runCase(which: string): string {
  return execFileSync(process.execPath, [HARNESS, ROOT, which], { encoding: "utf8", timeout: 30_000 });
}

for (const [id, which] of [
  ["T-10", "approval_precred"],
  ["T-11", "approval_supersede"],
  ["T-12", "approval_ttl"],
  ["T-13", "approval_origin"],
  ["T-14", "approval_no_secret"],
  ["T-15", "upstream_absent"],
  ["T-19", "overlay_normal"],
  ["T-20", "overlay_burst"],
  ["T-21", "overlay_lost_done"],
  ["T-22", "overlay_human"],
  ["T-23", "overlay_legacy"],
  ["T-24", "overlay_order"],
] as const) {
  test(`${id} SW harness ${which}`, () => {
    let out = "";
    try {
      out = runCase(which);
    } catch (err: any) {
      throw new Error(`${id} ${which} failed:\n${err.stdout ?? ""}\n${err.stderr ?? ""}`);
    }
    assert.match(out, new RegExp(`^SWV09_OK ${which}`, "m"), `${which}: ${out}`);
  });
}

test("v0.9.0 SW load migrates blocked/enabled lists and grants to canonical slug shapes", () => {
  const out = runCase("slug_migration_sw");
  assert.match(out, /^SWV09_OK slug_migration_sw/m);
});

test("T-16 statically: onboarding has a single code screen and none of the removed wizard views", () => {
  const src = fs.readFileSync(path.join(ROOT, "extension/src/panel/App.tsx"), "utf8");
  assert.equal(/type WizardView = "code" \| "approve";/.test(src), true);
  for (const forbidden of ["wizardView === \"where\"", "wizardView === \"local\"", "wizardView === \"remote\"", "wizardView === \"approveReady\"", "wizardView === \"bridgeOnly\"", "¿Dónde usas Threebot?", "Continuar en Threebot", "Paso 1 de 2"]) {
    assert.equal(src.includes(forbidden), false, `removed wizard view/text still present: ${forbidden}`);
  }
  assert.match(src, /Conecta tu navegador/);
  assert.match(src, /Código de conexión/);
  assert.match(src, /placeholder="tbsetup1\.…"/);
  assert.match(src, /¿Dónde obtengo el código\?/);
  assert.match(src, /npm run pair/);
  assert.match(src, /Configuración manual \(avanzado\)/);
  assert.match(src, /URL del puente \(WSS\)/);
  // Bridge pair happens before beginThreebotPairing / approval tab creation.
  const activateStart = src.indexOf("const activatePreview = useCallback");
  const activateEnd = src.indexOf("const activateSetup", activateStart);
  const activateSrc = src.slice(activateStart, activateEnd);
  const pairIdx = activateSrc.indexOf('type: "pair"');
  const embedIdx = activateSrc.indexOf("probeEmbedCapability");
  const beginIdx = activateSrc.indexOf("beginThreebotApproval()");
  assert.ok(pairIdx >= 0 && embedIdx > pairIdx && beginIdx > embedIdx, "order must be pair -> probeEmbedCapability -> beginThreebotPairing");
  assert.equal(/threebotPaired/.test(activateSrc), false, "activatePreview must not depend on threebotPaired");
  // Approve view is derived from SW-owned approval attemptId/status, not threebotPaired.
  assert.match(src, /approvalPhase === "pending"/);
  assert.match(src, /sw\.threebotApproval\?\.status !== "approved"/);
  assert.equal(/if \(!sw\.threebotPaired\) return;[\s\S]{0,120}setApprovingCode/.test(src), false, "old threebotPaired-gated approval effect removed");
  assert.match(src, /cancelThreebotPairing/);
});
