import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
// @ts-ignore - plain TS module with erasable syntax only, imported by the Node test runner
import {
  EMBED_MAX_MESSAGE_BYTES,
  isWithinEmbedSizeLimit,
  parseThreebotMessage,
  postToThreebot,
} from "../extension/src/panel/embedBridge.ts";

const ORIGIN = "http://localhost:4310";

test("parseThreebotMessage accepts the closed threebot -> ext list with valid fields", () => {
  assert.deepEqual(parseThreebotMessage({ v: 1, type: "threebot:ready", protocol: 1 }), { v: 1, type: "threebot:ready", protocol: 1 });
  assert.deepEqual(
    parseThreebotMessage({ v: 1, type: "threebot:context", bot: { slug: "max", name: "Max", color: null }, threadId: "t1", mcp: "registered" }),
    { v: 1, type: "threebot:context", bot: { slug: "max", name: "Max", color: null }, threadId: "t1", mcp: "registered" },
  );
  assert.deepEqual(
    parseThreebotMessage({
      v: 1, type: "threebot:context",
      bot: { slug: "max", name: "Max", color: null }, threadId: "t1", mcp: "registered",
      theme: { dark: true, bg: "#000000", fg: "#f5f5f7", danger: "javascript:alert(1)" },
    }),
    {
      v: 1, type: "threebot:context",
      bot: { slug: "max", name: "Max", color: null }, threadId: "t1", mcp: "registered",
      theme: { dark: true, bg: "#000000", fg: "#f5f5f7" },
    },
  );
  const share = parseThreebotMessage({
    v: 1, type: "threebot:share-request", id: "r1", bot: "max", threadId: null,
    tabId: 7, expectedOrigin: "https://example.com", clientMessageId: "cm-1",
  });
  assert.equal(share?.type, "threebot:share-request");
  assert.deepEqual(parseThreebotMessage({ v: 1, type: "threebot:share-cancel", taskId: "tsk_1" }), { v: 1, type: "threebot:share-cancel", taskId: "tsk_1" });
  // Optional Embed v3 locale: accepted only as a short string (<= 16 chars), otherwise omitted.
  assert.deepEqual(
    parseThreebotMessage({
      v: 1, type: "threebot:context", bot: { slug: "max", name: "Max", color: null }, threadId: null, mcp: "missing", locale: "es-CO",
    }),
    {
      v: 1, type: "threebot:context", bot: { slug: "max", name: "Max", color: null }, threadId: null, mcp: "missing", locale: "es-CO",
    },
  );
  for (const badLocale of ["x".repeat(17), 123, null, "", "   ", { code: "es" }]) {
    const parsed = parseThreebotMessage({
      v: 1, type: "threebot:context", bot: { slug: "max", name: "Max", color: null }, threadId: null, mcp: "missing", locale: badLocale,
    });
    assert.equal(parsed?.type, "threebot:context");
    assert.equal(parsed && "locale" in parsed, false, `invalid locale ${JSON.stringify(badLocale)} must be dropped`);
  }
});

test("parseThreebotMessage rejects off-contract messages", () => {
  assert.equal(parseThreebotMessage({ v: 2, type: "threebot:ready" }), null, "wrong version");
  assert.equal(parseThreebotMessage({ v: 1, type: "ext:activeTab" }), null, "ext -> threebot types are not inbound here");
  assert.equal(parseThreebotMessage({ v: 1, type: "threebot:evil" }), null, "unknown type");
  assert.equal(parseThreebotMessage(null), null);
  assert.equal(parseThreebotMessage({ v: 1, type: "threebot:context", bot: { slug: 1 }, threadId: null, mcp: "registered" }), null);
  assert.equal(parseThreebotMessage({ v: 1, type: "threebot:context", bot: null, threadId: null, mcp: "whatever" }), null);
  assert.equal(parseThreebotMessage({ v: 1, type: "threebot:share-request", id: "r", bot: "max", threadId: null, tabId: -2, expectedOrigin: "https://x.example", clientMessageId: "c" }), null);
  assert.equal(parseThreebotMessage({ v: 1, type: "threebot:share-request", id: "r", bot: "max", threadId: null, tabId: 3, expectedOrigin: "https://x.example" }), null, "clientMessageId is required");
  const oversized = { v: 1, type: "threebot:context", bot: { slug: "x".repeat(EMBED_MAX_MESSAGE_BYTES), name: "X", color: null }, threadId: null, mcp: "missing" };
  assert.equal(parseThreebotMessage(oversized), null, ">16 KiB is discarded");
});

test("postToThreebot sends with the exact origin and refuses oversized payloads", () => {
  const sent: Array<{ msg: unknown; target: string }> = [];
  const target = { postMessage: (msg: unknown, t: string) => void sent.push({ msg, target: t }) };
  assert.equal(postToThreebot(target, ORIGIN, { v: 1, type: "ext:hello", protocol: 1 }), true);
  assert.equal(sent[0]!.target, ORIGIN);
  assert.equal(postToThreebot(target, ORIGIN, { v: 1, type: "ext:hello", pad: "x".repeat(EMBED_MAX_MESSAGE_BYTES) }), false);
  assert.equal(sent.length, 1, "oversized message was not sent");
  assert.equal(postToThreebot(null, ORIGIN, { v: 1, type: "ext:hello" }), false);
  assert.equal(isWithinEmbedSizeLimit({ v: 1, type: "ext:hello" }), true);
});

test("no wildcard postMessage target in the embed modules (panel bridge, App, SW share path)", () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const files = [
    "extension/src/panel/embedBridge.ts",
    "extension/src/panel/App.tsx",
    "extension/src/sw/sw.js",
  ];
  const wildcard = /postMessage\s*\([^)]*,\s*["']\s*\*\s*["']/;
  for (const file of files) {
    const source = fs.readFileSync(path.join(root, file), "utf8");
    assert.equal(wildcard.test(source), false, `${file} must never post with a wildcard target`);
  }
});
