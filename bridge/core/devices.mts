import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { DEVICE_SCOPES, type DeviceScope } from "../../shared/browser-protocol.mts";

export function normalizeScopes(raw: unknown): DeviceScope[] | null {
  if (!Array.isArray(raw)) return null;
  const out = new Set<DeviceScope>();
  for (const value of raw) {
    if (value !== "browser") return null;
    out.add(value);
  }
  return DEVICE_SCOPES.filter((s) => out.has(s));
}

/** Scopes for a stored record; legacy records written before scopes read as browser-only
 * (and any retired `chat` scope on old records is filtered away). */
export function deviceScopesOf(device: Pick<DeviceRecord, "scopes">): DeviceScope[] {
  const scopes = device.scopes ?? ["browser"];
  return DEVICE_SCOPES.filter((s) => scopes.includes(s));
}

const BASE32_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // unambiguous Crockford-like 32 chars
/** D2: the pairing code is a one-time redemption window (default 24 h, max 7 d). Once a
 * device redeems it, the device stays paired indefinitely until revoked — the TTL never
 * expires a paired device. */
export const PAIRING_CODE_TTL_MS = 24 * 60 * 60 * 1000;
export const PAIRING_CODE_TTL_MIN_MS = 60 * 1000;
export const PAIRING_CODE_TTL_MAX_MS = 7 * 24 * 60 * 60 * 1000;
export const PAIRING_MAX_ATTEMPTS = 5;

/** Parse a `--ttl` value (`1h`, `24h`, `7d`, also `30m`): bounded to [1 min, 7 d], never indefinite. */
export function parsePairTtl(raw: string): number | null {
  const match = /^(\d+)(m|h|d)$/.exec(raw.trim().toLowerCase());
  if (!match) return null;
  const n = Number(match[1]);
  const unit = match[2] === "m" ? 60_000 : match[2] === "h" ? 3_600_000 : 86_400_000;
  const ms = n * unit;
  if (!Number.isSafeInteger(ms) || ms < PAIRING_CODE_TTL_MIN_MS || ms > PAIRING_CODE_TTL_MAX_MS) return null;
  return ms;
}

export interface DeviceRecord {
  deviceId: string;
  name: string;
  origin: string;
  tokenHash: string;
  /** Granted scopes; absent on legacy records (read as ["browser"]). */
  scopes?: DeviceScope[];
  createdAt: number;
  lastSeenAt: number;
  revokedAt?: number;
}

export interface PendingPairing {
  codeHash: string;
  scopes: DeviceScope[];
  createdAt: number;
  expiresAt: number;
  attempts: number;
  used: boolean;
}

export function sha256Hex(raw: string): string {
  return createHash("sha256").update(raw, "utf8").digest("hex");
}

export function safeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

export function generatePairingCode(length = 10): string {
  const bytes = randomBytes(length);
  let out = "";
  for (let i = 0; i < length; i++) {
    out += BASE32_ALPHABET[bytes[i]! % BASE32_ALPHABET.length];
  }
  return out;
}

