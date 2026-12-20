// T3 stores one text per message, so a reply carries its quote as a leading
// block: the Bot reads it as context and the transcript renders it as a chip.
const REPLY_BLOCK = /^<reply-context(?: data-origin="([^"]*)")?>\n?([\s\S]*?)\n?<\/reply-context>\s*/;
const MAX_QUOTE = 1000;

export type ReplyOrigin = { text: string; threadId: string; itemId: string; replyPart?: true };
export type ReplyQuote = string | ReplyOrigin;
export function replyText(quote: ReplyQuote) { return typeof quote === "string" ? quote : quote.text; }
export function readReplyQuote(value: unknown): ReplyQuote | null {
  if (typeof value === "string") return value;
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (typeof v.text !== "string" || typeof v.threadId !== "string" || !v.threadId || typeof v.itemId !== "string" || !v.itemId) return null;
  return { text: v.text, threadId: v.threadId, itemId: v.itemId, ...(v.replyPart === true ? { replyPart: true as const } : {}) };
}

export function withReply(text: string, quote: ReplyQuote | null | undefined) {
  const cleaned = quote && replyText(quote).replace(/<\/?reply-context[^>]*>/g, "").trim().slice(0, MAX_QUOTE);
  if (!cleaned) return text;
  const origin = typeof quote === "object" && quote ? ` data-origin="${encodeURIComponent(JSON.stringify({ threadId: quote.threadId, itemId: quote.itemId, ...(quote.replyPart ? { replyPart: true } : {}) }))}"` : "";
  return `<reply-context${origin}>\n${cleaned}\n</reply-context>\n\n${text}`;
}

export function parseReply(text: string): { quote: ReplyQuote | null; text: string } {
  const match = REPLY_BLOCK.exec(text);
  if (!match) return { quote: null, text };
  let quote: ReplyQuote = match[2];
  if (match[1]) try {
    const origin = JSON.parse(decodeURIComponent(match[1]));
    quote = readReplyQuote({ ...origin, text: match[2] }) ?? quote;
  } catch { /* Invalid origin leaves the quote readable. */ }
  return { quote, text: text.slice(match[0].length) };
}

/** The first line of a quote, as the chip shows it. */
export function replyLabel(quote: string) {
  return quote.replace(/\s+/g, " ").trim();
}

/** Where a rendered selection sits in the message text, tolerating whitespace differences between blocks. */
export function findSelection(text: string, selected: string): [number, number] | null {
  const needle = selected.trim();
  if (!needle) return null;
  const direct = text.indexOf(needle);
  if (direct >= 0) return [direct, direct + needle.length];
  const pattern = new RegExp(needle.split(/\s+/).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+"));
  const match = pattern.exec(text);
  return match ? [match.index, match.index + match[0].length] : null;
}

/** The sentence around a caret, trimmed, for the sheet's one-tap picks. */
export function sentenceSelection(text: string, caret: number): [number, number] | null {
  if (!text.trim()) return null;
  const at = Math.max(0, Math.min(caret, text.length - 1));
  const segment = typeof Intl.Segmenter === "function" ? new Intl.Segmenter(undefined, { granularity: "sentence" }).segment(text).containing(at) : null;
  const raw = segment?.segment ?? text, index = segment?.index ?? 0;
  const start = index + (raw.length - raw.trimStart().length), end = index + raw.trimEnd().length;
  return end > start ? [start, end] : null;
}

/** The paragraph (blank-line block) around a caret, trimmed; the first one when the caret is above them all. */
export function paragraphSelection(text: string, caret: number): [number, number] | null {
  if (!text.trim()) return null;
  const at = Math.max(0, Math.min(caret, text.length));
  const blocks: Array<[number, number]> = [];
  let offset = 0;
  for (const chunk of text.split(/(\n[ \t]*\n+)/)) {
    const start = offset;
    offset += chunk.length;
    if (!chunk.trim()) continue;
    blocks.push([start + (chunk.length - chunk.trimStart().length), start + chunk.trimEnd().length]);
  }
  if (!blocks.length) return null;
  return blocks.findLast(([start]) => start <= at) ?? blocks[0];
}

/** What Cite adds at the end of a draft: the selection as a Markdown blockquote, then a blank line. */
export function citation(draft: string, selection: string) {
  const quote = selection.replace(/\r\n?/g, "\n").trim().split("\n").map((line) => line.trimEnd() ? `> ${line.trimEnd()}` : ">").join("\n");
  const gap = !draft.trim() || draft.endsWith("\n\n") ? "" : draft.endsWith("\n") ? "\n" : "\n\n";
  return quote === ">" ? "" : `${gap}${quote}\n\n`;
}

/** The sentence under a point, as a range inside its paragraph, or null when the point isn't on message text. */
export function sentenceAt(body: HTMLElement, x: number, y: number) {
  if (typeof Intl.Segmenter !== "function") return null;
  const proseBlock = "p,li,blockquote,td,th,h1,h2,h3,h4,h5,h6";
  const controls = "pre,button,.mermaid-card,.sr-only,[role=status],[role=alert]";
  const caret = document.caretPositionFromPoint?.(x, y);
  const hit = caret ? null : document.caretRangeFromPoint?.(x, y);
  const node = caret?.offsetNode ?? hit?.startContainer, offset = caret?.offset ?? hit?.startOffset ?? 0;
  if (!(node instanceof Text) || !body.contains(node) || node.parentElement?.closest(`code,${controls}`)) return null;
  const block = node.parentElement?.closest(proseBlock);
  if (!block || !body.contains(block)) return null;
  const nodes: { node: Text; start: number }[] = [];
  let text = "", at = -1;
  const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
  for (let next = walker.nextNode(); next; next = walker.nextNode()) {
    if (!(next instanceof Text) || next.parentElement?.closest(proseBlock) !== block || next.parentElement.closest(controls)) continue;
    if (next === node) at = text.length + offset;
    nodes.push({ node: next, start: text.length }); text += next.data;
  }
  if (at < 0 || !text) return null;
  const cursor = Math.min(at, text.length - 1);
  const sentence = new Intl.Segmenter(undefined, { granularity: "sentence" }).segment(text).containing(cursor);
  if (!sentence?.segment.trim()) return null;
  const end = sentence.index + sentence.segment.trimEnd().length;
  const place = (position: number, edge: "start" | "end") => {
    const owner = nodes.findLast(({ start }) => edge === "start" ? start <= position : start < position)!;
    return [owner.node, position - owner.start] as const;
  };
  const range = document.createRange();
  range.setStart(...place(sentence.index, "start")); range.setEnd(...place(end, "end"));
  // Caret lookups snap to the nearest text, so a press on the bubble's padding finds none.
  return [...range.getClientRects()].some((rect) => x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) ? range : null;
}
