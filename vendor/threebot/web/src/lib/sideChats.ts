import type { Bot, Run, ThreadShell } from "./types";

// A side chat is T3's hidden fork of a thread: it shares the thread's context and
// worktree, runs beside it, and stays out of every list. Threebot opens one in a sheet.

const SIDE_COMMAND = /^\/(?:side|btw)(?:\s+([\s\S]*))?$/i;
const BUSY = ["preparing", "starting", "running", "waiting"];
const FINISHED = ["waiting", "completed"];
const BLOCKS_BRING_BACK = ["preparing", "starting", "running"];

export const isSideChat = (thread?: Pick<ThreadShell, "lineage"> | null) => thread?.lineage?.sideChat === true;
/** A Bot drawing itself a new avatar. The avatar editor shows it; side chat lists don't. */
export const AVATAR_DRAWING_TITLE = "Avatar drawing: ";
export const isAvatarDrawing = (thread?: Pick<ThreadShell, "lineage" | "title"> | null) => isSideChat(thread) && !!thread?.title.startsWith(AVATAR_DRAWING_TITLE);

export function parseSideCommand(text: string) {
  const match = SIDE_COMMAND.exec(text.trim());
  return match ? { prompt: (match[1] ?? "").trim() } : null;
}

/** T3 refuses side chats of side chats and subagents; linked machines report their own support. */
export function canStartSideChat(thread?: ThreadShell | null) {
  return !!thread && !isSideChat(thread) && thread.lineage.relationshipToParent !== "subagent" && !thread.environmentId;
}

/** True when `bot` is not the currently active Bot for its slug (i.e. archived / historical). */
export function isArchivedBot(bots: Record<string, Pick<Bot, "mainThreadId">>, bot: Pick<Bot, "slug" | "mainThreadId">) {
  const live = bots[bot.slug];
  if (!live) return true;
  return bot.mainThreadId !== undefined && live.mainThreadId !== bot.mainThreadId;
}

export function sideChatsOf(threads: Record<string, ThreadShell>, parentThreadId: string, deleting?: Readonly<Record<string, boolean>>) {
  return Object.values(threads)
    .filter((thread) => isSideChat(thread) && !isAvatarDrawing(thread) && thread.lineage.parentThreadId === parentThreadId && !thread.archivedAt && !deleting?.[thread.id])
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export const DEFAULT_SIDE_CHAT_TITLE = "Side chat";

export function sideChatTitle(prompt: string) {
  const line = prompt.trim().split("\n")[0].trim();
  if (!line) return DEFAULT_SIDE_CHAT_TITLE;
  return line.length > 48 ? `${line.slice(0, 47).trimEnd()}…` : line;
}

export const threadBusy = (thread?: ThreadShell | null) =>
  !!thread && (!!thread.activeRunId || BUSY.includes(thread.activityRunStatus ?? thread.status));

/** The newest finished reply, unless a newer run is still going. Matches T3's merge-back rule. */
export function bringBackRun(runs: Pick<Run, "id" | "ordinal" | "status">[]) {
  const latest = runs.filter((run) => FINISHED.includes(run.status)).sort((a, b) => b.ordinal - a.ordinal)[0];
  if (!latest) return null;
  return runs.some((run) => run.ordinal > latest.ordinal && BLOCKS_BRING_BACK.includes(run.status)) ? null : latest;
}

export type SideChatState = "needs-you" | "working" | "replied";
const STATE_TEXT: Record<SideChatState, string> = { "needs-you": "Needs you", working: "Working", replied: "Replied" };
// The pill and the lists put what needs the user first, then fresh replies, then work still going.
const STATE_RANK: Record<SideChatState, number> = { "needs-you": 0, replied: 1, working: 2 };

/** What a side chat has to say right now; null keeps it out of the way. */
export function sideChatState(thread: ThreadShell): SideChatState | null {
  if (thread.pendingRuntimeRequest) return "needs-you";
  if (threadBusy(thread)) return "working";
  const finished = thread.latestRunCompletedAt;
  return finished && (!thread.lastVisitedAt || finished > thread.lastVisitedAt) ? "replied" : null;
}

/** What the pill above the composer says about a closed side chat; null keeps it out of the way. */
export function sideChatSignal(thread: ThreadShell) {
  const state = sideChatState(thread);
  return state ? STATE_TEXT[state] : null;
}

/** The side chats that have something to say, most urgent first (newest first within a state). */
export function sideChatSignals(chats: ThreadShell[]) {
  return chats
    .flatMap((thread) => {
      const state = sideChatState(thread);
      return state ? [{ thread, state }] : [];
    })
    .sort((a, b) => STATE_RANK[a.state] - STATE_RANK[b.state]);
}
