// T3 Code's MCP servers through the gateway (/api/mcp, docs/mcp.md). A secret only ever comes back as
// `{ stored }`; the app sends a new one as `{ secret }` and `{ stored: true }` to keep it.
import type { Bot, TurnItem } from "./types";
import { safeMcpIcon } from "../../../shared/mcp-icon.mts";
import { readSignInComplete, readSignInStart } from "../../../shared/mcp-sign-in.mts";

export { safeMcpIcon };

export type McpValue = string | { stored: boolean };
export type McpValueInput = string | { secret: string } | { stored: true };
export type McpServer = {
  enabled: boolean;
  command?: string; args?: string[]; env?: Record<string, McpValue>;
  url?: string; headers?: Record<string, McpValue>; oauth?: { clientId: string; clientSecret?: McpValue };
};
export type McpServerInput = {
  enabled?: boolean;
  command?: string; args?: string[]; env?: Record<string, McpValueInput>;
  url?: string; headers?: Record<string, McpValueInput>; oauth?: { clientId: string; clientSecret?: McpValueInput };
};
/**
 * One server as T3's Labs MCP Gateway lists it. `signIn` and `unavailable` are T3's; `signedIn`, `signedInAt` and
 * `signInRequired` are an older T3's. `icon` is an image data URL, already checked by the gateway.
 */
export type McpGatewayEntry = {
  name: string; signIn?: "signed-in" | "signed-out" | "no-sign-in" | "unreachable"; unavailable?: string; icon?: string;
  signedIn?: boolean; signedInAt?: string; signInRequired?: boolean;
};
export type McpGateway = { supported: boolean; enabled?: boolean; projectId?: string; servers: McpGatewayEntry[] };
export type McpList = {
  supported: boolean;
  servers: Record<string, McpServer>;
  projects: Record<string, Record<string, McpServer>>;
  /** Each server's icon T3's gateway list carried, by name. */
  icons?: Record<string, string>;
  gateway?: McpGateway | null;
};
export type McpEffective = { name: string; enabled: boolean };
export type McpSyncResult = { results: Array<{ environmentId: string; label: string; synced: string[]; needsSecrets: string[]; error?: string }> };
/** A staged handshake before saving. `auth-required` is reachable but needs its sign-in, not a failure. */
export type McpVerify = {
  supported: boolean; skipped: boolean; status: "ok" | "auth-required" | "skipped";
  transport: "stdio" | "http" | "none"; toolCount: number; protocolVersion?: string; withheld?: string[]; message?: string;
};

async function req<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(path, { ...init, headers: init.body ? { "content-type": "application/json" } : undefined });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(typeof body?.error === "string" ? body.error : `HTTP ${res.status}`), { status: res.status });
  if (init.method === "PUT" || init.method === "DELETE") changed();
  return body as T;
}

