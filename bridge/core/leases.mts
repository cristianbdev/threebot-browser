import {
  LEASE_IDLE_TTL_MS,
  LEASE_MAX_TTL_MS,
  OFFLINE_GRACE_MS,
  sanitizeUntrustedTitle,
  type LeaseMode,
  type LeaseState,
  type LeaseSummary,
  type LeaseTabSummary,
} from "../../shared/browser-protocol.mts";
import { randomBytes } from "node:crypto";

export interface LeaseRecord {
  leaseId: string;
  deviceId: string;
  botSlug: string;
  groupId: number;
  state: LeaseState;
  mode: LeaseMode;
  epoch: number;
  approvedOrigins: Set<string>;
  tabs: LeaseTabSummary[];
  createdAt: number;
  lastActivityAt: number;
  expiresAt: number;
  pausedOfflineAt?: number;
  stateBeforeOffline?: "bot_active" | "human_control";
}

export class LeaseManager {
  private leases = new Map<string, LeaseRecord>();
  private now: () => number;

  constructor(opts: { now?: () => number } = {}) {
    this.now = opts.now ?? (() => Date.now());
  }

  grant(args: {
    deviceId: string;
    botSlug: string;
    groupId: number;
    mode: LeaseMode;
    tabs: Array<{ tabId: number; origin: string; title?: string; titleUntrusted?: string }>;
  }): LeaseRecord {
    const t = this.now();
    // MVP invariant: at most one active lease per (deviceId, botSlug). Revoke stale ones first.
    for (const existing of this.leases.values()) {
      if (
        existing.deviceId === args.deviceId &&
        existing.botSlug === args.botSlug &&
        existing.state !== "revoked" &&
        existing.state !== "expired"
      ) {
        existing.state = "revoked";
        existing.epoch += 1;
      }
    }

    const tabs: LeaseTabSummary[] = args.tabs.map((tb) => ({
      tabId: tb.tabId,
      origin: tb.origin,
      titleUntrusted: sanitizeUntrustedTitle(tb.titleUntrusted ?? tb.title ?? ""),
    }));

    const approvedOrigins = new Set<string>();
    if (args.mode === "act") {
      for (const tb of tabs) {
        if (tb.origin) approvedOrigins.add(tb.origin);
      }
    }

    const leaseId = `lse_${randomBytes(8).toString("hex")}`;
    const record: LeaseRecord = {
      leaseId,
      deviceId: args.deviceId,
      botSlug: args.botSlug,
      groupId: args.groupId,
      state: "bot_active",
      mode: args.mode,
      epoch: 1,
      approvedOrigins,
      tabs,
      createdAt: t,
      lastActivityAt: t,
      expiresAt: Math.min(t + LEASE_IDLE_TTL_MS, t + LEASE_MAX_TTL_MS),
    };
    this.leases.set(leaseId, record);
    return record;
  }

  updateFromExtension(args: {
    deviceId: string;
    leaseId: string;
    state: LeaseState;
    mode?: LeaseMode;
    epoch: number;
    approvedOrigins?: string[];
    tabs?: Array<{ tabId: number; origin: string; title?: string; titleUntrusted?: string }>;
  }): LeaseRecord | null {
    const rec = this.leases.get(args.leaseId);
    if (!rec || rec.deviceId !== args.deviceId) return null;
    if (rec.state === "revoked" || rec.state === "expired") {
      // Never resurrect a terminal lease.
      return rec;
    }
    // Extension is authoritative for revocation, even on equal epoch.
    if (args.state === "revoked") {
      rec.state = "revoked";
      rec.epoch = Math.max(rec.epoch + 1, args.epoch);
      return rec;
    }
    if (args.epoch < rec.epoch) return rec;
    const t = this.now();
    rec.epoch = args.epoch;
    rec.state = args.state;
    if (args.mode) rec.mode = args.mode;
    if (args.approvedOrigins) {
      for (const o of args.approvedOrigins) {
        if (o) rec.approvedOrigins.add(o);
      }
    }
    if (args.tabs) {
      rec.tabs = args.tabs.map((tb) => ({
        tabId: tb.tabId,
        origin: tb.origin,
        titleUntrusted: sanitizeUntrustedTitle(tb.titleUntrusted ?? tb.title ?? ""),
      }));
    }
    rec.lastActivityAt = t;
    rec.expiresAt = Math.min(t + LEASE_IDLE_TTL_MS, rec.createdAt + LEASE_MAX_TTL_MS);
    return rec;
  }

