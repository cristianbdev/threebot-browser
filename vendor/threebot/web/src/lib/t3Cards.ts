import type { ThreadShell, TurnItem } from "./types";

/** The T3 thread id in a store key (`environment:<env>:<thread>` for another machine), as lib/t3's threadTarget reads it. */
export function keyThreadId(key: string) {
  const match = /^environment:[^:]+:(.+)$/.exec(key);
  return match ? decodeURIComponent(match[1]) : key;
}

// T3 Code's newer interactive cards and timeline items (packages/contracts orchestrationV2.ts and
// packages/client-runtime {link,handoff,feedback}Request.ts on pingdotgg/t3code main). TurnItem's
// fields arrive untyped, so they are narrowed here, and every card answers through T3's own RPC.

/** Every TurnItem type T3 Code's contract knows today. Anything else is newer than this client. */
export const KNOWN_ITEM_TYPES: ReadonlySet<string> = new Set([
  "notification", "user_message", "assistant_message", "reasoning", "proposed_plan", "todo_list",
  "user_input_request", "file_change", "command_execution", "file_search", "web_search", "approval_request",
  "checkpoint", "run_interrupt_request", "run_interrupt_result", "system_notice", "error", "compaction",
  "handoff", "fork", "thread_created", "secret_request", "link_request", "feedback_request", "handoff_request",
  "subagent", "dynamic_tool",
]);

/** The cards a person answers that T3 records as their own turn items (not runtime requests). */
export const CARD_REQUEST_TYPES: ReadonlySet<string> = new Set(["link_request", "handoff_request", "feedback_request"]);

/** T3's access levels for a link, named as T3 Code's access picker names them. */
export const LINK_ACCESS = ["read-only", "approval-required", "auto-accept-edits", "auto", "full-access"] as const;
export type LinkAccess = (typeof LINK_ACCESS)[number];
export const ACCESS_LABEL: Record<LinkAccess, string> = {
  "read-only": "Read only",
  "approval-required": "Supervised",
  "auto-accept-edits": "Auto-accept edits",
  auto: "Auto",
  "full-access": "Full access",
};
export const isLinkAccess = (value: unknown): value is LinkAccess => typeof value === "string" && (LINK_ACCESS as readonly string[]).includes(value);

const text = (value: unknown): string | undefined => typeof value === "string" && value.trim() ? value.trim() : undefined;

/**
 * A card inherited from another thread (a fork or side chat) can only be answered where it was
 * asked. T3 marks such rows `inherited`; the item keeps the asking thread's id, which is how this
 * client tells them apart without the projected row.
 */
export const askedHere = (item: TurnItem, threadId: string) => item.threadId === threadId;

export type CardState =
  | { kind: "pending" }
  | { kind: "elsewhere"; label: string }
  | { kind: "answered"; outcome: "done" | "declined" | "ended" | "failed"; label: string };

/** T3's linkRequestDisplay, worded the same. */
export function linkRequestState(item: TurnItem, here = true): CardState {
  switch (item.linkStatus) {
    case "pending":
      return here ? { kind: "pending" } : { kind: "elsewhere", label: "Waiting for an answer in the original thread" };
    case "linked": {
      const target = text(item.linkedLabel) ?? (text(item.url) ? linkDestination(item.url) : undefined);
      const access = isLinkAccess(item.linkedAccess) ? ACCESS_LABEL[item.linkedAccess] : undefined;
      return { kind: "answered", outcome: "done", label: [target ? `Linked ${target}` : "Linked a machine", access].filter(Boolean).join(" · ") };
    }
    case "declined":
      return { kind: "answered", outcome: "declined", label: "Declined" };
    case "failed":
      return { kind: "answered", outcome: "failed", label: text(item.failure) ? `Could not link: ${text(item.failure)}` : "Could not link: the other environment refused" };
    case "cancelled":
      return { kind: "answered", outcome: "ended", label: "Request ended" };
    default:
      return requestFallbackState(item, here);
  }
}