// Every mounted list and sign-in card re-reads after a change made anywhere in the app.
const listeners = new Set<() => void>();
export function onMcpChange(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; }
/** Also called for the gateway's `mcp` event, so a change on another device shows here too. */
export const notifyMcpChange = () => listeners.forEach((listener) => listener());
const changed = notifyMcpChange;
const name = (value: string) => encodeURIComponent(value);
const envQuery = (environmentId?: string) => (environmentId && environmentId !== "local" ? `?environmentId=${encodeURIComponent(environmentId)}` : "");
const gatewayQuery = (environmentId?: string, projectId?: string) => {
  const params = new URLSearchParams();
  if (environmentId && environmentId !== "local") params.set("environmentId", environmentId);
  if (projectId) params.set("projectId", projectId);
  const qs = params.toString();
  return qs ? `?${qs}` : "";
};
export const mcpApi = {
  list: (environmentId?: string) => req<McpList>(`/api/mcp${envQuery(environmentId)}`),
  save: (server: string, input: McpServerInput, environmentId?: string) => req<{ servers: Record<string, McpServer> }>(`/api/mcp/servers/${name(server)}${envQuery(environmentId)}`, { method: "PUT", body: JSON.stringify(input) }),
  /** Initialize + tools/list against the edited copy; nothing is saved. */
  verify: (server: string, input: McpServerInput, projectId?: string, environmentId?: string) => req<McpVerify>(`/api/mcp/verify${envQuery(environmentId)}`, { method: "POST", body: JSON.stringify({ name: server, ...(projectId ? { projectId } : {}), input }) }),
  remove: (server: string, environmentId?: string) => req<{ servers: Record<string, McpServer> }>(`/api/mcp/servers/${name(server)}${envQuery(environmentId)}`, { method: "DELETE" }),
  saveForBot: (projectId: string, server: string, input: McpServerInput, environmentId?: string) => req<{ servers: Record<string, McpServer> }>(`/api/mcp/projects/${name(projectId)}/servers/${name(server)}${envQuery(environmentId)}`, { method: "PUT", body: JSON.stringify(input) }),
  inherit: (projectId: string, server: string, environmentId?: string) => req<{ servers: Record<string, McpServer> }>(`/api/mcp/projects/${name(projectId)}/servers/${name(server)}${envQuery(environmentId)}`, { method: "DELETE" }),
  /** What T3 gives the Bot's sessions (`tools.list`); null on a T3 Code that can't say. */
  effective: (projectId: string, environmentId?: string) => req<{ servers: McpEffective[] | null }>(`/api/mcp/projects/${name(projectId)}/effective${envQuery(environmentId)}`),
  /** Another machine's servers: direct + writable when paired, else read-only through T3's link. */
  machine: (environmentId: string) => req<{ supported: boolean; writable?: boolean; servers: Record<string, McpServer>; icons?: Record<string, string>; gateway?: McpList["gateway"] }>(`/api/mcp/machines/${name(environmentId)}`),
  /** Sync global MCP definitions across all online directly paired machines. */
  sync: (input: { names?: string[]; sourceEnvironmentId?: string; targetEnvironmentIds?: string[] } = {}) =>
    req<McpSyncResult>("/api/mcp/sync", { method: "POST", body: JSON.stringify(input) }),
  gateway: (environmentId?: string, projectId?: string) => req<McpGateway>(`/api/mcp/gateway${gatewayQuery(environmentId, projectId)}`),
  /** Each server's icon by name: T3's, else one Threebot's gateway found from the server's address. */
  icons: (environmentId?: string) => req<{ icons: Record<string, string> }>(`/api/mcp/icons${envQuery(environmentId)}`),
  gatewaySignInStart: (server: string, environmentId?: string, projectId?: string) =>
    req(`/api/mcp/gateway/start${envQuery(environmentId)}`, { method: "POST", body: JSON.stringify({ name: server, ...(projectId ? { projectId } : {}) }) }).then(readSignInStart),
  gatewaySignInComplete: (server: string, callbackUrl: string, environmentId?: string, projectId?: string) =>
    req(`/api/mcp/gateway/complete${envQuery(environmentId)}`, { method: "POST", body: JSON.stringify({ name: server, callbackUrl, ...(projectId ? { projectId } : {}) }) }).then(readSignInComplete),
  gatewaySignOut: (server: string, environmentId?: string, projectId?: string) =>
    req<{ signedOut: boolean }>(`/api/mcp/gateway/sign-out${envQuery(environmentId)}`, { method: "POST", body: JSON.stringify({ name: server, ...(projectId ? { projectId } : {}) }) }),
  signInStart: (notice: McpSignInNotice) => req(`/api/mcp/sign-in/start${envQuery(notice.environmentId)}`, { method: "POST", body: JSON.stringify(signInTarget(notice)) }).then(readSignInStart),
  /** Whether the agent already finished the sign-in on its own page (a browser on the agent's machine). */
  signInCheck: (notice: McpSignInNotice) => req<{ signedIn: boolean }>(`/api/mcp/sign-in/check${envQuery(notice.environmentId)}`, { method: "POST", body: JSON.stringify(signInTarget(notice)) }),
  signInComplete: (notice: McpSignInNotice, callbackUrl: string) => req(`/api/mcp/sign-in/complete${envQuery(notice.environmentId)}`, { method: "POST", body: JSON.stringify({ ...signInTarget(notice), callbackUrl }) }).then(readSignInComplete),
};

/**
 * Where T3's Labs MCP Gateway stands on a server: it holds a sign-in, it wants one, or (null) it has
 * nothing to do with the server, which covers a T3 without the gateway and a server that needs no sign-in.
 */