export function normalizePairingCode(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

export function generateOpaqueToken(): string {
  return randomBytes(32).toString("base64url");
}

export class DeviceManager {
  private devices = new Map<string, DeviceRecord>();
  private pairings: PendingPairing[] = [];
  private now: () => number;
  private onChange?: () => void;

  constructor(opts: { initialDevices?: DeviceRecord[]; now?: () => number; onChange?: () => void } = {}) {
    this.now = opts.now ?? (() => Date.now());
    this.onChange = opts.onChange;
    for (const d of opts.initialDevices ?? []) {
      this.devices.set(d.deviceId, { ...d });
    }
  }

  listDevices(): DeviceRecord[] {
    return [...this.devices.values()].map((d) => ({ ...d }));
  }

  getDevice(deviceId: string): DeviceRecord | null {
    const device = this.devices.get(deviceId);
    return device ? { ...device } : null;
  }

  createPairingCode(ttlMs = PAIRING_CODE_TTL_MS, scopes: readonly string[] = ["browser"]): { code: string; expiresAt: number } {
    if (!Number.isFinite(ttlMs) || ttlMs < PAIRING_CODE_TTL_MIN_MS || ttlMs > PAIRING_CODE_TTL_MAX_MS) {
      throw new Error(`Invalid pairing TTL ${ttlMs} ms (allowed: ${PAIRING_CODE_TTL_MIN_MS}..${PAIRING_CODE_TTL_MAX_MS} ms).`);
    }
    const normalized = normalizeScopes(scopes);
    if (!normalized || normalized.length === 0) {
      throw new Error(`Invalid pairing scopes: ${JSON.stringify(scopes)}`);
    }
    this.prunePairings();
    const code = generatePairingCode(10);
    const createdAt = this.now();
    const expiresAt = createdAt + ttlMs;
    this.pairings.push({
      codeHash: sha256Hex(code),
      scopes: normalized,
      createdAt,
      expiresAt,
      attempts: 0,
      used: false,
    });
    return { code, expiresAt };
  }

  redeemPairingCode(args: {
    code: string;
    origin: string;
    deviceName: string;
    /** v0.8.0: if present, the code is redeemed first, then origin(THREEBOT_URL) must match;
     * on mismatch the code is burned and no device is created. */
    expectedThreebotOrigin?: string;
    threebotOrigin?: string;
  }): { ok: true; device: DeviceRecord; token: string } | { ok: false; reason: "invalid" | "expired" | "burned" | "threebot_mismatch" } {
    const t = this.now();
    const normalized = normalizePairingCode(args.code);
    if (!normalized || this.pairings.length === 0) {
      return { ok: false, reason: "invalid" };
    }
    const candidateHash = sha256Hex(normalized);
    let anyExpired = false;
    let anyBurned = false;

    for (const p of this.pairings) {
      if (p.used) continue;
      if (t > p.expiresAt) {
        anyExpired = true;
        continue;
      }
      if (p.attempts >= PAIRING_MAX_ATTEMPTS) {
        anyBurned = true;
        continue;
      }
      if (safeHexEqual(p.codeHash, candidateHash)) {
        p.used = true;
        // v0.8.0 (Ada §2.3): validate the code FIRST (it is now burned), then compare the
        // expected Threebot origin with the bridge's own THREEBOT_URL. No oracle without a code.
        if (typeof args.expectedThreebotOrigin === "string" && args.expectedThreebotOrigin !== args.threebotOrigin) {
          return { ok: false, reason: "threebot_mismatch" };
        }
        const deviceId = `dev_${randomBytes(8).toString("hex")}`;
        const token = generateOpaqueToken();
        const device: DeviceRecord = {
          deviceId,
          name: (args.deviceName || "Browser").trim().slice(0, 60) || "Browser",
          origin: args.origin,
          tokenHash: sha256Hex(token),
          scopes: [...p.scopes],
          createdAt: t,
          lastSeenAt: t,
        };
        this.devices.set(deviceId, device);
        this.onChange?.();
        return { ok: true, device: { ...device }, token };
      }
      p.attempts += 1;
      if (p.attempts >= PAIRING_MAX_ATTEMPTS) anyBurned = true;
    }

    if (anyBurned) return { ok: false, reason: "burned" };
    if (anyExpired) return { ok: false, reason: "expired" };
    return { ok: false, reason: "invalid" };
  }

  verifyHello(args: {
    deviceId: string;
    token: string;
    origin: string;
  }): { ok: true; device: DeviceRecord } | { ok: false; reason: "unknown" | "bad_token" | "revoked" | "origin_mismatch" } {
    const device = this.devices.get(args.deviceId);
    if (!device) return { ok: false, reason: "unknown" };
    if (device.revokedAt) return { ok: false, reason: "revoked" };
    if (device.origin !== args.origin) return { ok: false, reason: "origin_mismatch" };
    if (!safeHexEqual(device.tokenHash, sha256Hex(args.token))) {
      return { ok: false, reason: "bad_token" };
    }
    device.lastSeenAt = this.now();
    this.onChange?.();
    return { ok: true, device: { ...device } };
  }

  hasScope(deviceId: string, scope: DeviceScope): boolean {
    const device = this.devices.get(deviceId);
    if (!device || device.revokedAt) return false;
    return deviceScopesOf(device).includes(scope);
  }

  grantScope(deviceId: string, scope: DeviceScope): boolean {
    const device = this.devices.get(deviceId);
    if (!device || device.revokedAt) return false;
    device.scopes = DEVICE_SCOPES.filter((s) => s === scope || deviceScopesOf(device).includes(s));
    this.onChange?.();
    return true;
  }

  revokeScope(deviceId: string, scope: DeviceScope): boolean {
    const device = this.devices.get(deviceId);
    if (!device || device.revokedAt) return false;
    device.scopes = deviceScopesOf(device).filter((s) => s !== scope);
    this.onChange?.();
    return true;
  }

  revokeDevice(deviceId: string): boolean {
    const device = this.devices.get(deviceId);
    if (!device || device.revokedAt) return false;
    device.revokedAt = this.now();
    this.onChange?.();
    return true;
  }

  private prunePairings(): void {
    const t = this.now();
    this.pairings = this.pairings.filter((p) => !p.used && t <= p.expiresAt + 60_000);
  }
}