/** T3's handoffRequestDisplay. How the move itself goes is the thread shell's `handoff`. */
export function handoffRequestState(item: TurnItem, here = true): CardState {
  switch (item.handoffStatus) {
    case "pending":
      return here ? { kind: "pending" } : { kind: "elsewhere", label: "Waiting in the original thread" };
    case "accepted":
      return { kind: "answered", outcome: "done", label: text(item.acceptedLabel) ? `Accepted for ${text(item.acceptedLabel)}` : "Accepted" };
    case "declined":
      return { kind: "answered", outcome: "declined", label: "Declined" };
    case "cancelled":
      return { kind: "answered", outcome: "ended", label: "Closed" };
    default:
      return requestFallbackState(item, here);
  }
}

/** T3's feedbackRequestDisplay. */
export function feedbackRequestState(item: TurnItem, here = true): CardState {
  switch (item.feedbackStatus) {
    case "pending":
      return here ? { kind: "pending" } : { kind: "elsewhere", label: "Waiting in the original thread" };
    case "sent":
      return { kind: "answered", outcome: "done", label: "Sent" };
    case "declined":
      return { kind: "answered", outcome: "declined", label: "Not sent" };
    case "cancelled":
      return { kind: "answered", outcome: "ended", label: "Closed without sending" };
    default:
      return requestFallbackState(item, here);
  }
}

/** A request this client has no card for: the item's own lifecycle status is all it can go by. */
export function requestFallbackState(item: TurnItem, here = true): CardState {
  if (item.status === "pending" || item.status === "waiting" || item.status === "running") {
    return here ? { kind: "pending" } : { kind: "elsewhere", label: "Waiting in the original thread" };
  }
  if (item.status === "failed") return { kind: "answered", outcome: "failed", label: "Failed" };
  if (item.status === "cancelled" || item.status === "interrupted") return { kind: "answered", outcome: "ended", label: "Closed" };
  return { kind: "answered", outcome: "done", label: "Answered" };
}

/** The card state for any request-like item: T3's three cards by their own status, anything else by its lifecycle. */
export function cardState(item: TurnItem, here = true): CardState {
  switch (item.type) {
    case "link_request": return linkRequestState(item, here);
    case "handoff_request": return handoffRequestState(item, here);
    case "feedback_request": return feedbackRequestState(item, here);
    default: return requestFallbackState(item, here);
  }
}

/** A `*_request` item type this client has no dedicated card for. */
export const isUnknownRequest = (type: string) => type.endsWith("_request") && !KNOWN_ITEM_TYPES.has(type);

/**
 * The newest card in `items` still waiting on the user in this thread: T3's link, move and feedback
 * cards, and any newer kind of request this client can only hand off to T3 Code. T3 Code flags only
 * link (and secret) cards on the thread shell; this covers the rest for Needs you and the dots.
 */
export function pendingCard(items: Iterable<TurnItem>, threadId: string): { id: string; type: string } | null {
  let newest: TurnItem | null = null;
  for (const item of items) {
    if (!CARD_REQUEST_TYPES.has(item.type) && !isUnknownRequest(item.type)) continue;
    if (!askedHere(item, threadId) || cardState(item).kind !== "pending") continue;
    if (!newest || item.ordinal > newest.ordinal) newest = item;
  }
  return newest ? { id: newest.id, type: newest.type } : null;
}

const cardCache = new WeakMap<object, { threadId: string; card: { id: string; type: string } | null }>();
/** pendingCard over a thread's item record, computed once per record. */
export function pendingCardOf(items: Record<string, TurnItem> | undefined, threadId: string) {
  if (!items) return null;
  const cached = cardCache.get(items);
  if (cached?.threadId === threadId) return cached.card;
  const card = pendingCard(Object.values(items), threadId);
  cardCache.set(items, { threadId, card });
  return card;
}

let liveThread: (key: string) => boolean = () => true;
/** The store says which threads have an open stream; a closed one's items can be out of date. */
export function setLiveThreads(isLive: (key: string) => boolean) { liveThread = isLive; }

