import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import {
  redactHeaders,
  redactSecretText,
  redactUrlForDevtools,
  truncateUtf8Text,
} from "../bridge/adapters/devtools-redact.mts";
import {
  MAX_UPLOAD_FILE_BYTES,
  UploadStageError,
  defaultUploadRootsForBot,
  stageUploadFiles,
} from "../bridge/adapters/file-staging.mts";

test("devtools-redact: redacts Bearer, JWT, API keys, Luhn card numbers and extra page secrets", () => {
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
  const input = `auth=Bearer supersecrettoken12345 jwt=${jwt} key=ghp_1234567890abcdefghij1234 card=4111111111111111 pw=hunter2-SECRET benign=12345`;
  const out = redactSecretText(input, ["hunter2-SECRET"]);
  assert.equal(out.includes("supersecrettoken12345"), false);
  assert.equal(out.includes("eyJhbGciOiJIUzI1NiJ9"), false);
  assert.equal(out.includes("ghp_1234567890"), false);
  assert.equal(out.includes("4111111111111111"), false);
  assert.equal(out.includes("hunter2-SECRET"), false);
  assert.equal(out.includes("benign=12345"), true);
});

test("devtools-redact: redactHeaders and redactUrlForDevtools scrub sensitive headers & query params", () => {
  const hdrs = redactHeaders({
    Cookie: "sid=secret",
    Authorization: "Bearer abcdefghijklmnop",
    "X-Threebot-Device": "dev-secret",
    "Content-Type": "application/json",
  });
  assert.equal(hdrs.cookie, "[redactado]");
  assert.equal(hdrs.authorization, "[redactado]");
  assert.equal(hdrs["x-threebot-device"], "[redactado]");
  assert.equal(hdrs["content-type"], "application/json");

  const url = redactUrlForDevtools("https://app.example/api?page=2&token=mysecret&api_key=xyz");
  assert.equal(url.includes("mysecret"), false);
  assert.equal(url.includes("xyz"), false);
  assert.match(url, /page=2/);
  assert.equal(truncateUtf8Text("abcdef", 4).truncated, true);
});

test("file-staging: allows valid files inside root, blocks escapes/symlinks/secrets/oversize", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "tb-stage-test-"));
  const allowed = path.join(base, "bot-home");
  const outside = path.join(base, "outside");
  fs.mkdirSync(path.join(allowed, ".bot"), { recursive: true });
  fs.mkdirSync(outside, { recursive: true });

  const okFile = path.join(allowed, "doc.txt");
  fs.writeFileSync(okFile, "hello threebot");
  const envFile = path.join(allowed, ".env");
  fs.writeFileSync(envFile, "SECRET=1");
  const botMeta = path.join(allowed, ".bot", "bot.json");
  fs.writeFileSync(botMeta, "{}");
  const outsideFile = path.join(outside, "nope.txt");
  fs.writeFileSync(outsideFile, "outside");
  const escapeLink = path.join(allowed, "link.txt");
  fs.symlinkSync(outsideFile, escapeLink);
  const hugeFile = path.join(allowed, "huge.bin");
  fs.writeFileSync(hugeFile, Buffer.alloc(MAX_UPLOAD_FILE_BYTES + 10, 0x41));

  try {
    const staged = stageUploadFiles([okFile], [allowed]);
    assert.equal(staged.length, 1);
    assert.equal(staged[0]!.name, "doc.txt");
    assert.equal(staged[0]!.mimeType, "text/plain");
    assert.equal(staged[0]!.bytes, 14);
    assert.equal(staged[0]!.sha256, createHash("sha256").update("hello threebot").digest("hex"));

    assert.throws(() => stageUploadFiles([outsideFile], [allowed]), (e: unknown) => e instanceof UploadStageError && e.code === "operation_not_allowed");
    assert.throws(() => stageUploadFiles([escapeLink], [allowed]), (e: unknown) => e instanceof UploadStageError && e.code === "operation_not_allowed");
    assert.throws(() => stageUploadFiles([envFile], [allowed]), (e: unknown) => e instanceof UploadStageError && e.code === "operation_not_allowed");
    assert.throws(() => stageUploadFiles([botMeta], [allowed]), (e: unknown) => e instanceof UploadStageError && e.code === "operation_not_allowed");
    assert.throws(() => stageUploadFiles([hugeFile], [allowed]), (e: unknown) => e instanceof UploadStageError && e.code === "payload_too_large");
    assert.throws(() => stageUploadFiles(["relative/doc.txt"], [allowed]), (e: unknown) => e instanceof UploadStageError && e.code === "invalid_arguments");
    // ARGUS-28: dot/traversal slugs return no roots; valid bot slugs scope to library/, not the entire bot home.
    assert.deepEqual(defaultUploadRootsForBot(".."), []);
    assert.deepEqual(defaultUploadRootsForBot("."), []);
    assert.deepEqual(defaultUploadRootsForBot("a..b"), []);
    const maxRoots = defaultUploadRootsForBot("max", "/tmp/tb-data");
    assert.ok(maxRoots.some((r) => r.endsWith(path.join("bots", "max", "library"))));
    assert.equal(maxRoots.some((r) => r.endsWith(path.join("bots", "max"))), false);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