export function gatewaySignIn(list: Pick<McpList, "gateway"> | null | undefined, server: string): "signed-in" | "signed-out" | null {
  if (!list?.gateway?.supported) return null;
  const entry = list.gateway.servers.find((candidate) => candidate.name === server);
  if (!entry) return null;
  const signIn = entry.signIn ?? (entry.signedIn === true || (typeof entry.signedInAt === "string" && entry.signedInAt !== "") ? "signed-in"
    : entry.signInRequired === false ? "no-sign-in" : "signed-out");
  // A sign-in T3 holds can always be signed out of, even for a server switched off or with the Labs setting off.
  if (signIn === "signed-in") return "signed-in";
  // As T3's own Settings: a sign-in only for a server the gateway can serve.
  return signIn === "signed-out" && entry.unavailable === undefined ? "signed-out" : null;
}

// Icons by machine, read once and again after any MCP change: rows and sign-in cards share one request.
const iconRequests = new Map<string, Promise<Record<string, string>>>();
const iconListeners = new Set<(environmentId: string) => void>();
/** Machines whose slow answer was already read again since the last MCP change: once, not a poll. */
const iconRetried = new Set<string>();
onMcpChange(() => { iconRequests.clear(); iconRetried.clear(); });
/** Called when a machine's icons are worth reading again (`loadMcpIcons` has a newer answer). */
export function onMcpIconsStale(listener: (environmentId: string) => void) { iconListeners.add(listener); return () => { iconListeners.delete(listener); }; }
/** An answer slower than this stopped waiting for some icons, which the gateway goes on looking up. */
const SLOW_ICONS_MS = 2500;
/** When to ask again after a slow answer, for the icons found since. */
export const ICONS_RETRY_MS = 5000;
/** Each MCP server's icon on a machine (this one without `environmentId`), checked again here; `{}` when none answer. */
export function loadMcpIcons(environmentId?: string): Promise<Record<string, string>> {
  const key = environmentId ?? "local";
  let request = iconRequests.get(key);
  if (!request) {
    const started = Date.now();
    const current: Promise<Record<string, string>> = mcpApi.icons(environmentId).then(({ icons }) => {
      // Once, a few seconds on, the icons the gateway was still looking up are there.
      if (Date.now() - started > SLOW_ICONS_MS && !iconRetried.has(key)) setTimeout(() => {
        if (iconRequests.get(key) !== current) return;
        iconRetried.add(key);
        iconRequests.delete(key);
        iconListeners.forEach((listener) => listener(key));
      }, ICONS_RETRY_MS);
      return Object.fromEntries(Object.entries(icons ?? {}).flatMap(([server, icon]) => {
        const safe = safeMcpIcon(icon);
        return safe ? [[server, safe]] : [];
      }));
    }, () => {
      if (iconRequests.get(key) === current) iconRequests.delete(key);
      return {};
    });
    request = current;
    iconRequests.set(key, request);
  }
  return request;
}

/**
 * The Bots with a T3 project on one machine, and that project. `environmentId` undefined is this machine,
 * which T3 names `localId` once it has answered. A Bot's per-project MCP switches live in the T3 of the
 * machine that runs it, so a machine's list only ever names the Bots it hosts.
 */
export function botsOnMachine<B extends Pick<Bot, "projectId" | "environmentId" | "activeEnvironmentId" | "placements">>(bots: B[], environmentId: string | undefined, localId?: string | null): { bot: B; projectId: string }[] {
  return bots.flatMap((bot) => {
    const active = bot.activeEnvironmentId ?? bot.environmentId;
    const activeHere = !active || active === "local" || active === localId;
    const placement = environmentId ? bot.placements?.[environmentId] : bot.placements?.local ?? (localId ? bot.placements?.[localId] : undefined);
    const projectId = placement?.projectId ?? ((environmentId ? active === environmentId : activeHere) ? bot.projectId : null);
    return projectId ? [{ bot, projectId }] : [];
  });
}

/** What a row shows for a server: its command line or URL, never a secret. */
export function serverSummary(server: McpServer) {
  return server.command !== undefined ? [server.command, ...(server.args ?? [])].join(" ") : server.url ?? "";
}