/** A card waiting in `key`'s thread: from its items while they are live (or nothing fresher exists), else the gateway's preview. */
export function pendingCardFor(
  s: { threadData: Record<string, { loaded?: boolean; stale?: boolean; items: Record<string, TurnItem> } | undefined>; previews: Record<string, { pendingCard?: { id: string; type: string } | null } | undefined> },
  key: string,
): { id: string; type: string } | null {
  const data = s.threadData[key];
  const preview = s.previews[key];
  if (data?.loaded && !data.stale && (liveThread(key) || !preview)) return pendingCardOf(data.items, keyThreadId(key));
  return preview?.pendingCard ?? null;
}

/** `key`'s shell as the page shows it: waiting while a T3 card there waits on the user. Stable per input, for selectors. */
export function shellWithCard(s: Parameters<typeof pendingCardFor>[0] & { threads: Record<string, ThreadShell> }, key: string | null | undefined): ThreadShell | undefined {
  const thread = key ? s.threads[key] : undefined;
  return withPendingCard(thread, thread && key ? pendingCardFor(s, key) : null);
}

const overlays = new WeakMap<ThreadShell, { card: { id: string }; thread: ThreadShell }>();
/**
 * The shell as Needs you, the dots and the badge should read it: a thread waiting on one of these
 * cards waits on the user, though T3 Code doesn't put it in `pendingRuntimeRequest`. The same shell
 * and card give the same object, so store selectors stay stable.
 */
export function withPendingCard<T extends ThreadShell | undefined>(thread: T, card: { id: string } | null | undefined): T {
  // These cards don't hold a run: while one is going, the thread is working, not waiting.
  if (!thread || !card || thread.pendingRuntimeRequest || thread.archivedAt || thread.activeRunId) return thread;
  const cached = overlays.get(thread);
  if (cached?.card.id === card.id) return cached.thread as T;
  const next: ThreadShell = { ...thread, pendingRuntimeRequest: { id: card.id, kind: "user_input", blocking: false } };
  overlays.set(thread, { card, thread: next });
  return next as T;
}

// ---------- link ----------

/** Where a link to an address sends its pairing code: its http(s) origin, nothing else in it. */
export function linkDestination(address: string): string {
  try {
    const url = new URL(address);
    if (url.protocol === "http:" || url.protocol === "https:") return url.origin;
  } catch { /* not a URL */ }
  return address.trim();
}

/** The access a link card opens with: the agent's suggestion, else supervised (T3's default). */
export const linkDefaultAccess = (item: TurnItem): LinkAccess => isLinkAccess(item.requestedAccess) ? item.requestedAccess : "approval-required";

/** One of the thread environment's peer links, as T3's `peerLinks.list` reports it. */
export type PeerLink = { environmentId: string; label: string; status?: string; access?: string };

const words = (value: string) => ` ${value.toLowerCase().split(/[^\p{L}\p{N}]+/u).join(" ").trim()} `;
/** T3's hintRank: exact, prefix, substring, then a hint that names it among other words. */
function hintRank(label: string, hint: string) {
  const name = label.trim().toLowerCase();
  const wanted = hint.trim().toLowerCase().replace(/^(?:my|our|the)\s+/, "");
  if (!wanted) return 4;
  if (name === wanted) return 0;
  if (name.startsWith(wanted)) return 1;
  if (name.includes(wanted)) return 2;
  if (words(wanted).includes(words(name))) return 3;
  return 4;
}

/** The machine a link card opens on: the one the agent named, else the hint's best match among existing links. */
export function linkInitialMachine(item: TurnItem, links: readonly PeerLink[]): string | null {
  if (typeof item.environmentId === "string" && item.environmentId && item.url === undefined) return item.environmentId;
  const hint = text(item.hint);
  if (!hint) return null;
  const ranked = links.map((link, index) => ({ link, index, rank: hintRank(link.label, hint) })).sort((a, b) => a.rank - b.rank || a.index - b.index);
  return ranked[0] && ranked[0].rank < 4 ? ranked[0].link.environmentId : null;
}

