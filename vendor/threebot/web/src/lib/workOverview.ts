import { sameConversation, type Conversation, type PendingDraft } from "../../../shared/reviewed-actions.mts";
import { routineOwner, type RoutineRecord } from "./routineAlerts.ts";
import { threadGroupOf, type ThreadGroupMachines, type ThreadPlace } from "./threadGroups.ts";
import type { Bot, Machine, ScheduledTask, Subagent, ThreadGroup, ThreadShell } from "./types.ts";

export const WORK_DAY = 24 * 60 * 60 * 1_000;

const active = new Set(["pending", "preparing", "queued", "starting", "running", "waiting"]);
/** A run that was interrupted, cancelled or rolled back stopped before it finished: neither Completed nor Failed. */
const terminal: Record<string, "Completed" | "Failed" | "Stopped" | undefined> = {
  completed: "Completed", failed: "Failed", cancelled: "Stopped", interrupted: "Stopped", rolled_back: "Stopped",
};

export type RoutineOrigin = { taskId: string; runId: string };

/** The machine a Bot works on, when it isn't this one. */
const remoteEnvironment = (bot: Pick<Bot, "environmentId" | "activeEnvironmentId">) => {
  const environmentId = bot.activeEnvironmentId ?? bot.environmentId;
  return environmentId && environmentId !== "local" ? environmentId : undefined;
};

/**
 * Each Bot's main thread is a root. A directly paired machine's shells are stored under machine-scoped
 * keys, so a Bot working there is registered under that key too (as botMainThreadKey and botGroups read it).
 */
export function workRoots(bots: Bot[], tasks: ScheduledTask[], records: Record<string, RoutineRecord>, environmentKey?: (environmentId: string, threadId: string) => string) {
  const roots = new Map<string, Bot>();
  const unbound = new Map<string, Bot>();
  const routineProjects = new Set<string>();
  for (const task of tasks) {
    const owner = routineOwner(task, bots, records);
    if (owner.kind !== "bot") continue;
    if (task.threadId && task.threadMode !== "new_thread") roots.set(task.threadId, owner.bot);
    else {
      unbound.set(task.id, owner.bot);
      routineProjects.add(task.projectId);
    }
  }
  for (const bot of bots) {
    if (!bot.mainThreadId) continue;
    roots.set(bot.mainThreadId, bot);
    const environmentId = remoteEnvironment(bot);
    if (environmentId && environmentKey) roots.set(environmentKey(environmentId, bot.mainThreadId), bot);
  }
  return { roots, unbound, routineProjects };
}

export type WorkAncestry = {
  threads: Record<string, ThreadShell>;
  environmentKey: (environmentId: string, threadId: string) => string;
  delegates: ReadonlyMap<string, string>;
};

/** Follow the nearest owner across local families and explicit machine links. */
function findWorkAncestor<T>(id: string, { threads, environmentKey, delegates }: WorkAncestry, find: (id: string) => T | undefined): T | undefined {
  const seen = new Set<string>();
  let next: string | undefined = id;
  while (next && !seen.has(next)) {
    const match = find(next);
    if (match) return match;
    seen.add(next);
    const thread: ThreadShell | undefined = threads[next];
    const delegate: ThreadShell["delegatedFrom"] = thread?.delegatedFrom;
    const parent: string | null | undefined = thread?.lineage?.parentThreadId;
    const remoteParent = delegates.get(next);
    if (delegate) next = environmentKey(delegate.environmentId, delegate.threadId);
    else if (remoteParent) next = remoteParent;
    else if (parent && threads[parent]) next = parent;
    else {
      if (parent && !seen.has(parent)) {
        const match = find(parent);
        if (match) return match;
      }
      next = thread?.lineage?.rootThreadId;
    }
  }
}

/** Each Bot's T3 thread group: its main thread's, on a machine with Thread groups on. */
export type BotGroups = { machines: ThreadGroupMachines; owners: ReadonlyMap<string, Bot> };

/**
 * T3 puts a Bot's main thread and the threads it launches in one group, across projects and machines.
 * A group that two Bots' main threads share (someone grouped them by hand) belongs to neither.
 */
export function botGroups(bots: Bot[], ancestry: WorkAncestry, machines: ThreadGroupMachines): BotGroups {
  const owners = new Map<string, Bot | null>();
  for (const bot of bots) {
    if (!bot.mainThreadId) continue;
    const environmentId = bot.activeEnvironmentId ?? bot.environmentId;
    const key = environmentId && environmentId !== "local" ? ancestry.environmentKey(environmentId, bot.mainThreadId) : bot.mainThreadId;
    const group = threadGroupOf(ancestry.threads[key], machines);
    if (group) owners.set(group.id, owners.has(group.id) && owners.get(group.id) !== bot ? null : bot);
  }
  for (const [id, bot] of owners) if (!bot) owners.delete(id);
  return { machines, owners: owners as Map<string, Bot> };
}

