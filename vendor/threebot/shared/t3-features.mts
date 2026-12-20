// Feature detection for T3 Code's newer RPCs, shared by the gateway and the app.
//
// Threebot runs against many T3 Code versions. A newer RPC that an older T3 doesn't know fails with a
// "method not found" answer (JSON-RPC `-32601`, or Effect RPC's unknown-tag defect). That answer is
// cached per feature, so the app hides the feature quietly instead of failing (or logging) on every ask.
//
// The RPC tags below are the contract this file assumes. Tags the brief named come from T3 Code; the
// rest follow the same `area.verb` convention and are kept here, in one place, so wiring can adjust them.

export type T3FeatureTier = "P0" | "P1" | "P2";

export type T3FeatureId =
  | "providerInstall"
  | "providerAuth"
  | "mcpGateway"
  | "agentMcpServers"
  | "agentSessions"
  | "acpRegistry"
  | "routineFallbackModels"
  | "routineGateScript"
  | "readAloud"
  | "mcpApps"
  | "providerUsageLimits"
  | "consumeResetCredit"
  | "guestShare"
  | "workflows"
  | "speechTuning"
  | "threadSnooze"
  | "threadTags"
  | "historyPrefetch"
  | "hostResources";

export type T3FeatureSpec = {
  tier: T3FeatureTier;
  /** A plain-language name for settings and fallback notes. */
  label: string;
  /** RPC tags (or T3 HTTP paths, starting with `/`) the feature uses. */
  methods: readonly string[];
  /** A read-only RPC whose answer proves the feature is there. Null: detected on first use. */
  probe: string | null;
  /** A key in T3's environment descriptor `capabilities` that declares the feature, when T3 sets one. */
  descriptorKey?: string;
  /** Another feature that ships with this one: its answer stands for this one until this one is used. */
  impliedBy?: T3FeatureId;
};

export const T3_FEATURES: Readonly<Record<T3FeatureId, T3FeatureSpec>> = {
  providerInstall: { tier: "P0", label: "Install providers from Threebot", methods: ["provider.install.list", "provider.install.start", "provider.install.status"], probe: "provider.install.list", descriptorKey: "providerInstall" },
  // Not implied by providerInstall: T3 Code 0.1.15 signs in through `provider.auth.*` with no `provider.install.list`.
  providerAuth: { tier: "P0", label: "Sign in to providers from Threebot", methods: ["provider.auth.start", "provider.auth.respond", "provider.auth.complete", "provider.auth.subscribe", "provider.auth.cancel"], probe: null, descriptorKey: "providerAuth" },
  mcpGateway: { tier: "P0", label: "T3 MCP Gateway", methods: ["mcpGateway.servers", "mcpGateway.serverIcons", "mcpGateway.signIn.start", "mcpGateway.signIn.complete", "mcpGateway.signOut", "server.updateSettings"], probe: "mcpGateway.servers", descriptorKey: "mcpGateway" },
  agentMcpServers: { tier: "P0", label: "Import MCP servers from your agents", methods: ["tools.agentMcpServers"], probe: "tools.agentMcpServers", descriptorKey: "agentMcpServers" },
  agentSessions: { tier: "P0", label: "Import agent sessions", methods: ["agentSessions.scan", "agentSessions.import"], probe: null, descriptorKey: "agentSessions" },
  acpRegistry: { tier: "P0", label: "ACP registry providers", methods: ["server.listAcpRegistryProviders", "server.setAcpRegistryProvider"], probe: "server.listAcpRegistryProviders", descriptorKey: "acpRegistry" },
  routineFallbackModels: { tier: "P0", label: "Routine fallback models", methods: ["scheduledTasks.update"], probe: null, descriptorKey: "routineFallbackModels" },
  routineGateScript: { tier: "P0", label: "Routine gate scripts", methods: ["scheduledTasks.upsert"], probe: null, descriptorKey: "scheduledTaskGateScripts" },
  readAloud: { tier: "P1", label: "Read aloud with T3 voices", methods: ["/api/voice/synthesis/audio"], probe: null, descriptorKey: "voiceSynthesis" },
  mcpApps: { tier: "P1", label: "MCP Apps widgets", methods: ["mcpApps.callTool", "mcpApps.readResource", "mcpApps.updateModelContext"], probe: null, descriptorKey: "mcpApps" },
  providerUsageLimits: { tier: "P1", label: "Provider usage limits", methods: ["server.getProviderUsageLimits"], probe: "server.getProviderUsageLimits", descriptorKey: "providerUsageLimits" },
  consumeResetCredit: { tier: "P1", label: "Use a limit reset credit", methods: ["provider.consumeResetCredit"], probe: null, descriptorKey: "consumeResetCredit", impliedBy: "providerUsageLimits" },
  guestShare: { tier: "P2", label: "Guest share links", methods: ["guestShare.list", "guestShare.create", "guestShare.revoke"], probe: "guestShare.list", descriptorKey: "guestShare" },
  workflows: { tier: "P2", label: "Durable workflows", methods: ["workflows.list", "workflows.get"], probe: "workflows.list", descriptorKey: "workflows" },
  speechTuning: { tier: "P2", label: "Voice speech tuning", methods: ["voice.getSpeechTuning", "voice.setSpeechTuning"], probe: "voice.getSpeechTuning", descriptorKey: "speechTuning" },
  threadSnooze: { tier: "P2", label: "Snooze threads", methods: ["thread.snooze.set"], probe: null, descriptorKey: "threadSnooze" },
  threadTags: { tier: "P2", label: "Thread tags", methods: ["thread.tags.set"], probe: null, descriptorKey: "threadTags" },
  historyPrefetch: { tier: "P2", label: "Scroll history prefetch", methods: ["orchestration.getThreadHistoryPage"], probe: null, descriptorKey: "threadHistoryPages" },
  hostResources: { tier: "P2", label: "Host resources", methods: ["server.getHostResources"], probe: "server.getHostResources", descriptorKey: "hostResources" },
};

