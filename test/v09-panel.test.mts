import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
// @ts-ignore - plain TS module imported by the Node test runner
import {
  MCP_REVEAL_MAX_MS,
  MCP_SECRET_TTL_MS,
  deriveSetupComplete,
  expireMcpSecretIfDue,
  isBotAllowed,
  markMcpCardRegistered,
  maskMcpCardOnHidden,
  mcpDiagnosis,
  normalizeManualSlug,
} from "../extension/src/panel/panel-logic.mts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("T-15 setupComplete derives from paired && (threebotPaired || embedMode absent)", () => {
  assert.equal(deriveSetupComplete(true, false, "absent"), true);
  assert.equal(deriveSetupComplete(true, false, "present"), false);
  assert.equal(deriveSetupComplete(true, false, "unknown"), false);
  assert.equal(deriveSetupComplete(true, true, "unknown"), true);
  assert.equal(deriveSetupComplete(true, true, "absent"), true);
  assert.equal(deriveSetupComplete(false, false, "absent"), false);
  assert.equal(deriveSetupComplete(false, true, "present"), false);
  // blocked wins over enabled regardless of allowAll.
  assert.equal(isBotAllowed(true, ["tester"], [], "tester"), false);
  assert.equal(isBotAllowed(false, ["tester"], ["tester"], "tester"), false);
  assert.equal(isBotAllowed(false, [], ["tester"], "tester"), true);
  assert.equal(isBotAllowed(true, [], [], "tester"), true);
});

