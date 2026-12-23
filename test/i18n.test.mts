import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
// @ts-ignore - plain TS module with erasable syntax only, imported by the Node test runner
import {
  CATALOGS,
  DEFAULT_LOCALE,
  LOCALE_LABELS,
  SUPPORTED_LOCALES,
  matchLocale,
  resolveLocale,
  t,
  translate,
} from "../shared/i18n/index.mts";
// @ts-ignore - generated plain JS service-worker mirror
import * as swI18n from "../extension/src/sw/i18n.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const I18N_DIR = path.join(ROOT, "shared", "i18n");
const PLACEHOLDER_RE = /\{([A-Za-z0-9_]+)\}/g;

function placeholders(value: string): string[] {
  return [...value.matchAll(PLACEHOLDER_RE)].map((m) => m[1]!).sort();
}

test("i18n base: 8 official locales with valid JSON, identical keys and identical placeholders", () => {
  assert.deepEqual([...SUPPORTED_LOCALES], ["en", "es", "de", "fr", "ja", "ko", "pt-BR", "zh-CN"]);
  assert.equal(DEFAULT_LOCALE, "en");
  assert.deepEqual(Object.keys(LOCALE_LABELS), [...SUPPORTED_LOCALES]);
  assert.equal(LOCALE_LABELS["pt-BR"], "Português (Brasil)");
  assert.equal(LOCALE_LABELS["zh-CN"], "简体中文");

  const en = JSON.parse(fs.readFileSync(path.join(I18N_DIR, "en.json"), "utf8"));
  const enKeys = Object.keys(en).sort();
  assert.ok(enKeys.length > 200, "master catalog must cover all UI strings");
  for (const key of enKeys) assert.equal(typeof en[key], "string");
  assert.equal(enKeys.some((k) => !en[k]?.trim()), false, "no empty English values");

  for (const locale of SUPPORTED_LOCALES) {
    const file = path.join(I18N_DIR, `${locale}.json`);
    assert.equal(fs.existsSync(file), true, `missing ${locale}.json`);
    const catalog = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(typeof catalog, "object");
    assert.notEqual(catalog, null);
    assert.deepEqual(Object.keys(catalog).sort(), enKeys, `${locale}.json must have exactly en.json keys`);
    for (const key of enKeys) {
      assert.equal(typeof catalog[key], "string", `${locale}:${key} must be a string`);
      assert.deepEqual(
        placeholders(catalog[key]),
        placeholders(en[key]),
        `${locale}:${key} placeholders must match en.json`,
      );
    }
    assert.deepEqual(CATALOGS[locale], catalog, `CATALOGS.${locale} matches the JSON file`);
  }
});

test("i18n matchLocale maps official locale families and falls back to en", () => {
  assert.equal(matchLocale("es"), "es");
  assert.equal(matchLocale("es-CO"), "es");
  assert.equal(matchLocale("ES_mx"), "es");
  assert.equal(matchLocale("de-AT"), "de");
  assert.equal(matchLocale("fr-CA"), "fr");
  assert.equal(matchLocale("ja"), "ja");
  assert.equal(matchLocale("ko-KR"), "ko");
  assert.equal(matchLocale("pt-BR"), "pt-BR");
  assert.equal(matchLocale("pt-PT"), "pt-BR");
  assert.equal(matchLocale("pt"), "pt-BR");
  assert.equal(matchLocale("zh-CN"), "zh-CN");
  assert.equal(matchLocale("zh-TW"), "zh-CN");
  assert.equal(matchLocale("zh-Hans-CN"), "zh-CN");
  assert.equal(matchLocale("en-US"), "en");
  assert.equal(matchLocale("en"), "en");
  for (const raw of [null, undefined, 42, {}, "", "  ", "xx-YY", "tlh"]) {
    assert.equal(matchLocale(raw), "en", JSON.stringify(raw));
  }
});

