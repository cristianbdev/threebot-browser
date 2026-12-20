// The app's side of T3 Code's newer features (server/routes/t3-extensions.mts, server/routes/importers.mts).
// Every feature is detected: `useT3Features` says which ones this T3 has, and a component whose feature
// reads "unsupported" renders nothing (or its fallback), never an error.
import { useEffect, useSyncExternalStore } from "react";
import { readFeatureMap, type T3FeatureId, type T3FeatureMap, type T3FeatureState } from "../../../shared/t3-features.mts";

export type { T3FeatureId, T3FeatureMap, T3FeatureState } from "../../../shared/t3-features.mts";

/** A gateway answer that wasn't OK: `unsupported` when T3 lacks the feature (501). */
export class ExtensionError extends Error {
  status: number;
  unsupported: boolean;
  constructor(message: string, status: number, unsupported: boolean) {
    super(message);
    this.status = status;
    this.unsupported = unsupported;
  }
}

export async function extensionRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(path, { cache: "no-store", ...init, headers: init.body ? { "content-type": "application/json", ...(init.headers ?? {}) } : init.headers });
  const body: unknown = await res.json().catch(() => ({}));
  const record = body && typeof body === "object" ? body as Record<string, unknown> : {};
  if (!res.ok) throw new ExtensionError(typeof record.error === "string" ? record.error : `HTTP ${res.status}`, res.status, record.unsupported === true);
  return body as T;
}
const json = (method: string, value: unknown): RequestInit => ({ method, body: JSON.stringify(value) });

// ---------- feature map, shared by every component ----------

let features: T3FeatureMap = readFeatureMap(null);
let envFeatures: Record<string, Partial<T3FeatureMap>> = {};
let loaded = false;
let loading: Promise<T3FeatureMap> | null = null;
const listeners = new Set<() => void>();
const emit = () => { for (const listener of listeners) listener(); };

/** Ask the gateway (and, with `probe`, T3) which features exist. Concurrent asks share one request. */
export function loadT3Features(probe = true): Promise<T3FeatureMap> {
  loading ??= extensionRequest<{ features: unknown }>(`/api/t3/features${probe ? "?probe=1" : ""}`)
    .then((answer) => { features = readFeatureMap(answer.features); loaded = true; emit(); return features; })
    .catch(() => features)
    .finally(() => { loading = null; });
  return loading;
}
/** Record what a call just learned (say, a 501), so every component hides the feature at once. */
export function noteFeature(id: T3FeatureId, state: "supported" | "unsupported") {
  if (features[id] === state) return;
  features = { ...features, [id]: state };
  emit();
}
/** Record what a call learned for a specific remote T3 environment without altering local support. */
export function noteEnvironmentFeature(environmentId: string, id: T3FeatureId, state: "supported" | "unsupported") {
  if (envFeatures[environmentId]?.[id] === state) return;
  envFeatures = { ...envFeatures, [environmentId]: { ...envFeatures[environmentId], [id]: state } };
  emit();
}
/** What's known right now, outside React. */
export const currentT3Features = (): T3FeatureMap => features;
/** For tests: forget everything learned. */
export function resetT3Features(next?: Partial<T3FeatureMap>) {
  features = { ...readFeatureMap(null), ...next };
  envFeatures = {};
  loaded = Boolean(next);
  emit();
}