export const T3_FEATURE_IDS = Object.keys(T3_FEATURES) as T3FeatureId[];
export const isT3FeatureId = (value: unknown): value is T3FeatureId => typeof value === "string" && Object.hasOwn(T3_FEATURES, value);

/** What Threebot knows about one feature: T3 answered it, refused it as unknown, or hasn't been asked yet. */
export type T3FeatureState = "supported" | "unsupported" | "unknown";
export type T3FeatureMap = Record<T3FeatureId, T3FeatureState>;

/** The error a guarded call gets when T3 doesn't have the feature. Callers show the fallback, never a toast. */
export class T3FeatureUnsupportedError extends Error {
  name = "T3FeatureUnsupportedError";
  feature: T3FeatureId;
  constructor(feature: T3FeatureId) {
    super(`This T3 Code doesn't have ${T3_FEATURES[feature].label} yet. Update T3 Code to use it.`);
    this.feature = feature;
  }
}
export const isFeatureUnsupported = (error: unknown): error is T3FeatureUnsupportedError =>
  (error as { name?: unknown } | null)?.name === "T3FeatureUnsupportedError";

// Words T3 (Effect RPC), a JSON-RPC peer or a proxy use for "there is no such method". A bare "not found"
// is left out on purpose: "thread not found" is an answer from a T3 that has the method.
const METHOD_NOT_FOUND = /-32601|method not found|unknown (?:rpc|request|method|tag)|request tag|no such (?:rpc|method)|unimplemented|not implemented|RpcNotFound|UnknownTag/i;

/**
 * Whether an error says the method doesn't exist on this T3, as opposed to failing inside it.
 * Looks at JSON-RPC codes, Effect causes (arrays of `{ _tag: "Fail" | "Die" }`), `cause` chains and messages.
 */