/** Links that still work: T3 leaves an expired one listed, but it no longer counts as linked. */
export const usableLinks = (links: readonly PeerLink[]) => links.filter((link) => link.status !== "expired");

export type LinkAnswer =
  | { type: "use-existing"; environmentId: string }
  | { type: "link"; url: string; access: LinkAccess; pairingCode: string }
  | { type: "decline" };

/**
 * T3's PeerLinkRequestAnswerInput. A link needs an address and a pairing code made on that machine;
 * a blank one returns null, as T3's client keeps Link disabled instead of sending it.
 */
export function linkAnswerPayload(threadId: string, turnItemId: string, answer: LinkAnswer) {
  const base = { threadId, turnItemId };
  if (answer.type !== "link") return { ...base, answer };
  const url = answer.url.trim(), pairingCode = answer.pairingCode.trim();
  if (!url || !pairingCode) return null;
  return { ...base, answer: { type: "link" as const, urls: [url], access: answer.access, pairingCode } };
}

/** Only T3's own errors are written for people and never echo the request (which holds the code). */
export function linkFailureMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  return /^(This link request|Could not (load|update) the link request|The pairing code|That pairing code)/.test(message)
    ? message : "Could not answer the request. Try again.";
}

// ---------- handoff ----------

/** One machine `threadHandoff.options` offers. `reason` set: it can't take the thread (unless a project is all it needs). */
export type HandoffOption = {
  environmentId: string; label: string; projectId: string | null; reason: string | null;
  projectSelectionRequired?: boolean; projectChoices?: { id: string; title: string; workspaceRoot?: string }[];
};

export function handoffOptions(value: unknown): HandoffOption[] {
  const options = (value as { options?: unknown } | null)?.options;
  if (!Array.isArray(options)) return [];
  return options.flatMap((raw: any) => typeof raw?.environmentId === "string" && raw.environmentId && typeof raw.label === "string" ? [{
    environmentId: raw.environmentId, label: raw.label,
    projectId: typeof raw.projectId === "string" ? raw.projectId : null,
    reason: typeof raw.reason === "string" ? raw.reason : null,
    ...(raw.projectSelectionRequired === true ? { projectSelectionRequired: true } : {}),
    ...(Array.isArray(raw.projectChoices) ? { projectChoices: raw.projectChoices.filter((choice: any) => typeof choice?.id === "string" && typeof choice.title === "string") } : {}),
  }] : []);
}

/** An option that can take the thread now, or once the user picks a project there. */
export const handoffSelectable = (option: HandoffOption) => option.reason === null || option.projectSelectionRequired === true;

/** The machine the card starts on: the user's pick, else the agent's suggestion, while it can take the thread (T3's handoffRequestTarget). */
export function handoffTarget(options: readonly HandoffOption[], wanted: string | null | undefined) {
  return options.find((option) => option.environmentId === wanted && handoffSelectable(option));
}

/** How a move the user accepted is going, from the thread shell's `handoff` (T3's OrchestrationV2ThreadHandoff). */
export function handoffProgress(shell: { handoff?: unknown } | undefined): { state: "pending" | "departing" | "departed" | "failed"; label: string; threadId?: string; environmentId: string; error?: string } | null {
  const handoff = shell?.handoff as Record<string, unknown> | undefined;
  if (!handoff || typeof handoff.state !== "string" || typeof handoff.environmentId !== "string") return null;
  const label = text(handoff.label) ?? "another machine";
  switch (handoff.state) {
    case "pending": return { state: "pending", label: `Moving to ${label} when this turn ends`, environmentId: handoff.environmentId };
    case "departing": return { state: "departing", label: `Moving to ${label}…`, environmentId: handoff.environmentId };
    case "departed": return { state: "departed", label: `Moved to ${label}`, environmentId: handoff.environmentId, ...(typeof handoff.threadId === "string" ? { threadId: handoff.threadId } : {}) };
    case "failed": return { state: "failed", label: `Couldn't move to ${label}`, environmentId: handoff.environmentId, ...(text(handoff.lastError) ? { error: text(handoff.lastError) } : {}) };
    default: return null;
  }
}

