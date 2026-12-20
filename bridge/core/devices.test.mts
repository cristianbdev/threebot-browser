import test from "node:test";
import assert from "node:assert/strict";
import {
  DeviceManager,
  PAIRING_CODE_TTL_MS,
  PAIRING_CODE_TTL_MAX_MS,
  normalizeScopes,
  parsePairTtl,
} from "./devices.mts";

const ORIGIN = "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

function pairWith(dm: DeviceManager) {
  const { code } = dm.createPairingCode();
  const res = dm.redeemPairingCode({ code, origin: ORIGIN, deviceName: "Brave" });
  assert.equal(res.ok, true);
  if (!res.ok) throw new Error("pair failed");
  return res;
}

test("pairing defaults to the single browser scope", () => {
  const dm = new DeviceManager();
  const { device } = pairWith(dm);
  assert.deepEqual(device.scopes, ["browser"]);
  assert.equal(dm.hasScope(device.deviceId, "browser"), true);
});

test("the retired chat scope is rejected everywhere; legacy records read as browser-only", () => {
  assert.equal(normalizeScopes(["chat"]), null);
  assert.equal(normalizeScopes(["browser", "chat"]), null);
  const dm = new DeviceManager({
    initialDevices: [{
      deviceId: "dev_legacy", name: "Old", origin: ORIGIN, tokenHash: "x",
      scopes: ["browser", "chat"] as never, createdAt: 0, lastSeenAt: 0,
    }],
  });
  assert.equal(dm.hasScope("dev_legacy", "browser"), true);
  assert.throws(() => dm.createPairingCode(undefined, ["chat"]), /Invalid pairing scopes/);
});

test("parsePairTtl accepts bounded windows and rejects indefinite or out-of-range TTLs (D2)", () => {
  assert.equal(parsePairTtl("1h"), 3_600_000);
  assert.equal(parsePairTtl("24h"), PAIRING_CODE_TTL_MS);
  assert.equal(parsePairTtl("7d"), PAIRING_CODE_TTL_MAX_MS);
  assert.equal(parsePairTtl("30m"), 30 * 60_000);
  for (const bad of ["", "0h", "8d", "31d", "forever", "inf", "24", "-1h", "1w", "soon"]) {
    assert.equal(parsePairTtl(bad), null, bad);
  }
});

test("pairing codes expire at their TTL and stay single-use; paired devices do not expire", () => {
  let now = 1_000_000;
  const dm = new DeviceManager({ now: () => now });
  const { code, expiresAt } = dm.createPairingCode(parsePairTtl("1h")!);
  assert.equal(expiresAt - now, 3_600_000);
  now += 3_600_001;
  assert.deepEqual(dm.redeemPairingCode({ code, origin: ORIGIN, deviceName: "Brave" }), { ok: false, reason: "expired" });

  const fresh = dm.createPairingCode(parsePairTtl("24h")!);
  now += 60_000;
  const paired = dm.redeemPairingCode({ code: fresh.code, origin: ORIGIN, deviceName: "Brave" });
  assert.equal(paired.ok, true);
  if (!paired.ok) return;
  // Long past the redemption window, the paired device still verifies.
  now += PAIRING_CODE_TTL_MAX_MS * 4;
  assert.equal(dm.verifyHello({ deviceId: paired.device.deviceId, token: paired.token, origin: ORIGIN }).ok, true);
  // ...and the same code cannot be redeemed twice.
  assert.equal(dm.redeemPairingCode({ code: fresh.code, origin: ORIGIN, deviceName: "Brave" }).ok, false);
});

test("createPairingCode validates TTL bounds", () => {
  const dm = new DeviceManager();
  assert.throws(() => dm.createPairingCode(Number.NaN), /Invalid pairing TTL/);
  assert.throws(() => dm.createPairingCode(PAIRING_CODE_TTL_MAX_MS + 1), /Invalid pairing TTL/);
  assert.throws(() => dm.createPairingCode(0), /Invalid pairing TTL/);
});

test("normalizeScopes validates and dedupes", () => {
  assert.deepEqual(normalizeScopes(["browser", "browser"]), ["browser"]);
  assert.deepEqual(normalizeScopes([]), []);
  assert.equal(normalizeScopes(["admin"]), null);
  assert.equal(normalizeScopes("browser"), null);
});