test("i18n resolveLocale priority: manual preference > embed locale > browser locale > en", () => {
  assert.equal(resolveLocale({ preference: "es", embedLocale: "ja-JP", browserLocale: "de-DE" }), "es");
  assert.equal(resolveLocale({ preference: "pt-BR", embedLocale: "en-US", browserLocale: "es-ES" }), "pt-BR");
  assert.equal(resolveLocale({ preference: "auto", embedLocale: "ja-JP", browserLocale: "de-DE" }), "ja");
  assert.equal(resolveLocale({ preference: "auto", embedLocale: "zh-TW", browserLocale: "fr-FR" }), "zh-CN");
  assert.equal(resolveLocale({ preference: "auto", embedLocale: null, browserLocale: "de-DE" }), "de");
  assert.equal(resolveLocale({ preference: undefined, embedLocale: "", browserLocale: "ko-KR" }), "ko");
  assert.equal(resolveLocale({ preference: "auto", embedLocale: undefined, browserLocale: "fr-CA" }), "fr");
  assert.equal(resolveLocale({ preference: "auto", embedLocale: null, browserLocale: "pt-PT" }), "pt-BR");
  assert.equal(resolveLocale({}), "en");
  assert.equal(resolveLocale({ preference: "auto", embedLocale: "auto", browserLocale: "" }), "en");
});

test("i18n t() interpolates safe {placeholders} and falls back to en for missing keys/locales", () => {
  assert.equal(t("es", "common.copied"), "Copiado ✓");
  assert.equal(t("en", "common.copied"), "Copied ✓");
  assert.equal(t("es", "mcp.guideTitle", { bot: "Max" }), "Configurar navegador para Max");
  assert.equal(t("en", "mcp.guideTitle", { bot: "Max" }), "Set up browser for Max");
  assert.equal(t("es", "onboarding.expiresIn", { min: 7 }), "Caduca en 7 min.");
  assert.equal(t("es", "onboarding.expiresIn"), "Caduca en {min} min.", "missing params stay literal");
  assert.equal(t("es", "common.copy", { unused: "x" }), "Copiar");
  assert.equal(t("es", "diag.step2", { state: "$& $1" }), "2 · Conexión con el servidor — $& $1", "no $ replacement injection");

  // Stubs copy en, but explicit missing-key fallback must still resolve to en.
  const partial = { en: CATALOGS.en, de: { "common.copy": "Kopieren" } };
  assert.equal(translate(partial, "de", "common.copy"), "Kopieren");
  assert.equal(translate(partial, "de", "common.copied"), "Copied ✓");
  assert.equal(translate(partial, "de", "missing.key"), "missing.key");
  assert.equal(translate(partial, "unknown", "common.copy"), "Copy");
});

test("i18n generated SW module mirrors shared catalogs, matchLocale, resolveLocale and t", () => {
  assert.deepEqual(swI18n.CATALOGS, CATALOGS);
  const samples: unknown[] = ["es-CO", "de-AT", "fr", "ja-JP", "ko", "pt-PT", "zh-TW", "en-US", "auto", "", null, 3];
  for (const sample of samples) {
    assert.equal(swI18n.matchLocale(sample), matchLocale(sample), `matchLocale(${String(sample)})`);
  }
  assert.equal(
    swI18n.resolveLocale({ preference: "auto", embedLocale: "ja-JP", browserLocale: "es-CO" }),
    resolveLocale({ preference: "auto", embedLocale: "ja-JP", browserLocale: "es-CO" }),
  );
  assert.equal(swI18n.t("es", "overlay.sharedWith", { bot: "Max" }), "Compartida con Max");
  for (const locale of SUPPORTED_LOCALES) {
    assert.equal(
      swI18n.t(locale, "mcp.guideTitle", { bot: "Max" }),
      t(locale, "mcp.guideTitle", { bot: "Max" }),
      `SW t() parity for ${locale}`,
    );
    if (locale !== "en") {
      assert.notEqual(
        swI18n.t(locale, "mcp.guideTitle", { bot: "Max" }),
        t("en", "mcp.guideTitle", { bot: "Max" }),
        `${locale} must be translated (not English stub)`,
      );
    }
  }
});
