/** Only the gateway can turn an approved revision into a delivery. */
export type Conversation = { threadId: string; environmentId: string };
export type BotRecipient = Conversation & { slug: string; name: string };
export type DraftContent =
  | { kind: "bot"; to: BotRecipient; text: string }
  | { kind: "email"; to: string; cc: string; subject: string; text: string }
  | { kind: "sms"; to: string; text: string };

export type Senders = { email: string | null; sms: string | null };
export type ActionState = "draft" | "sending" | "sent" | "declined" | "failed" | "unknown" | "external";

export type ReviewedAction = {
  id: string;
  source: Conversation;
  /** A message menu action is anchored to the original row. A Bot proposal belongs to the thread. */
  itemId: string | null;
  revision: number;
  content: DraftContent;
  /** null for an external draft sent using the owner's Mail or Messages app. */
  sender: string | null;
  state: ActionState;
  createdAt: string;
  updatedAt: string;
  /** T3 remembers a refused command. An edited, previously refused draft gets a new ID. */
  dispatchId?: string;
  receiptId?: string;
};

/** A Bot's draft that still waits on the owner, as the list across Bots names it: who it goes to, never what it says. */
export type PendingDraft = Pick<ReviewedAction, "id" | "source" | "createdAt"> & {
  state: "draft" | "failed" | "sending";
  to: string;
};

/** Who a draft goes to, in the owner's words: a Bot's name, the addresses or the number. */
export function draftRecipient(content: DraftContent): string {
  return content.kind === "bot" ? content.to.name : content.to;
}

/** The notification about one draft. Its own tag: answering the Bot's other requests must not close it. */
export const draftTag = (id: string) => `draft:${id}`;

export function sameConversation(a: Conversation, b: Conversation) {
  return a.threadId === b.threadId && a.environmentId === b.environmentId;
}

export function canEditAction(action: ReviewedAction) {
  return action.state === "draft" || action.state === "failed";
}

/** An unconfirmed handoff to a Bot can be sent again: T3 keeps one receipt per command ID. */
export function canRetryAction(action: ReviewedAction) {
  return action.state === "unknown" && action.content.kind === "bot";
}

export const DRAFT_LENGTH = 16_000;

export function parseDraft(input: unknown): DraftContent | null {
  if (!input || typeof input !== "object") return null;
  const { kind, to, text, subject, cc = "" } = input as Record<string, unknown>;
  if (typeof text !== "string" || !text.trim() || text.length > DRAFT_LENGTH || /[\0\ud800-\udfff]/u.test(text)) return null;
  if (kind === "bot" && to && typeof to === "object") {
    const { slug, name, threadId, environmentId } = to as Record<string, unknown>;
    if (validField(slug, 64) && validField(name, 256) && validField(threadId) && validField(environmentId))
      return { kind, to: { slug, name, threadId, environmentId }, text };
  }
  if (kind === "sms" && typeof to === "string" && /^\+[1-9]\d{6,14}$/.test(to)) return { kind, to, text };
  if (kind === "email" && validField(subject, 250) && typeof to === "string" && typeof cc === "string") {
    if (/[\r\n]/.test(to + cc)) return null;
    const addresses = (s: string) => s.split(",").map(a => a.trim());
    const recipients = [...addresses(to), ...(cc.trim() ? addresses(cc) : [])];
    if (recipients.length > 20 || recipients.some(a => !validField(a, 254) || !/^[^\s<>,;:@?&"\\]+@[^\s<>,;:@?&"\\]+\.[^\s<>,;:@?&"\\]+$/.test(a))) return null;
    return { kind, to: addresses(to).join(", "), cc: addresses(cc).join(", "), subject, text };
  }
  return null;
}

function validField(s: unknown, limit = 512): s is string {
  return typeof s === "string" && !!s.trim() && s.length <= limit && !/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u.test(s);
}

/** Body, headers and address parts have separate escaping rules. Never trust a link from a Bot. */
export function composerLink(draft: Exclude<DraftContent, { kind: "bot" }>, ios = false) {
  const part = encodeURIComponent;
  if (draft.kind === "sms") return "sms:" + draft.to + (ios ? "&" : "?") + "body=" + part(draft.text);
  const addresses = (s: string) => s.split(", ").map(part).join(",");
  return "mailto:" + addresses(draft.to) + "?subject=" + part(draft.subject)
    + (draft.cc ? "&cc=" + addresses(draft.cc) : "") + "&body=" + part(draft.text);
}