/** A server sent back as it is, its secrets kept, with `enabled` changed (a Bot's own server has no switch-only entry). */
export function asInput(server: McpServer, enabled = server.enabled): McpServerInput {
  const keep = (values: Record<string, McpValue> = {}) => Object.fromEntries(Object.entries(values).flatMap(([key, value]): [string, McpValueInput][] =>
    typeof value === "string" ? [[key, value]] : value.stored ? [[key, { stored: true }]] : []));
  if (server.command !== undefined) return { enabled, command: server.command, args: server.args ?? [], env: keep(server.env) };
  return { enabled, url: server.url, headers: keep(server.headers),
    ...(server.oauth ? { oauth: { clientId: server.oauth.clientId, ...(typeof server.oauth.clientSecret === "object" && server.oauth.clientSecret.stored ? { clientSecret: { stored: true } as const } : {}) } } : {}) };
}

/** A server copied from another machine: its definition, with every secret left for the user to enter here. */
export function withoutSecrets(server: McpServer): McpServer {
  const blank = (values?: Record<string, McpValue>) => values && Object.fromEntries(Object.entries(values).map(([key, value]) => [key, typeof value === "string" ? value : { stored: false }]));
  return { ...server, env: blank(server.env), headers: blank(server.headers),
    ...(server.oauth ? { oauth: { clientId: server.oauth.clientId, ...(server.oauth.clientSecret !== undefined ? { clientSecret: { stored: false } } : {}) } } : {}) };
}

/** T3's notice that an agent session needs a server signed in (Claude, Codex): `system_notice` with `mcpSignIn`. */
export type McpSignInNotice = { threadId: string; environmentId?: string; providerThreadId: string; server: string; at: string; itemId: string };
const signInTarget = ({ threadId, providerThreadId, server }: McpSignInNotice) => ({ threadId, providerThreadId, server });

export function signInNotice(item: TurnItem, environmentId?: string): McpSignInNotice | null {
  const server = item.type === "system_notice" ? item.mcpSignIn?.server : undefined;
  if (typeof server !== "string" || !server || typeof item.providerThreadId !== "string" || !item.providerThreadId) return null;
  return { threadId: item.threadId, providerThreadId: item.providerThreadId, server, at: item.startedAt ?? item.updatedAt, itemId: item.id, ...(environmentId ? { environmentId } : {}) };
}

/** The latest sign-in notice per server in a thread, skipping ones signed in since. */
export function signInNotices(items: TurnItem[], target?: { threadId: string; environmentId?: string }): McpSignInNotice[] {
  const latest = new Map<string, McpSignInNotice>();
  for (const item of items) {
    if (target && item.threadId !== target.threadId) continue;
    const notice = signInNotice(item, target?.environmentId);
    if (!notice) continue;
    const previous = latest.get(notice.server);
    if (!previous || previous.at < notice.at) latest.set(notice.server, notice);
  }
  return [...latest.values()].filter((notice) => !signedInSince(notice));
}

// Signed in after a notice: kept on this device (as the notice's own time, so clocks don't matter) so a done notice
// doesn't ask again. T3 raises a new, later notice if it needs one.
const SIGNED_IN = "threebot.mcpSignedIn";
function signedInMap(): Record<string, string> {
  try { return JSON.parse(localStorage.getItem(SIGNED_IN) ?? "{}") ?? {}; } catch { return {}; }
}
const signInKey = (notice: McpSignInNotice) => JSON.stringify([notice.environmentId ?? "local", notice.threadId, notice.providerThreadId, notice.server]);
export function signedInSince(notice: McpSignInNotice) {
  const map = signedInMap();
  // Only legacy local notices had a marker without an environment and provider thread.
  const at = map[signInKey(notice)] ?? (!notice.environmentId && map[`${notice.threadId}\n${notice.server}`]);
  return typeof at === "string" && at >= notice.at;
}
export function markSignedIn(notice: McpSignInNotice) {
  if (signedInSince(notice)) return;
  try { localStorage.setItem(SIGNED_IN, JSON.stringify({ ...signedInMap(), [signInKey(notice)]: notice.at })); } catch { /* private mode: it asks again */ }
  changed();
}