export function useT3Features(): { features: T3FeatureMap; loaded: boolean } {
  const snapshot = useSyncExternalStore((listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; }, () => features);
  useEffect(() => { if (!loaded) void loadT3Features(); }, []);
  return { features: snapshot, loaded };
}
export function useEnvironmentFeature(environmentId: string | undefined, id: T3FeatureId): T3FeatureState | undefined {
  return useSyncExternalStore(
    (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    () => (environmentId ? envFeatures[environmentId]?.[id] : undefined),
  );
}
/** Whether to show a feature: only once T3 said it has it. */
export const useT3Feature = (id: T3FeatureId) => useT3Features().features[id] === "supported";

/** Run a call for a feature, noting support from its answer. */
async function tracked<T>(id: T3FeatureId, work: () => Promise<T>): Promise<T> {
  try {
    const value = await work();
    const record = value && typeof value === "object" ? value as Record<string, unknown> : {};
    noteFeature(id, record.supported === false ? "unsupported" : "supported");
    return value;
  } catch (error) {
    if (error instanceof ExtensionError && error.unsupported) noteFeature(id, "unsupported");
    throw error;
  }
}

// ---------- shapes (as the gateway answers them) ----------

/**
 * `auto`: T3 finishes the step by itself (no "I've signed in" button). `consent`: accept before opening the page.
 * `callbackKind`: what a `pasteCallback` step takes back, the final address (`"url"`, the default) or a one-time code.
 * `interactionId`: T3's id for the browser interaction; a replacement with the same page is still a new step.
 */
export type ProviderAuthStep =
  | { kind: "oauth"; authorizationUrl: string; pasteCallback: boolean; callbackKind?: "url" | "code"; interactionId?: string; consent?: boolean; auto?: true }
  | { kind: "device-code"; userCode: string; verificationUri: string; expiresAt: string | null; auto?: true }
  | { kind: "api-key"; label: string; helpUrl: string | null }
  | { kind: "credentials"; fields: Array<{ name: string; label: string; secret: boolean }> }
  | { kind: "terminal"; output: string; url: string | null }
  | { kind: "progress"; message: string }
  | { kind: "done"; account: string | null }
  | { kind: "error"; message: string };
export type ProviderAuthStatus = "starting" | "waiting" | "verifying" | "signed-in" | "failed" | "cancelled";
export type ProviderAuthMethod = { id: string; name: string; type: "agent" | "terminal" | "credentials" };
export type ProviderAuthSession = {
  id: string;
  provider: string;
  /** The T3 provider instance (account) being signed in. Older gateways leave it out. */
  instanceId?: string;
  status: ProviderAuthStatus;
  step: ProviderAuthStep | null;
  error: string | null;
  methods?: ProviderAuthMethod[];
  updatedAt: number;
};
export type ProviderCliFallback = { provider: string; install: string | null; signIn: string | null; note: string };
/** `reason: "provider"`: T3 can sign in, just not to this provider or account, so the manual steps show. */
export type AuthStart = { supported: true; session: ProviderAuthSession } | { supported: false; fallback: ProviderCliFallback; reason?: "provider"; message?: string };
export type AuthStartOptions = { instanceId?: string; methodId?: string; method?: string };
/** Whether this page runs on T3's own machine, so a provider's localhost callback can reach it. */
export function browserIsLocal(hostname: string = typeof location === "object" ? location.hostname : ""): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return host === "localhost" || host.endsWith(".localhost") || host === "::1" || /^127(?:\.\d{1,3}){3}$/.test(host);
}
export type InstallableProvider = { provider: string; label: string; installed: boolean; signedIn: boolean; authMethods: string[] };
export type ProviderUsageLimit = { instanceId: string; label: string; window: string; used: number | null; limit: number | null; fraction: number | null; resetsAt: string | null; resetCredits: number };
export type GuestShareLink = { id: string; threadId: string; url: string; mode: "read-only" | "moderated"; expiresAt: string | null };
export type WorkflowStep = { id: string; title: string; status: string; hook: string | null };
export type WorkflowView = { id: string; title: string; status: string; progress: number | null; steps: WorkflowStep[] };
export type SpeechTuning = { vocabulary: string[]; acceleration: number; postPrompt: string };
export type HostResources = { cpuPercent: number | null; memoryUsedBytes: number | null; memoryTotalBytes: number | null; diskFreeBytes: number | null; load: number | null };
export type AgentMcpImportPlan = { key: string; agent: string; originalName: string; name: string; transport: "stdio" | "http"; command?: string; args?: string[]; url?: string; valuesToEnter: string[]; envReferences: string[]; warnings: string[] };
export type AgentSession = { id: string; agent: string; title: string; workspaceRoot: string | null; messageCount: number; updatedAt: string | null };
export type AcpRegistryProvider = { id: string; name: string; description: string; enabled: boolean; installed: boolean };
/**
 * What to import from one category of one Bot: `all` minus a few keys, or `only` the listed ones (an empty
 * `include` keeps nothing). Keys are opaque and only ever name an entry the preview showed.
 */