/**
 * The Bot a thread works for. Its family and machine links decide first; only a thread with no owner
 * there joins the Bot whose group it (or an ancestor) is in. So a group never takes a thread, least of all
 * another Bot's main thread, from the Bot whose conversation started it.
 */
export function workOwner(id: string, ancestry: WorkAncestry, roots: Map<string, Bot>, groups?: BotGroups) {
  const owner = findWorkAncestor(id, ancestry, (key) => roots.get(key));
  if (owner || !groups?.owners.size) return owner;
  return findWorkAncestor(id, ancestry, (key) => {
    const group = threadGroupOf(ancestry.threads[key], groups.machines);
    return group ? groups.owners.get(group.id) : undefined;
  });
}

/**
 * When the row's run started and, once it is over, when it ended. Either is null when T3 didn't say
 * (older shells omit a run's start). `endedAt` is null while the run is still going.
 */
export type WorkTiming = { startedAt: string | null; endedAt: string | null };

export type WorkState = (
  | { group: "needs"; status: "Needs you"; request: { kind: "inline"; id: string } | { kind: "linked" } | { kind: "draft"; state: PendingDraft["state"] }; at: string }
  /** A run that failed or hit an error since the user last opened the thread, within the last day. */
  | { group: "needs"; status: "Failed"; request: null; at: string }
  | { group: "working"; status: "Working"; at: string | null }
  /** Stopped: the run was interrupted, cancelled or rolled back before it finished. */
  | { group: "done"; status: "Completed" | "Failed" | "Stopped"; at: string }
) & WorkTiming;

/** Every status a Work row or an idle Bot can show. */
export type WorkStatus = WorkState["status"] | "Idle";

const validTime = (value: string | null | undefined): value is string => !!value && Number.isFinite(Date.parse(value));

/** A start is only kept when it is a real time no later than the end, so a range never runs backwards. */
const runStart = (startedAt: string | null | undefined, endedAt?: string | null) =>
  validTime(startedAt) && (!validTime(endedAt) || Date.parse(startedAt) <= Date.parse(endedAt)) ? startedAt : null;

export type WorkRow = {
  /** The thread's key, or `draft:<id>` for a draft, which opens its Bot's chat. */
  id: string;
  /** The thread's title, or who a draft goes to. */
  title: string; bot: Bot; inApp: boolean;
  /** Its T3 thread group, while its machine has Thread groups on. */
  threadGroup?: ThreadGroup | null;
  place?: ThreadPlace;
} & WorkState;

export function workState(thread: ThreadShell | undefined, agent?: Subagent, now = Date.now()): WorkState | undefined {
  const request = thread?.pendingRuntimeRequest;
  // Native subagents can have a chat shell without a run. Their parent records the outcome.
  const shellStatus = thread?.activityRunStatus ?? thread?.status;
  if (request && !thread.archivedAt) {
    // A request usually waits inside a run that is still going: its start says how long it has been at it.
    const startedAt = shellStatus && active.has(shellStatus) ? runStart(thread.activityRunStartedAt ?? thread.latestRunStartedAt) : null;
    return { group: "needs", status: "Needs you", request: { kind: "inline", id: request.id }, at: thread.updatedAt, startedAt, endedAt: null };
  }

  const shellAt = shellStatus && active.has(shellStatus) ? thread?.activityRunStartedAt ?? thread?.latestRunStartedAt ?? thread?.latestRunRequestedAt
    : thread?.latestRunCompletedAt ?? thread?.latestRunStartedAt ?? thread?.latestRunRequestedAt;
  const newerAgent = agent && !agent.remoteChild && thread && agent.updatedAt > (shellAt ?? thread.updatedAt);
  const ownRun = thread && !newerAgent && (thread.latestRunId || thread.activeRunId || (thread.activityRunStatus ?? thread.status) !== "idle");
  const status = ownRun ? shellStatus : agent?.status;
  if (!status || (!ownRun && agent?.remoteChild?.stoppedThere && active.has(status))) return;
  if (!thread?.archivedAt && (active.has(status) || (ownRun && thread.activeRunId))) {
    // A request time includes the wait in the queue, so it orders the row (as the last message does) but
    // is never shown as the start or counted in the run's time.
    const started = ownRun ? thread.activityRunStartedAt ?? thread.latestRunStartedAt : agent?.startedAt;
    const at = ownRun ? started ?? thread.latestRunRequestedAt ?? thread.latestUserMessageAt : started;
    return { group: "working", status: "Working", at: at ?? null, startedAt: runStart(started), endedAt: null };
  }

  const at = ownRun
    ? thread.latestRunCompletedAt === undefined
      ? status === "idle" ? thread.latestVisibleMessage?.role === "assistant" ? thread.latestVisibleMessage.updatedAt : null : thread.updatedAt
      : thread.latestRunCompletedAt
    : agent?.completedAt ?? agent?.updatedAt;
  const outcome = terminal[status] ?? (status === "idle" && ownRun ? "Completed" : undefined);
  if (!outcome || !at || !Number.isFinite(Date.parse(at))) return;
  // Same rule as the coral dot: a failure waits on the user until they open the thread.
  const failed = outcome === "Failed" || !!thread?.lastErrorClass;
  // Only a recorded completion ends a run's range: an older shell's updatedAt or last message moves for
  // other reasons, so it orders the row but never measures the run.
  const endedAt = (ownRun ? thread.latestRunCompletedAt : agent?.completedAt) ?? null;
  const timing = { startedAt: runStart(ownRun ? thread.latestRunStartedAt : agent?.startedAt, endedAt ?? at), endedAt: validTime(endedAt) ? endedAt : null };
  const unseen = !thread?.lastVisitedAt || Date.parse(at) > Date.parse(thread.lastVisitedAt);
  if (ownRun && failed && unseen && !thread.archivedAt && Date.parse(at) >= now - WORK_DAY) return { group: "needs", status: "Failed", request: null, at, ...timing };
  return { group: "done", status: ownRun && failed ? "Failed" : outcome, at, ...timing };
}