// ---------- feedback ----------

export type FeedbackTrace = {
  turns: number; textTurns: number; truncated: boolean;
  entries: { turn: number; type: "user" | "assistant" | "tool"; tool?: string; outcome?: string; durationMs?: number; length?: number; text?: string }[];
};
export type FeedbackPreview = { kind: string; subject: string; expected: string; actual: string; workaround: string; trace: FeedbackTrace | null };

const KIND_LABEL: Record<string, string> = { bug: "Bug", confusing: "Confusing", missing_capability: "Missing capability", wrong_docs: "Wrong docs", other: "Other" };

function trace(value: unknown): FeedbackTrace | null {
  const raw = value as Partial<FeedbackTrace> | null | undefined;
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.entries)) return null;
  return {
    turns: Number(raw.turns) || 0, textTurns: Number(raw.textTurns) || 0, truncated: raw.truncated === true,
    entries: raw.entries.filter((entry) => entry && typeof entry.turn === "number" && ["user", "assistant", "tool"].includes(entry.type)),
  };
}

export function feedbackPreview(value: unknown): FeedbackPreview | null {
  const raw = value as Record<string, unknown> | null | undefined;
  if (!raw || typeof raw !== "object") return null;
  const field = (key: string) => typeof raw[key] === "string" ? raw[key] as string : "";
  return { kind: field("kind") || "other", subject: field("subject"), expected: field("expected"), actual: field("actual"), workaround: field("workaround"), trace: trace(raw.trace) };
}

/** Exactly what Send sends: the outline, or with the conversation included, its text too (T3's feedbackCardPreview). */
export function feedbackCardPreview(item: TurnItem, includeConversation: boolean): FeedbackPreview | null {
  const preview = feedbackPreview(item.preview);
  const conversation = trace(item.conversationTrace);
  return preview && includeConversation && conversation ? { ...preview, trace: conversation } : preview;
}

/** The report's fields in reading order, the empty ones left out (T3's feedbackPreviewFields). */
export function feedbackFields(preview: FeedbackPreview): { label: string; value: string }[] {
  return [
    { label: "Kind", value: KIND_LABEL[preview.kind] ?? preview.kind },
    { label: "About", value: preview.subject },
    { label: "Expected", value: preview.expected },
    { label: "Happened", value: preview.actual },
    { label: "Did instead", value: preview.workaround },
  ].filter((field) => field.value !== "");
}

const plural = (count: number, one: string, other = `${one}s`) => `${count} ${count === 1 ? one : other}`;
const textSpan = (value: FeedbackTrace) => {
  const turns = value.entries.filter((entry) => entry.text !== undefined).map((entry) => entry.turn);
  return turns.length ? value.turns - Math.min(...turns) + 1 : 0;
};

/** What the outline holds, in one line (T3's feedbackTraceSummary). */
export function feedbackTraceSummary(value: FeedbackTrace): string {
  const span = textSpan(value);
  const texts = span === 0 ? "no message text" : span === 1 ? "message text of the last turn" : `message text of the last ${span} turns`;
  return `Outline of ${plural(value.turns, "recent turn")}, ${texts}${value.truncated ? ", shortened to fit" : ""}`;
}

/** One line per outline entry, with the message text that goes with it (T3's feedbackTraceLines). */
export function feedbackTraceLines(value: FeedbackTrace): { key: string; line: string; text?: string }[] {
  return value.entries.map((entry, index) => {
    const what = entry.type === "tool"
      ? [entry.tool ?? "tool", entry.outcome, entry.durationMs === undefined ? undefined : `${(entry.durationMs / 1000).toFixed(entry.durationMs < 10_000 ? 1 : 0)} s`].filter(Boolean).join(" · ")
      : `${entry.type === "user" ? "You" : "Agent"} · ${plural(entry.length ?? 0, "character")}`;
    return { key: String(index), line: `Turn ${entry.turn} · ${what}`, ...(entry.text !== undefined ? { text: entry.text } : {}) };
  });
}