export type ImportCategorySelection = { mode: "all"; exclude: string[] } | { mode: "only"; include: string[] };
export type ImportBotSelection = { botKey: string; skills?: ImportCategorySelection; memory?: ImportCategorySelection };
/** A memory row: a bounded, text-only fragment of the file, and how big the whole file is. */
export type PreviewMemory = { key: string; /** Every key a row groups: identical copies Hermes keeps in two places. */ keys?: string[]; name: string; preview: string; truncated: boolean; bytes: number };
/** A skill row: what it is called and how many files come beside its `SKILL.md`. Its text never reaches here. */
export type PreviewSkill = { key: string; name: string; description: string; supportFileCount: number; files?: Array<{ path: string }> };
export type ImportSkipReason = "link" | "outside" | "too-large" | "unsupported" | "limit" | "unreadable" | "secret";
export type ImportSkip = { path: string; reason: ImportSkipReason };
export type ImportedBotDraft = {
  key: string;
  name: string;
  /** Cut to what the dialog can show; the whole soul is written by the import, from disk. */
  instructions: string;
  instructionsTruncated?: boolean;
  memory: PreviewMemory[];
  skills: PreviewSkill[];
  /** Support files that come along with this Bot's skills (references, scripts…). */
  skillFiles?: number;
  color: string | null;
  skipped: ImportSkip[];
  skippedTruncated?: boolean;
  skippedMemory: number;
  skippedSkills: number;
  skippedSkillFiles?: number;
  /** Parts of this Bot the import budget kept from the preview: it can be read alone. */
  incomplete?: { bot?: boolean; skills?: boolean; memory?: boolean };
};
export type WorkspaceSource = "openclaw" | "hermes";
export type WorkspacePreview = {
  source: WorkspaceSource; root: string; bots: ImportedBotDraft[]; skipped: ImportSkip[]; skippedTruncated?: boolean;
  /** Set when the answer reached the cap on memory preview text: later rows carry an empty fragment. */
  previewCapReached?: boolean;
};
export type ImportedBotResult = {
  key: string;
  slug: string;
  name: string;
  instructions: boolean;
  memory: number;
  skills: number;
  /** Support files that came with this Bot's skills, and how many of them were left out. */
  skillFiles?: number;
  skippedMemory: number;
  skippedSkills: number;
  skippedSkillFiles?: number;
  skipped: ImportSkip[];
  skippedTruncated?: boolean;
  /** Entries left out on purpose, apart from what the import couldn't read. */
  excludedSkills?: number;
  excludedMemory?: number;
};
export type NotImportedBotResult = { key: string; name: string; reason: "limit" | "link" | "empty" | "not-found" | "nothing-selected"; skipped: ImportSkip[]; skippedTruncated?: boolean };
export type FailedBotResult = { key: string; name: string; slug?: string; error: string };
export type WorkspaceImportResult = {
  imported: ImportedBotResult[];
  notImported: NotImportedBotResult[];
  failed: FailedBotResult[];
  skipped: ImportSkip[];
  skippedTruncated?: boolean;
};
type Maybe<K extends string, T> = { supported: boolean } & { [key in K]: T | null };

// ---------- calls ----------

