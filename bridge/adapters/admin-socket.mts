import { createHmac, randomBytes } from "node:crypto";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { generateOpaqueToken, normalizeScopes, parsePairTtl, PAIRING_CODE_TTL_MS, safeHexEqual, sha256Hex, type DeviceManager } from "../core/devices.mts";
import { deviceScopesOf } from "../core/devices.mts";
import type { BotTokenRecord, JsonFileStore } from "./store-json.mts";
import type { TaskManager } from "../core/tasks.mts";
import type { ExtensionWsServer } from "./ws-server.mts";
import { PROTOCOL_VERSION } from "../../shared/browser-protocol.mts";
import { encodeSetupCode, normalizeBridgeWssUrl, normalizeThreebotUrl } from "../../shared/setup-code.mts";
import { DERIVED_BOT_TOKEN_RE, isBotSlug, normalizeBotSlugInput } from "../../shared/bot-slug.mts";

function hmacBotToken(secret: string, botSlug: string): string {
  return createHmac("sha256", secret).update(`threebot-mcp-v1:${botSlug}`).digest("hex");
}

export interface SlugMigrationNotice {
  kind: "revoked_normalized" | "bot_record_removed";
  slug: string;
}

export interface SlugMigrationResult {
  bots: BotTokenRecord[];
  revokedSlugs: string[];
  notices: SlugMigrationNotice[];
  migrated: boolean;
}

/**
 * v0.9.0 (Ada §3.3): one-shot idempotent migration on bridge load.
 * - revokedDerivedSlugs: lowercase + dedupe + discard invalid (fail closed: Tester revokes tester).
 * - BotTokenRecord with a non-canonical slug is removed (never renamed).
 * Persists only when something actually changed, so a second load is a no-op.
 */
export function migrateBotSlugStateOnLoad(
  store: JsonFileStore,
  rawBots: BotTokenRecord[],
  masterSecret: string,
  rawRevoked: string[],
): SlugMigrationResult {
  const notices: SlugMigrationNotice[] = [];
  const revokedSlugs: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawRevoked) {
    if (typeof raw !== "string") continue;
    const slug = normalizeBotSlugInput(raw);
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    revokedSlugs.push(slug);
    if (raw !== slug) notices.push({ kind: "revoked_normalized", slug });
  }
  const revokedChanged = JSON.stringify(revokedSlugs) !== JSON.stringify(rawRevoked);
  const bots = rawBots.filter((b) => b && typeof b.botSlug === "string" && isBotSlug(b.botSlug));
  const removed = rawBots.filter((b) => !bots.includes(b));

  if (removed.length > 0) {
    store.saveBots(bots);
    for (const b of removed) {
      const slug = typeof b?.botSlug === "string" ? b.botSlug.slice(0, 80) : "(invalid)";
      store.appendAudit({ event: "bots.slug_migrated", outcome: "ok", botSlug: slug, detail: "invalid_bot_record_removed" });
      notices.push({ kind: "bot_record_removed", slug });
    }
  }
  if (revokedChanged) {
    store.saveMcpMasterSecret(masterSecret, revokedSlugs);
    if (notices.some((n) => n.kind === "revoked_normalized")) {
      for (const n of notices.filter((x) => x.kind === "revoked_normalized")) {
        store.appendAudit({ event: "bots.slug_migrated", outcome: "ok", botSlug: n.slug, detail: "revoked_slug_normalized" });
      }
    } else {
      store.appendAudit({ event: "bots.slug_migrated", outcome: "ok", detail: "revoked_slugs_normalized" });
    }
  }
  return { bots, revokedSlugs, notices, migrated: removed.length > 0 || revokedChanged };
}