export function isMethodNotFound(error: unknown, depth = 0): boolean {
  if (depth > 6 || error === null || error === undefined) return false;
  if (typeof error === "string") return METHOD_NOT_FOUND.test(error);
  if (Array.isArray(error)) return error.some((item) => isMethodNotFound(item, depth + 1));
  if (typeof error !== "object") return false;
  const record = error as Record<string, unknown>;
  if (record.code === -32601 || record.status === 501) return true;
  const tag = typeof record._tag === "string" ? record._tag : "";
  if (/^(?:RpcNotFound|UnknownTag|RequestTagNotFound)/.test(tag)) return true;
  if (typeof record.message === "string" && METHOD_NOT_FOUND.test(record.message)) return true;
  for (const key of ["error", "cause", "defect", "body"] as const) {
    if (key in record && isMethodNotFound(record[key], depth + 1)) return true;
  }
  return false;
}

/** A call that ran out of time. Says nothing about support: the next ask tries again. */
export const isTimeoutError = (error: unknown) => {
  const name = (error as { name?: unknown } | null)?.name;
  return name === "T3TimeoutError" || name === "TimeoutError" || /timed out|did not answer/i.test(String((error as Error | null)?.message ?? ""));
};

export type T3FeatureCacheOptions = {
  now?: () => number;
  /** How long a "method not found" stands before the next ask tries again (T3 may have updated). */
  unsupportedTtlMs?: number;
  /** How long a working answer stands. */
  supportedTtlMs?: number;
};

/**
 * Per-feature answers with expiry. `guard` runs a call: a cached "unsupported" short-circuits it, a
 * method-not-found answer is cached and turned into `T3FeatureUnsupportedError`, a success marks the
 * feature supported, and every other error passes through unchanged.
 */
export function createT3FeatureCache(options: T3FeatureCacheOptions = {}) {
  const now = options.now ?? Date.now;
  const unsupportedTtlMs = options.unsupportedTtlMs ?? 10 * 60_000;
  const supportedTtlMs = options.supportedTtlMs ?? 5 * 60_000;
  const entries = new Map<T3FeatureId, { state: Exclude<T3FeatureState, "unknown">; until: number }>();

  function get(feature: T3FeatureId): T3FeatureState {
    const entry = entries.get(feature);
    if (entry && entry.until > now()) return entry.state;
    if (entry) entries.delete(feature);
    const implied = T3_FEATURES[feature].impliedBy;
    return implied ? get(implied) : "unknown";
  }

  function set(feature: T3FeatureId, state: T3FeatureState) {
    if (state === "unknown") { entries.delete(feature); return; }
    entries.set(feature, { state, until: now() + (state === "supported" ? supportedTtlMs : unsupportedTtlMs) });
  }

  /** Take what T3's descriptor declares. Only `true` counts: a missing key means "not said", not "absent". */
  function fromDescriptor(capabilities: Record<string, unknown> | null | undefined) {
    if (!capabilities) return;
    for (const id of T3_FEATURE_IDS) {
      const key = T3_FEATURES[id].descriptorKey;
      if (key && capabilities[key] === true && get(id) === "unknown") set(id, "supported");
    }
  }

  async function guard<T>(feature: T3FeatureId, work: () => Promise<T>): Promise<T> {
    if (get(feature) === "unsupported") throw new T3FeatureUnsupportedError(feature);
    try {
      const value = await work();
      set(feature, "supported");
      return value;
    } catch (error) {
      if (isMethodNotFound(error)) {
        set(feature, "unsupported");
        throw new T3FeatureUnsupportedError(feature);
      }
      throw error;
    }
  }

  function snapshot(): T3FeatureMap {
    return Object.fromEntries(T3_FEATURE_IDS.map((id) => [id, get(id)])) as T3FeatureMap;
  }

  return { get, set, guard, fromDescriptor, snapshot, clear: () => entries.clear() };
}
export type T3FeatureCache = ReturnType<typeof createT3FeatureCache>;

/** A map read from the network, with anything unexpected read as "unknown". */
export function readFeatureMap(raw: unknown): T3FeatureMap {
  const source = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  return Object.fromEntries(T3_FEATURE_IDS.map((id) => {
    const value = source[id];
    return [id, value === "supported" || value === "unsupported" ? value : "unknown"];
  })) as T3FeatureMap;
}