export const t3Extensions = {
  installable: () => tracked("providerInstall", () => extensionRequest<Maybe<"providers", InstallableProvider[]>>("/api/t3/providers/install")),
  install: (provider: string) => tracked("providerInstall", () => extensionRequest<{ supported: boolean; install?: { id: string; status: string; message: string | null }; fallback?: ProviderCliFallback }>("/api/t3/providers/install", json("POST", { provider }))),
  /** A missing provider or account at T3 (`reason: "provider"`) says nothing about T3 having sign-in. */
  authStart: async (provider: string, options: AuthStartOptions | string = {}) => {
    const { instanceId, methodId, method } = typeof options === "string" ? { method: options } as AuthStartOptions : options;
    const send = () => extensionRequest<AuthStart>("/api/t3/providers/auth/start", json("POST", {
      provider, ...(instanceId ? { instanceId } : {}), ...(methodId ? { methodId } : {}), ...(method ? { method } : {}), local: browserIsLocal(),
    }));
    const answer = await send().catch((error: unknown) => {
      if (error instanceof ExtensionError && error.unsupported) noteFeature("providerAuth", "unsupported");
      throw error;
    });
    if (!("reason" in answer) || answer.reason !== "provider") noteFeature("providerAuth", answer.supported ? "supported" : "unsupported");
    return answer;
  },
  authGet: (id: string) => extensionRequest<{ session: ProviderAuthSession }>(`/api/t3/providers/auth/${encodeURIComponent(id)}`),
  /** A key, code or terminal line (`string`), or named credential values. */
  authRespond: (id: string, answer: string | Record<string, string>) => extensionRequest<{ session: ProviderAuthSession }>(`/api/t3/providers/auth/${encodeURIComponent(id)}/respond`, json("POST", typeof answer === "string" ? { value: answer } : { values: answer })),
  /** Accept (or decline) T3's browser step before the sign-in page opens. */
  authConsent: (id: string, action: "accept" | "decline" = "accept") => extensionRequest<{ session: ProviderAuthSession }>(`/api/t3/providers/auth/${encodeURIComponent(id)}/respond`, json("POST", { action })),
  /** `interactionId`: the step the paste was for, so the gateway refuses (409) a paste for a step T3 has replaced. */
  authComplete: (id: string, callbackUrl?: string, interactionId?: string) => extensionRequest<{ session: ProviderAuthSession }>(`/api/t3/providers/auth/${encodeURIComponent(id)}/complete`, json("POST", { ...(callbackUrl ? { callbackUrl } : {}), ...(interactionId ? { interactionId } : {}) })),
  authCancel: (id: string) => extensionRequest<{ session: ProviderAuthSession }>(`/api/t3/providers/auth/${encodeURIComponent(id)}/cancel`, json("POST", {})),
  mcpGateway: () => tracked("mcpGateway", () => extensionRequest<{ supported: boolean; enabled: boolean }>("/api/t3/mcp-gateway")),
  setMcpGateway: (enabled: boolean) => extensionRequest<{ enabled: boolean }>("/api/t3/mcp-gateway", json("PUT", { enabled })),
  checkRoutineAdvanced: (value: unknown) => extensionRequest<{ value: unknown; errors: string[] }>("/api/t3/routines/advanced/check", json("POST", value)),
  acpRegistry: () => tracked("acpRegistry", () => extensionRequest<Maybe<"providers", AcpRegistryProvider[]>>("/api/t3/acp-registry")),
  setAcpProvider: (id: string, enabled: boolean) => extensionRequest<{ id: string; enabled: boolean }>(`/api/t3/acp-registry/${encodeURIComponent(id)}`, json("PUT", { enabled })),
  usageLimits: () => tracked("providerUsageLimits", () => extensionRequest<Maybe<"limits", ProviderUsageLimit[]>>("/api/t3/usage-limits")),
  consumeResetCredit: (instanceId: string) => tracked("consumeResetCredit", () => extensionRequest<{ consumed: boolean }>(`/api/t3/usage-limits/${encodeURIComponent(instanceId)}/reset-credit`, json("POST", {}))),
  mcpApp: (action: "call-tool" | "read-resource" | "update-model-context", input: Record<string, unknown>) =>
    tracked("mcpApps", () => extensionRequest<{ result: unknown }>(`/api/t3/mcp-apps/${action}`, json("POST", input))),
  guestShares: (threadId: string) => tracked("guestShare", () => extensionRequest<Maybe<"links", GuestShareLink[]>>(`/api/t3/guest-shares?threadId=${encodeURIComponent(threadId)}`)),
  createGuestShare: (threadId: string, mode: "read-only" | "moderated") => tracked("guestShare", () => extensionRequest<{ link: GuestShareLink }>("/api/t3/guest-shares", json("POST", { threadId, mode, hours: 24 }))),
  revokeGuestShare: (id: string) => extensionRequest<{ revoked: boolean }>(`/api/t3/guest-shares/${encodeURIComponent(id)}`, { method: "DELETE" }),
  workflows: (threadId?: string) => tracked("workflows", () => extensionRequest<Maybe<"workflows", WorkflowView[]>>(`/api/t3/workflows${threadId ? `?threadId=${encodeURIComponent(threadId)}` : ""}`)),
  speechTuning: () => tracked("speechTuning", () => extensionRequest<Maybe<"tuning", SpeechTuning>>("/api/t3/speech-tuning")),
  setSpeechTuning: (tuning: SpeechTuning) => extensionRequest<{ tuning: SpeechTuning }>("/api/t3/speech-tuning", json("PUT", tuning)),
  snooze: (threadId: string, until: string | null) => tracked("threadSnooze", () => extensionRequest<{ snoozed: boolean }>(`/api/t3/threads/${encodeURIComponent(threadId)}/snooze`, json("POST", { until }))),
  setTags: (threadId: string, tags: string[]) => tracked("threadTags", () => extensionRequest<{ tags: string[] }>(`/api/t3/threads/${encodeURIComponent(threadId)}/tags`, json("PUT", { tags }))),
  hostResources: () => tracked("hostResources", () => extensionRequest<Maybe<"resources", HostResources>>("/api/t3/host-resources")),
  // importers
  agentMcpServers: () => tracked("agentMcpServers", () => extensionRequest<Maybe<"servers", AgentMcpImportPlan[]>>("/api/import/agent-mcp-servers")),
  importAgentMcpServers: (items: Array<{ key: string; values: Record<string, string> }>) => tracked("agentMcpServers", () => extensionRequest<{ supported?: boolean; saved?: string[] }>("/api/import/agent-mcp-servers", json("POST", { items }))),
  agentSessions: () => tracked("agentSessions", () => extensionRequest<Maybe<"sessions", AgentSession[]>>("/api/import/agent-sessions")),
  importAgentSessions: (ids: string[]) => tracked("agentSessions", () => extensionRequest<{ supported?: boolean; bots?: Array<{ id: string; threadId: string; slug: string }> }>("/api/import/agent-sessions", json("POST", { ids }))),
  /** `keys` re-examines only those Bots with the whole budget ("Load this Bot's content"); absent reads them all. */
  previewWorkspace: (source: WorkspaceSource, root?: string, keys?: string[]) => extensionRequest<{ preview: WorkspacePreview }>("/api/import/workspace/preview", json("POST", { source, ...(root ? { root } : {}), ...(keys ? { keys } : {}) })),
  importWorkspace: (source: WorkspaceSource, keys: string[], root?: string, selections?: ImportBotSelection[]) => extensionRequest<WorkspaceImportResult>("/api/import/workspace", json("POST", { source, keys, ...(root ? { root } : {}), ...(selections?.length ? { selections } : {}) })),
};

/** Follow a provider sign-in: the gateway's SSE relay where the browser has EventSource, else polling. */
export function watchProviderAuth(id: string, onSession: (session: ProviderAuthSession) => void, pollMs = 2000): () => void {
  let stopped = false;
  const finished = (session: ProviderAuthSession) => session.status === "signed-in" || session.status === "failed" || session.status === "cancelled";
  if (typeof EventSource === "function") {
    const source = new EventSource(`/api/t3/providers/auth/${encodeURIComponent(id)}/events`);
    source.addEventListener("auth", (event) => {
      try {
        const session = JSON.parse((event as MessageEvent<string>).data) as ProviderAuthSession;
        onSession(session);
        if (finished(session)) source.close();
      } catch { /* a malformed frame */ }
    });
    return () => { stopped = true; source.close(); };
  }
  const tick = async () => {
    if (stopped) return;
    try {
      const { session } = await t3Extensions.authGet(id);
      onSession(session);
      if (finished(session)) return;
    } catch { return; }
    setTimeout(() => void tick(), pollMs);
  };
  void tick();
  return () => { stopped = true; };
}