export interface BotRegistry {
  list(): BotTokenRecord[];
  enable(botSlug: string): { botSlug: string; token: string };
  disable(botSlug: string): boolean;
  deriveBotToken?(botSlug: string): { botSlug: string; token: string };
  /** v0.8.0 (ADA-07): side-effect-free derived token lookup; never reactivates a revoked slug. */
  peekDerivedBotToken?(botSlug: string): { botSlug: string; token: string } | { revoked: true };
  verifyDerivedBotToken?(token: string): string | null;
  rotateMasterSecret?(): void;
}

export class InMemoryBotRegistry implements BotRegistry {
  private bots = new Map<string, BotTokenRecord>();
  private masterSecret: string;
  private revokedDerivedSlugs = new Set<string>();
  private onChange?: (bots: BotTokenRecord[]) => void;
  private onSecretChange?: (secret: string, revokedSlugs: string[]) => void;
  constructor(
    initial: BotTokenRecord[] = [],
    onChange?: (bots: BotTokenRecord[]) => void,
    initialMasterSecret?: string | null,
    onSecretChange?: (secret: string, revokedSlugs: string[]) => void,
    initialRevokedDerivedSlugs: string[] = [],
  ) {
    this.onChange = onChange;
    this.masterSecret = (initialMasterSecret && /^[0-9a-f]{64}$/.test(initialMasterSecret))
      ? initialMasterSecret
      : randomBytes(32).toString("hex");
    this.onSecretChange = onSecretChange;
    for (const b of initial) {
      if (b && typeof b.botSlug === "string" && isBotSlug(b.botSlug)) this.bots.set(b.botSlug, { ...b });
    }
    // Fail closed: a legacy revocation with uppercase/spaces still revokes its canonical slug.
    for (const s of initialRevokedDerivedSlugs) {
      const canonical = normalizeBotSlugInput(s);
      if (canonical) this.revokedDerivedSlugs.add(canonical);
    }
  }
  deriveBotToken(botSlug: string): { botSlug: string; token: string } {
    if (!isBotSlug(botSlug)) {
      throw new Error("invalid botSlug");
    }
    if (this.revokedDerivedSlugs.delete(botSlug)) {
      this.onSecretChange?.(this.masterSecret, [...this.revokedDerivedSlugs]);
    }
    const mac = hmacBotToken(this.masterSecret, botSlug);
    return { botSlug, token: `tbb1.${botSlug}.${mac}` };
  }
  peekDerivedBotToken(botSlug: string): { botSlug: string; token: string } | { revoked: true } {
    if (!isBotSlug(botSlug)) {
      throw new Error("invalid botSlug");
    }
    if (this.revokedDerivedSlugs.has(botSlug)) return { revoked: true };
    const mac = hmacBotToken(this.masterSecret, botSlug);
    return { botSlug, token: `tbb1.${botSlug}.${mac}` };
  }
  verifyDerivedBotToken(token: string): string | null {
    const m = DERIVED_BOT_TOKEN_RE.exec(token);
    if (!m) return null;
    const slug = m[1]!;
    const mac = m[2]!;
    if (this.revokedDerivedSlugs.has(slug)) return null;
    const expected = hmacBotToken(this.masterSecret, slug);
    return safeHexEqual(expected, mac) ? slug : null;
  }
  rotateMasterSecret(): void {
    this.masterSecret = randomBytes(32).toString("hex");
    this.revokedDerivedSlugs.clear();
    this.onSecretChange?.(this.masterSecret, []);
  }
  list(): BotTokenRecord[] {
    return [...this.bots.values()].map((b) => ({ ...b }));
  }
  enable(botSlug: string): { botSlug: string; token: string } {
    if (!isBotSlug(botSlug)) throw new Error("invalid botSlug");
    if (this.revokedDerivedSlugs.delete(botSlug)) {
      this.onSecretChange?.(this.masterSecret, [...this.revokedDerivedSlugs]);
    }
    const token = generateOpaqueToken();
    const rec: BotTokenRecord = { botSlug, tokenHash: sha256Hex(token), createdAt: Date.now() };
    this.bots.set(botSlug, rec);
    this.onChange?.(this.list());
    return { botSlug, token };
  }
  disable(botSlug: string): boolean {
    const slug = normalizeBotSlugInput(botSlug);
    if (!slug) return false;
    const had = this.bots.delete(slug);
    if (had) this.onChange?.(this.list());
    // ARGUS-42: also revoke derived tbb1.<slug>.* tokens on disable.
    const newlyRevoked = !this.revokedDerivedSlugs.has(slug);
    if (newlyRevoked) {
      this.revokedDerivedSlugs.add(slug);
      this.onSecretChange?.(this.masterSecret, [...this.revokedDerivedSlugs]);
    }
    return had || newlyRevoked;
  }
  findByTokenHash(hash: string): BotTokenRecord | null {
    for (const rec of this.bots.values()) {
      if (rec.tokenHash === hash) return rec;
    }
    return null;
  }
}