/** What the conversation switch adds (T3's feedbackConversationHint). */
export function feedbackConversationHint(item: TurnItem): string | null {
  const value = trace(item.conversationTrace);
  if (!value) return null;
  const span = textSpan(value);
  return `Adds the text of your messages and the agent's replies in the last ${span === 1 ? "turn" : `${span} turns`}.`;
}

// ---------- timeline ----------

/** "Message waiting" → the type's words, for items this client doesn't know yet. */
export const humanizeType = (type: string) => {
  const words = type.replace(/_request$/, "").replace(/[_-]+/g, " ").trim();
  return words ? `${words[0].toUpperCase()}${words.slice(1)}` : "Update";
};

const tokens = (count: unknown) => typeof count === "number" && Number.isFinite(count) ? count >= 1000 ? `${Math.round(count / 100) / 10}k` : String(count) : null;

/** A compaction marker, as T3's context-compaction row words it. */
export function compactionLine(item: TurnItem): { text: string; detail?: string; tone?: "danger" } {
  if (item.status === "failed") return { text: "Context compaction failed", ...(text(item.summary) ? { detail: text(item.summary) } : {}), tone: "danger" };
  if (item.status === "running" || item.status === "pending" || item.status === "waiting") return { text: "Compacting context…" };
  if (item.status === "cancelled" || item.status === "interrupted") return { text: "Context compaction stopped" };
  const before = tokens(item.beforeTokenCount), after = tokens(item.afterTokenCount);
  return { text: "Context compacted", ...(before && after ? { detail: `${before} → ${after} tokens` } : {}) };
}

const OUTCOME_LABEL: Record<string, string> = { completed: "Finished", failed: "Failed", cancelled: "Stopped", updated: "Updated", unknown: "Finished" };
/** A notification item: its summary, with an outcome word T3 shows beside it. */
export function notificationLine(item: TurnItem): { text: string; outcome: string | null; detail?: string; truncated: boolean } {
  return {
    text: text(item.summary) ?? text(item.title) ?? "Notification",
    outcome: typeof item.outcome === "string" ? OUTCOME_LABEL[item.outcome] ?? null : null,
    ...(text(item.detail) ? { detail: item.detail as string } : {}),
    truncated: item.detailTruncated === true,
  };
}

const WAITING_TITLE: Record<string, string> = {
  approval_request: "An action is waiting for your approval",
  user_input_request: "A question is waiting for your answer",
  secret_request: "A secret is waiting for you",
  link_request: "Asks to link a machine",
  handoff_request: "Asks to move this thread",
  feedback_request: "A feedback report is waiting for review",
};

/**
 * A request in a thread read through T3's link, still waiting on the user. Threebot can't answer
 * on that machine through the link, so it names the request and hands off to T3 Code there.
 */
export function linkedWaitingRequest(item: Record<string, unknown> | null | undefined, threadId?: string): { id: string; title: string } | null {
  if (!item || typeof item.id !== "string" || typeof item.type !== "string") return null;
  // A fork's inherited card is answered where it was asked.
  if (threadId && typeof item.threadId === "string" && item.threadId !== threadId) return null;
  const type = item.type;
  const lifecycle = item.status === "pending" || item.status === "waiting" || item.status === "running";
  const pending = type === "secret_request" ? item.secretStatus === "pending" && lifecycle
    : CARD_REQUEST_TYPES.has(type) ? cardState(item as TurnItem).kind === "pending"
      : (type === "approval_request" || type === "user_input_request" || isUnknownRequest(type)) && lifecycle;
  if (!pending) return null;
  const own = typeof item.title === "string" && item.title.trim() ? item.title.trim() : null;
  return { id: item.id, title: WAITING_TITLE[type] ?? own ?? humanizeType(type) };
}