/**
 * The drafts Bots proposed, as Needs you rows. Each opens its Bot's chat, so a draft only gets a row while
 * that chat is the conversation it belongs to (`chatOf`) and can show its card: one left behind by a deleted
 * Bot, or by a Bot that moved to another machine, would be a row nobody could clear.
 */
export function draftRows(drafts: readonly PendingDraft[], bots: readonly Bot[], chatOf: (bot: Bot) => Conversation | null): WorkRow[] {
  return drafts.flatMap((draft) => {
    const bot = bots.find((candidate) => {
      const chat = chatOf(candidate);
      return !!chat && sameConversation(chat, draft.source);
    });
    return bot ? [{ id: `draft:${draft.id}`, title: draft.to, bot, inApp: true, group: "needs", status: "Needs you",
      request: { kind: "draft", state: draft.state }, at: draft.createdAt, startedAt: null, endedAt: null }] : [];
  });
}

const rank = (row: WorkState) => row.group === "needs" ? row.request ? 0 : 1 : row.group === "working" ? 2 : 3;

/** Requests first, then failures, then working and done; newest first within each. */
export function compareWork(a: WorkState & { id: string }, b: WorkState & { id: string }) {
  return rank(a) - rank(b) || (b.at ?? "").localeCompare(a.at ?? "") || a.id.localeCompare(b.id);
}

/**
 * When the earliest unseen failure in Needs you turns a day old and leaves it, or null when there is none.
 * Work's rows are built at one moment; the overview rebuilds them then, so every count moves together.
 */
export function nextFailureExpiry(rows: readonly WorkState[]) {
  let next: number | null = null;
  for (const row of rows) {
    if (row.group !== "needs" || row.request) continue;
    const expiry = Date.parse(row.at) + WORK_DAY;
    if (Number.isFinite(expiry) && (next === null || expiry < next)) next = expiry;
  }
  return next;
}

export function needsYouCount(rows: readonly WorkState[]) {
  return rows.reduce((count, row) => count + (row.group === "needs" ? 1 : 0), 0);
}

/** Whole minutes a run took (or has taken by `end`), or null when either time is missing or unreadable. */
export function runMinutes(startedAt: string | null | undefined, end: string | number | null | undefined): number | null {
  if (!validTime(startedAt) || end === null || end === undefined) return null;
  const stop = typeof end === "number" ? end : Date.parse(end);
  return Number.isFinite(stop) ? Math.max(0, Math.floor((stop - Date.parse(startedAt)) / 60_000)) : null;
}

/** A duration in minutes as an HTML `<time>` value. */
export const isoDuration = (minutes: number) => minutes >= 60 ? `PT${Math.floor(minutes / 60)}H${minutes % 60}M` : `PT${minutes}M`;

/** Whether two instants fall on the same day in the browser's time zone. */
export const sameLocalDay = (a: string | number, b: string | number) => new Date(a).toDateString() === new Date(b).toDateString();

