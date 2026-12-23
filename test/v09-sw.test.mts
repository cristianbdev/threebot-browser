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
  ["T-25", "confirm_locale"],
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
  assert.match(src, /t\("onboarding\.title"\)/);
  assert.match(src, /t\("onboarding\.codeLabel"\)/);
  assert.match(src, /placeholder="tbsetup1\.…"/);
  assert.match(src, /t\("onboarding\.whereCode"\)/);
  assert.match(src, /npm run pair/);
  assert.match(src, /t\("onboarding\.manualAdvanced"\)/);
  assert.match(src, /t\("onboarding\.manualBridgeUrl"\)/);
  // Default locale is en; Spanish onboarding texts live in the catalog.
  assert.equal(src.includes("Conecta tu navegador"), false);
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

test("v10 initial connection fix: SW exposes dnrReady/locale and panel gates iframe with dnrReady + single 3.5s rescue", () => {
  const swSrc = fs.readFileSync(path.join(ROOT, "extension/src/sw/sw.js"), "utf8");
  assert.match(swSrc, /let lastDnrReady = false;/);
  assert.match(swSrc, /lastDnrReady = Boolean\(result\?\.ready\)/);
  assert.match(swSrc, /dnrReady: Boolean\(lastDnrReady\)/);
  assert.match(swSrc, /locale: config\.locale === "auto"/);
  assert.match(swSrc, /case "syncLocale"/);
  const appSrc = fs.readFileSync(path.join(ROOT, "extension/src/panel/App.tsx"), "utf8");
  assert.match(appSrc, /const iframeAllowed = Boolean\(sw\.threebotPaired && \(sw\.dnrReady \|\| embedStatus\?\.dnrReady\)\);/);
  assert.match(appSrc, /rescueAttemptedRef/);
  assert.match(appSrc, /\}, 3500\);/);
  assert.match(appSrc, /type: "getEmbedStatus"/);
  assert.match(appSrc, /resolveLocale\(\{[\s\S]*?preference: sw\.locale,[\s\S]*?embedLocale: context\?\.locale,[\s\S]*?browserLocale:/);
  assert.match(appSrc, /SUPPORTED_LOCALES\.map/);
  assert.match(appSrc, /type: "updateSettings", locale: e\.target\.value/);
  assert.match(appSrc, /type: "syncLocale", locale: activeLocale/);
  const clientSrc = fs.readFileSync(path.join(ROOT, "extension/src/panel/swClient.ts"), "utf8");
  assert.match(clientSrc, /dnrReady: boolean;/);
  assert.match(clientSrc, /locale: string;/);
});