  markDeviceOffline(deviceId: string): void {
    const t = this.now();
    for (const rec of this.leases.values()) {
      if (rec.deviceId !== deviceId) continue;
      if (rec.state === "bot_active" || rec.state === "human_control") {
        rec.stateBeforeOffline = rec.state;
        rec.state = "paused_offline";
        rec.pausedOfflineAt = t;
      }
    }
  }

  reconcileOnReconnect(
    deviceId: string,
    extLeases: Array<{ leaseId: string; state: LeaseState; mode: LeaseMode; epoch: number }>,
  ): LeaseSummary[] {
    this.sweepExpired();
    const extById = new Map(extLeases.map((l) => [l.leaseId, l]));
    const active: LeaseSummary[] = [];

    for (const rec of this.leases.values()) {
      if (rec.deviceId !== deviceId) continue;
      if (rec.state === "revoked" || rec.state === "expired") continue;

      const ext = extById.get(rec.leaseId);
      // If extension no longer has it or explicitly revoked it -> local revocation ALWAYS wins.
      if (!ext || ext.state === "revoked" || ext.state === "expired") {
        rec.state = "revoked";
        rec.epoch = Math.max(rec.epoch + 1, ext?.epoch ?? rec.epoch + 1);
        continue;
      }
      if (rec.state === "paused_offline") {
        const nextState = ext.state === "human_control" ? "human_control" : (rec.stateBeforeOffline ?? "bot_active");
        rec.state = nextState;
        rec.pausedOfflineAt = undefined;
        rec.stateBeforeOffline = undefined;
      } else {
        rec.state = ext.state;
      }
      rec.mode = ext.mode;
      rec.epoch = Math.max(rec.epoch, ext.epoch);
      active.push(this.toSummary(rec));
    }
    return active;
  }

  sweepExpired(): LeaseRecord[] {
    const t = this.now();
    const expired: LeaseRecord[] = [];
    for (const rec of this.leases.values()) {
      if (rec.state === "revoked" || rec.state === "expired") continue;
      const offlineExceeded =
        rec.state === "paused_offline" && rec.pausedOfflineAt !== undefined && t - rec.pausedOfflineAt > OFFLINE_GRACE_MS;
      const ttlExceeded = t >= rec.expiresAt || t >= rec.createdAt + LEASE_MAX_TTL_MS;
      if (offlineExceeded || ttlExceeded) {
        rec.state = "expired";
        rec.epoch += 1;
        expired.push(rec);
      }
    }
    return expired;
  }

  canExecute(args: {
    botSlug: string;
    operation: "read" | "act";
    targetOrigin?: string;
  }):
    | { ok: true; lease: LeaseRecord }
    | { ok: false; code: "no_lease" | "human_in_control" | "device_offline" | "lease_read_only" | "origin_approval_required" } {
    this.sweepExpired();
    const rec = [...this.leases.values()].find(
      (l) => l.botSlug === args.botSlug && l.state !== "revoked" && l.state !== "expired",
    );
    if (!rec) return { ok: false, code: "no_lease" };
    if (rec.state === "human_control") return { ok: false, code: "human_in_control" };
    if (rec.state === "paused_offline") return { ok: false, code: "device_offline" };
    if (args.operation === "act") {
      if (rec.mode !== "act") return { ok: false, code: "lease_read_only" };
      if (args.targetOrigin && !rec.approvedOrigins.has(args.targetOrigin)) {
        return { ok: false, code: "origin_approval_required" };
      }
    }
    return { ok: true, lease: rec };
  }

  getActiveForBot(botSlug: string): LeaseSummary[] {
    this.sweepExpired();
    return [...this.leases.values()]
      .filter((l) => l.botSlug === botSlug && l.state !== "revoked" && l.state !== "expired")
      .map((l) => this.toSummary(l));
  }

  revokeAllForDevice(deviceId: string): void {
    for (const rec of this.leases.values()) {
      if (rec.deviceId === deviceId && rec.state !== "revoked" && rec.state !== "expired") {
        rec.state = "revoked";
        rec.epoch += 1;
      }
    }
  }

  toSummary(rec: LeaseRecord): LeaseSummary {
    return {
      leaseId: rec.leaseId,
      botSlug: rec.botSlug,
      groupId: rec.groupId,
      state: rec.state,
      mode: rec.mode,
      epoch: rec.epoch,
      approvedOrigins: [...rec.approvedOrigins],
      expiresAt: rec.expiresAt,
      tabs: rec.tabs.map((t) => ({ ...t })),
    };
  }
}