/**
 * Requests and running work always count. A finished run, or a failure the user hasn't opened, counts
 * for a day: rows are built at one moment, so Work checks their age again against its own ticking clock.
 */
export const isRecentWork = (row: WorkState, now: number) =>
  row.group === "working" || !!(row.group === "needs" && row.request) || Date.parse(row.at) >= now - WORK_DAY;

export type IdleBot = {
  bot: Bot;
  /** When its latest run, of any age, ended (or started, if T3 gave no end); null when Work knows of none. */
  lastActiveAt: string | null;
  /** How that latest run ended, when there was one. */
  lastStatus: "Completed" | "Failed" | "Stopped" | null;
};

/**
 * The Bots Work has nothing current for: no request, failure or run going, and nothing finished in the
 * last day. Hidden Bots stay out. Most recently active first; never active last, by name.
 */
export function idleBots(bots: readonly Bot[], rows: readonly WorkRow[], now: number, observable: (bot: Bot) => boolean = () => true, key: (bot: Bot) => string = (bot) => bot.slug): IdleBot[] {
  const busy = new Set<string>();
  const latest = new Map<string, { at: string; status: IdleBot["lastStatus"] }>();
  for (const row of rows) {
    const id = key(row.bot);
    if (isRecentWork(row, now)) busy.add(id);
    const at = row.endedAt ?? row.at;
    const status = row.status === "Completed" || row.status === "Failed" || row.status === "Stopped" ? row.status : null;
    if (status && validTime(at) && (latest.get(id)?.at ?? "") < at) latest.set(id, { at, status });
  }
  return bots.filter((bot) => !bot.hidden && !busy.has(key(bot)) && observable(bot))
    .map((bot) => ({ bot, lastActiveAt: latest.get(key(bot))?.at ?? null, lastStatus: latest.get(key(bot))?.status ?? null }))
    .sort((a, b) => (b.lastActiveAt ?? "").localeCompare(a.lastActiveAt ?? "") || a.bot.name.localeCompare(b.bot.name) || a.bot.slug.localeCompare(b.bot.slug));
}

/**
 * Whether Work can see a Bot's runs as they happen, so that having no row means it is idle: a Bot on this
 * machine, or on a directly paired one that is online, streaming its shells, with the main thread's shell loaded. A Bot
 * reached only through T3's link (or a machine that is asleep) might be busy without Work knowing.
 */
export function observableBot(bot: Bot, threads: Record<string, ThreadShell>, machines: readonly Machine[], environmentKey: (environmentId: string, threadId: string) => string, streaming: (environmentId: string) => boolean = () => true) {
  const environmentId = remoteEnvironment(bot);
  const machine = environmentId ? machines.find((candidate) => candidate.environmentId === environmentId) : undefined;
  if (!environmentId || machine?.local) return true;
  // A machine can still read online while its shell stream is down: its stored shells are then stale.
  return machine?.route === "direct" && machine.status === "online" && streaming(environmentId) && !!bot.mainThreadId && !!threads[environmentKey(environmentId, bot.mainThreadId)];
}

export function recentWork(thread: ThreadShell, now: number) {
  const state = workState(thread, undefined, now);
  return state && isRecentWork(state, now) ? state : undefined;
}

/** A routine may have finished before its children, including delegates on another machine. */
export function routineWorkRoots(ancestry: WorkAncestry, roster: ReturnType<typeof workRoots>, now: number, activeDelegates: string[], findLinkedWork: boolean) {
  const roots = new Map<string, { thread: ThreadShell; recent: boolean }>();
  const routineRoot = (id: string) => {
    const thread = ancestry.threads[id];
    if (thread?.latestRunId && !thread.environmentId && !thread.lineage?.parentThreadId && roster.routineProjects.has(thread.projectId)) return thread;
  };
  const recent = Object.values(ancestry.threads).filter((thread) => recentWork(thread, now)).map((thread) => thread.id);
  for (const id of [...recent, ...activeDelegates]) {
    if (workOwner(id, ancestry, roster.roots)) continue;
    const root = findWorkAncestor(id, ancestry, routineRoot);
    if (root) roots.set(root.id, { thread: root, recent: true });
  }
  if (findLinkedWork) {
    // A link-only task can hold work without a corresponding shell on this machine. Probe the
    // routine's origin once and retain old parents only when their projection still has remote work.
    for (const id of Object.keys(ancestry.threads)) {
      if (roots.has(id) || roster.roots.has(id)) continue;
      const root = routineRoot(id);
      if (root) roots.set(id, { thread: root, recent: false });
    }
  }
  return [...roots.values()];
}