test("T-18 diagnosis: default en, bot null neutral, registered ready, missing actionable; es locale preserves natural texts", () => {
  const noBot = mcpDiagnosis({ bot: null, mcp: "missing" }, {});
  assert.equal(noBot.tone, "neutral");
  assert.equal(noBot.headline, "Browser connected · Choose an assistant");
  assert.equal(noBot.detail, "Open an assistant to check.");
  assert.equal(/can use it/i.test(JSON.stringify(noBot)), false);
  assert.equal(noBot.ok, false);

  const registeredNoSeen = mcpDiagnosis({ bot: { slug: "max", name: "Max" }, mcp: "registered" }, {});
  assert.equal(registeredNoSeen.ok, true);
  assert.equal(registeredNoSeen.tone, "ready");
  assert.equal(registeredNoSeen.headline, "Max can use the browser");
  assert.match(registeredNoSeen.detail, /If you don't see the tools, start a new chat/);
  assert.equal(/fresh session/i.test(JSON.stringify(registeredNoSeen)), false);

  const registeredSeen = mcpDiagnosis({ bot: { slug: "max", name: "Max" }, mcp: "registered" }, { max: Date.now() });
  assert.equal(registeredSeen.ok, true);
  assert.equal(registeredSeen.tone, "ready");
  assert.match(registeredSeen.detail, /last used/);

  const missing = mcpDiagnosis({ bot: { slug: "max", name: "Max" }, mcp: "missing" }, {});
  assert.equal(missing.ok, false);
  assert.equal(missing.tone, "warning");
  assert.equal(missing.headline, "Max doesn't have the browser enabled yet");
  assert.equal(missing.detail, "mybrowser isn't configured for Max yet.");

  const disabled = mcpDiagnosis({ bot: { slug: "max", name: "Max" }, mcp: "disabled" }, {});
  assert.equal(disabled.tone, "warning");
  assert.match(disabled.detail, /Settings → Apps/);

  const unknown = mcpDiagnosis({ bot: { slug: "max", name: "Max" }, mcp: "unknown" }, {});
  assert.equal(unknown.tone, "neutral");
  assert.equal(unknown.ok, false);

  const loading = mcpDiagnosis(null, {});
  assert.equal(loading.tone, "neutral");
  assert.equal(loading.ok, false);

  // Explicit Spanish locale keeps the natural texts from Iris.
  const esNoBot = mcpDiagnosis({ bot: null, mcp: "missing" }, {}, "es");
  assert.equal(esNoBot.headline, "Navegador conectado · Elige un asistente");
  assert.equal(esNoBot.detail, "Abre un asistente para comprobarlo.");
  const esRegistered = mcpDiagnosis({ bot: { slug: "max", name: "Max" }, mcp: "registered" }, { max: Date.now() }, "es");
  assert.equal(esRegistered.headline, "Max puede usar el navegador");
  assert.match(esRegistered.detail, /último uso/);
  const esMissing = mcpDiagnosis({ bot: { slug: "max", name: "Max" }, mcp: "missing" }, {}, "es");
  assert.equal(esMissing.headline, "Max aún no tiene el navegador activado");
  assert.equal(esMissing.detail, "mybrowser aún no está configurado para Max.");
  assert.match(mcpDiagnosis({ bot: { slug: "max", name: "Max" }, mcp: "disabled" }, {}, "es").detail, /Ajustes → Apps/);
});

test("T-17 MCP card: hidden only masks, 10min TTL clears only headerValue, registered for same bot clears secret and succeeds", () => {
  assert.equal(MCP_SECRET_TTL_MS, 600_000);
  assert.equal(MCP_REVEAL_MAX_MS, 30_000);
  const base = {
    slug: "tester",
    mode: "embed" as const,
    revealed: true,
    fetchedAt: 1_000,
    secretState: "live" as const,
    success: false,
    checkState: "idle",
    checkMessage: "",
    data: { serverName: "mybrowser", mcpUrl: "http://127.0.0.1:3792/mcp", headerName: "Authorization", headerValue: "Bearer tbb1.tester.secret" },
  };
  const masked = maskMcpCardOnHidden(base as any);
  assert.equal(masked.revealed, false);
  assert.equal(masked.data?.headerValue, "Bearer tbb1.tester.secret", "hidden never clears headerValue");
  assert.equal(masked.slug, "tester");

  const notDue = expireMcpSecretIfDue({ ...base, revealed: true }, 1_000 + MCP_SECRET_TTL_MS - 1);
  assert.equal(notDue.data?.headerValue, "Bearer tbb1.tester.secret");
  assert.equal(notDue.secretState, "live");

  const expired = expireMcpSecretIfDue({ ...base, revealed: true }, 1_000 + MCP_SECRET_TTL_MS);
  assert.equal(expired.data?.headerValue, null, "only headerValue is cleared");
  assert.equal(expired.data?.serverName, "mybrowser");
  assert.equal(expired.data?.mcpUrl, "http://127.0.0.1:3792/mcp");
  assert.equal(expired.data?.headerName, "Authorization");
  assert.equal(expired.secretState, "expired");
  assert.equal(expired.revealed, false);
  assert.equal(expired.slug, "tester");
  assert.equal(expired.id === undefined, true);

  const otherBot = markMcpCardRegistered({ ...base, data: { ...base.data } }, "otro", "registered");
  assert.equal(otherBot.success, false);
  assert.equal(otherBot.data?.headerValue, "Bearer tbb1.tester.secret");
  const stillMissing = markMcpCardRegistered({ ...base, data: { ...base.data } }, "tester", "missing");
  assert.equal(stillMissing.success, false);
  const success = markMcpCardRegistered({ ...base, data: { ...base.data } }, "tester", "registered");
  assert.equal(success.success, true);
  assert.equal(success.checkState, "registered");
  assert.equal(success.data?.headerValue, null);
  assert.equal(success.revealed, false);
  assert.equal(success.slug, "tester", "card is not retargeted or closed");
});

test("T-17/T-18 App wiring: only closeMcpCard nulls the card; compact rows, renewal, focus and neutral diagnostics wired", () => {
  const src = fs.readFileSync(path.join(ROOT, "extension/src/panel/App.tsx"), "utf8");
  const nullCalls = src.match(/setMcpCard\(null\)/g) || [];
  assert.equal(nullCalls.length, 1, "setMcpCard(null) only in closeMcpCard");
  const closeStart = src.indexOf("const closeMcpCard = useCallback");
  assert.ok(closeStart >= 0 && src.indexOf("setMcpCard(null)", closeStart) > closeStart);
  const visibilityStart = src.lastIndexOf('document.addEventListener("visibilitychange", onVisibility)');
  const visibilitySlice = src.slice(Math.max(0, visibilityStart - 700), visibilityStart);
  assert.match(visibilitySlice, /maskMcpCardOnHidden/);
  assert.equal(/setMcpCard\(null\)/.test(visibilitySlice), false);
  assert.match(src, /expireMcpSecretIfDue/);
  assert.match(src, /markMcpCardRegistered/);
  assert.match(src, /MCP_REVEAL_MAX_MS/);
  assert.match(src, /mcp\.renewSecret/);
  assert.match(src, /mcp\.closeAria/);
  assert.match(src, /"Bearer ••••••••"/);
  assert.match(src, /role="rowheader">\{t\("mcp\.rowLabel"\)\}</);
  assert.match(src, /role="rowheader">\{t\("mcp\.rowType"\)\}</);
  assert.match(src, /role="rowheader">\{t\("mcp\.rowUrl"\)\}</);
  assert.match(src, /role="rowheader">\{t\("mcp\.rowHeader"\)\}</);
  assert.match(src, /role="rowheader">\{t\("mcp\.rowValue"\)\}</);
  assert.match(src, /fetchMcpConfigFor\(mcpCard\.mode, mcpCard\.slug, mcpCard\.name, gesture\)/);
  assert.match(src, /normalizeManualSlug/);
  assert.match(src, /mcp\.willUse/);
  assert.match(src, /diag\.viewUpdateMcp/);
  assert.match(src, /diag\.openAssistantShort/);
  assert.match(src, /strip\.connectedChooseAssistant/);
  assert.equal(normalizeManualSlug(" Tester ").slug, "tester");
  assert.equal(normalizeManualSlug(" Tester ").changed, true);
  assert.equal(normalizeManualSlug("tester").changed, false);
  assert.equal(normalizeManualSlug("İ").slug, null);
});

test("v0.9.0 compact guide CSS keeps rows single-line and modal has neutral border", () => {
  const css = fs.readFileSync(path.join(ROOT, "extension/src/panel/panel.css"), "utf8");
  assert.match(css, /\.tb-mcp-row\s*\{[^}]*grid-template-columns:\s*68px minmax\(0,\s*1fr\) auto/);
  assert.match(css, /\.tb-mcp-value\s*\{[^}]*white-space:\s*nowrap/);
  assert.match(css, /\.tb-confirm-backdrop\s*\{/);
  assert.match(css, /\.tb-confirm\s*\{[^}]*border:\s*1px solid var\(--tb-border-strong\)/);
  assert.equal(/\.tb-confirm\s*\{[^}]*--tb-danger/.test(css), false, "modal must not use alarming red border");
  assert.match(css, /\.tb-tone-warning \.tb-icon \{ color: var\(--tb-human\); \}/);
});