export interface AdminSocketOptions {
  socketPath: string;
  devices: DeviceManager;
  tasks: TaskManager;
  wsServer: ExtensionWsServer;
  bots: BotRegistry;
  store?: JsonFileStore;
  extraStatus?: () => Record<string, unknown>;
  /** v0.8.0: bridge's own Threebot URL and optional public bridge WSS (ADA-06). */
  threebotUrl?: string;
  publicWssUrl?: string;
  wsPort?: number;
  mcpPort?: number;
  getPorts?: () => { wsPort: number; mcpPort: number };
}

/**
 * Administration over a 0600 Unix socket only (ADA-01). The MCP HTTP listener never
 * serves admin routes; anything reaching it for /admin/* gets a 404.
 */
export class AdminSocketServer {
  private server: http.Server;
  private opts: AdminSocketOptions;

  constructor(opts: AdminSocketOptions) {
    this.opts = opts;
    this.server = http.createServer(async (req, res) => {
      try {
        await this.handle(req, res);
      } catch (err) {
        this.sendJson(res, 500, { error: err instanceof Error ? err.message : "internal error" });
      }
    });
  }

  async listen(): Promise<{ socketPath: string }> {
    const dir = path.dirname(this.opts.socketPath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    // ARGUS-17: verify the socket directory is ours and private before binding.
    const st = fs.lstatSync(dir);
    if (!st.isDirectory()) throw new Error(`admin socket dir is not a directory: ${dir}`);
    const uid = typeof process.getuid === "function" ? process.getuid() : null;
    if (uid !== null && st.uid !== uid) {
      throw new Error(`admin socket dir ${dir} is owned by uid ${st.uid}, expected ${uid}`);
    }
    if ((st.mode & 0o777) !== 0o700) fs.chmodSync(dir, 0o700);
    try { fs.unlinkSync(this.opts.socketPath); } catch { /* stale socket from a previous run */ }
    const prevUmask = process.umask(0o177);
    try {
      await new Promise<void>((resolve, reject) => {
        this.server.once("error", reject);
        this.server.listen(this.opts.socketPath, () => {
          this.server.off("error", reject);
          resolve();
        });
      });
    } finally {
      process.umask(prevUmask);
    }
    fs.chmodSync(this.opts.socketPath, 0o600);
    return { socketPath: this.opts.socketPath };
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
    try { fs.unlinkSync(this.opts.socketPath); } catch { /* already gone */ }
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://unix");
    const route = `${req.method} ${url.pathname}`;

    if (route === "GET /status") {
      this.sendJson(res, 200, {
        ok: true,
        protocol: PROTOCOL_VERSION,
        connectedDevices: this.opts.wsServer.listConnectedDeviceIds(),
        devices: this.opts.devices.listDevices().map((d) => ({
          deviceId: d.deviceId,
          name: d.name,
          origin: d.origin,
          scopes: deviceScopesOf(d),
          revokedAt: d.revokedAt ?? null,
        })),
        enabledBots: this.opts.bots.list().map((b) => b.botSlug),
        ...(this.opts.extraStatus?.() ?? {}),
      });
      return;
    }

    if (route === "POST /pair") {
      const body = (await this.readJson(req)) ?? {};
      const scopes = normalizeScopes(body.scopes ?? ["browser"]);
      if (!scopes || scopes.length === 0) {
        this.sendJson(res, 400, { error: "invalid scopes (expected [browser])" });
        return;
      }
      // D2: --ttl is the one-time redemption window only (`1h|24h|7d`, default 24h).
      let ttlMs = PAIRING_CODE_TTL_MS;
      if (typeof body.ttl === "string") {
        const parsed = parsePairTtl(body.ttl);
        if (parsed === null) {
          this.sendJson(res, 400, { error: "invalid ttl (expected 1h, 24h or 7d; max 7d)" });
          return;
        }
        ttlMs = parsed;
      } else if (typeof body.ttlMs === "number") {
        ttlMs = body.ttlMs;
      }
      try {
        const pair = this.opts.devices.createPairingCode(ttlMs, scopes);
        const setup = this.buildSetupCode(pair.code, pair.expiresAt);
        this.sendJson(res, 200, {
          ...pair,
          scopes,
          ttlMs,
          threebotUrl: setup.threebotUrl,
          bridgeWssUrl: setup.bridgeWssUrl,
          setupCode: setup.setupCode,
          ...(setup.setupCodeError ? { setupCodeError: setup.setupCodeError } : {}),
        });
      } catch (err) {
        this.sendJson(res, 400, { error: err instanceof Error ? err.message : "invalid pairing" });
      }
      return;
    }

    if (route === "POST /devices/grant" || route === "POST /devices/revoke") {
      const body = (await this.readJson(req)) ?? {};
      const deviceId = typeof body.deviceId === "string" ? body.deviceId : "";
      const scope = body.scope === "browser" ? body.scope : null;
      if (!deviceId || !scope) {
        this.sendJson(res, 400, { error: "deviceId and scope (browser) are required" });
        return;
      }
      const ok = route === "POST /devices/grant"
        ? this.opts.devices.grantScope(deviceId, scope)
        : this.opts.devices.revokeScope(deviceId, scope);
      if (!ok) {
        this.sendJson(res, 404, { error: "device not found" });
        return;
      }
      // ARGUS-01: revocation cuts live control immediately, in both directions.
      if (route === "POST /devices/revoke") {
        this.opts.wsServer.onScopeRevoked(deviceId, scope);
      }
      this.opts.store?.appendAudit({ event: `devices.${route.endsWith("grant") ? "grant" : "revoke"}`, deviceId, outcome: "ok", detail: scope });
      this.sendJson(res, 200, { ok: true, deviceId, scope, scopes: deviceScopesOf(this.opts.devices.getDevice(deviceId)!) });
      return;
    }

    if (route === "POST /devices/revoke-all") {
      const body = (await this.readJson(req)) ?? {};
      const deviceId = typeof body.deviceId === "string" ? body.deviceId : "";
      if (!deviceId || !this.opts.devices.revokeDevice(deviceId)) {
        this.sendJson(res, 404, { error: "device not found" });
        return;
      }
      this.opts.wsServer.disconnectDevice(deviceId);
      this.sendJson(res, 200, { ok: true, deviceId });
      return;
    }

    if (route === "POST /bots/token") {
      if (!this.opts.bots.deriveBotToken) {
        this.sendJson(res, 501, { error: "derived tokens unsupported" });
        return;
      }
      const body = (await this.readJson(req)) ?? {};
      const botSlug = typeof body.botSlug === "string" ? body.botSlug : "";
      if (!isBotSlug(botSlug)) {
        this.sendJson(res, 400, { error: "invalid botSlug" });
        return;
      }
      const derived = this.opts.bots.deriveBotToken(botSlug);
      this.opts.store?.appendAudit({ event: "bots.token_derived", botSlug, outcome: "ok" });
      this.sendJson(res, 200, derived);
      return;
    }

    if (route === "POST /mcp-secret/rotate") {
      if (!this.opts.bots.rotateMasterSecret) {
        this.sendJson(res, 501, { error: "master secret unsupported" });
        return;
      }
      this.opts.bots.rotateMasterSecret();
      this.opts.store?.appendAudit({ event: "mcp.master_secret_rotated", outcome: "ok" });
      this.sendJson(res, 200, { ok: true });
      return;
    }

    if (route === "POST /bots/enable") {
      const body = (await this.readJson(req)) ?? {};
      const botSlug = typeof body.botSlug === "string" ? body.botSlug : "";
      if (!isBotSlug(botSlug)) {
        this.sendJson(res, 400, { error: "invalid botSlug" });
        return;
      }
      const enabled = this.opts.bots.enable(botSlug);
      this.opts.store?.appendAudit({ event: "bots.enable", botSlug, outcome: "ok" });
      this.sendJson(res, 200, enabled);
      return;
    }

    if (route === "POST /bots/disable") {
      const body = (await this.readJson(req)) ?? {};
      const rawSlug = typeof body.botSlug === "string" ? body.botSlug : "";
      const botSlug = normalizeBotSlugInput(rawSlug);
      if (!botSlug) {
        this.sendJson(res, 400, { error: "invalid botSlug" });
        return;
      }
      if (!this.opts.bots.disable(botSlug)) {
        this.sendJson(res, 404, { error: "bot not enabled" });
        return;
      }
      // ARGUS-12: tell the owning extensions, do not just end bridge records.
      this.opts.wsServer.notifyBotTasksEnded(botSlug, "bot_disabled");
      this.opts.store?.appendAudit({ event: "bots.disable", botSlug, outcome: "ok" });
      this.sendJson(res, 200, { ok: true, botSlug });
      return;
    }

    this.sendJson(res, 404, { error: "not found" });
  }

  private buildSetupCode(code: string, expiresAt: number): {
    threebotUrl: string;
    bridgeWssUrl: string;
    setupCode: string | null;
    setupCodeError: string | null;
  } {
    const threebotUrl = this.opts.threebotUrl ?? "http://127.0.0.1:3780/";
    const ports = this.opts.getPorts?.() ?? {
      wsPort: this.opts.wsPort ?? this.opts.wsServer.getPort() ?? 3791,
      mcpPort: this.opts.mcpPort ?? 3792,
    };
    const publicWss = (this.opts.publicWssUrl ?? "").trim();
    const bridgeWssUrl = publicWss || `ws://127.0.0.1:${ports.wsPort}/ws`;
    try {
      const setupCode = encodeSetupCode({
        threebotUrl,
        bridgeWssUrl,
        code,
        exp: Math.floor(expiresAt / 1000),
      });
      return { threebotUrl, bridgeWssUrl, setupCode, setupCodeError: null };
    } catch (err) {
      let setupCodeError = err instanceof Error ? err.message : "invalid_setup_config";
      if (setupCodeError === "mixed_loopback") {
        const t = normalizeThreebotUrl(threebotUrl);
        const b = normalizeBridgeWssUrl(bridgeWssUrl);
        if (t.ok && t.loop && b.ok && !b.loop) setupCodeError = "threebot_url_loopback_with_public_wss";
      }
      return { threebotUrl, bridgeWssUrl, setupCode: null, setupCodeError };
    }
  }

  private readJson(req: http.IncomingMessage): Promise<any> {
    return new Promise((resolve) => {
      const chunks: Buffer[] = [];
      let total = 0;
      req.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total <= 64 * 1024) chunks.push(chunk);
      });
      req.on("end", () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")); }
        catch { resolve(null); }
      });
      req.on("error", () => resolve(null));
    });
  }

  private sendJson(res: http.ServerResponse, status: number, data: unknown): void {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(data));
  }
}
