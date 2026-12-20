import test from "node:test";
import assert from "node:assert/strict";
import { DeviceManager, normalizeScopes } from "./devices.mts";

const ORIGIN = "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

function pairWith(dm: DeviceManager, scopes?: string[]) {
  const { code } = dm.createPairingCode(10 * 60 * 1000, scopes);
  const res = dm.redeemPairingCode({ code, origin: ORIGIN, deviceName: "Brave" });
  assert.equal(res.ok, true);
  if (!res.ok) throw new Error("pair failed");
  return res;
}

test("pairing defaults to browser scope only; chat is never implicit", () => {
  const dm = new DeviceManager();
  const { device } = pairWith(dm);
  assert.deepEqual(device.scopes, ["browser"]);
  assert.equal(dm.hasScope(device.deviceId, "browser"), true);
  assert.equal(dm.hasScope(device.deviceId, "chat"), false);
});

test("pairing can request both scopes explicitly", () => {
  const dm = new DeviceManager();
  const { device } = pairWith(dm, ["browser", "chat"]);
  assert.deepEqual(device.scopes, ["browser", "chat"]);
});

test("scopes grant and revoke independently per device", () => {
  const dm = new DeviceManager();
  const { device } = pairWith(dm);
  assert.equal(dm.grantScope(device.deviceId, "chat"), true);
  assert.equal(dm.hasScope(device.deviceId, "chat"), true);
  assert.equal(dm.revokeScope(device.deviceId, "chat"), true);
  assert.equal(dm.hasScope(device.deviceId, "chat"), false);
  assert.equal(dm.hasScope(device.deviceId, "browser"), true);
  // Revoking browser does not disturb a separately granted chat scope.
  dm.grantScope(device.deviceId, "chat");
  dm.revokeScope(device.deviceId, "browser");
  assert.equal(dm.hasScope(device.deviceId, "browser"), false);
  assert.equal(dm.hasScope(device.deviceId, "chat"), true);
  assert.equal(dm.grantScope("dev_missing", "chat"), false);
  assert.equal(dm.revokeScope("dev_missing", "chat"), false);
});

test("legacy device records without scopes read as browser-only", () => {
  const dm = new DeviceManager({
    initialDevices: [{
      deviceId: "dev_legacy", name: "Old", origin: ORIGIN, tokenHash: "x",
      createdAt: 0, lastSeenAt: 0,
    }],
  });
  assert.equal(dm.hasScope("dev_legacy", "browser"), true);
  assert.equal(dm.hasScope("dev_legacy", "chat"), false);
});

test("normalizeScopes validates, dedupes and rejects unknown scopes", () => {
  assert.deepEqual(normalizeScopes(["chat", "browser", "chat"]), ["browser", "chat"]);
  assert.deepEqual(normalizeScopes([]), []);
  assert.equal(normalizeScopes(["admin"]), null);
  assert.equal(normalizeScopes("browser"), null);
});
