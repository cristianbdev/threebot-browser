import { automatedMessage, type AutomatedMessage } from "./automatedMessage";
import { REASONING_SELECT_DESCRIPTOR_IDS } from "./modelTraits";
import type { Bot, ModelSelection, Run, RuntimeRequest, ScheduledTask, TurnItem } from "./types";
import { botDelivery, shortToolName } from "./botMessages";
import { findRequest, questionAnswerMessageId, requestStatus } from "./runtimeRequests";
import { parseReply, type ReplyQuote } from "./reply";
import { startsDay } from "./messageTime";
import { signInNotice, type McpSignInNotice } from "./mcp";
import { KNOWN_ITEM_TYPES, askedHere, cardState, compactionLine, isUnknownRequest, notificationLine } from "./t3Cards";
import { stableEntries } from "./sameEntry";
import { toToolCallSummary, type ToolCallSummary } from "./toolCalls";
import type { WorkflowView } from "./t3Extensions";
import type { MessageKey } from "../../../shared/i18n/types.mts";

export { stableEntries };
export type { ToolCallSummary };

// Turns T3 turn items into chat entries: bubbles, cards, grouped tool-call
// rows, and centered event lines. Internal items (reasoning, checkpoints) stay hidden.

export type Entry =
  | { kind: "date"; id: string; at: string }
  | { kind: "user"; id: string; text: string; attachments: any[]; at: string; replyTo: ReplyQuote | null; runId: string | null; messageId?: string }
  | { kind: "thread-report"; id: string; at: string; title: string; summary: string; text: string; sender: ReportSender | null }
  | { kind: "bot"; id: string; text: string; at: string; streaming: boolean; attachments: any[]; runId: string | null }
  | { kind: "voice-call"; id: string; seconds: number; at: string }
  | { kind: "event"; id: string; at?: string; icon?: "routine" | "memory" | "rename" | "send" | "task" | "stop" | "file" | "vault"; text: string; strong?: string; bot?: Bot | null }
  | { kind: "routine-report"; id: string; at: string; title: string; summary: string; threadId: string | null; state: "finished" | "passed" | "failed" | "stopped" | "waiting" | "running" | "unavailable"; bot: string }
  | { kind: "bot-event"; id: string; at?: string; direction: "sent" | "received"; messageId: string; bots: Bot[]; runId: string | null; count: number }
  | { kind: "approval"; id: string; item: TurnItem; request?: RuntimeRequest }
  | { kind: "question"; id: string; item: TurnItem; request?: RuntimeRequest }
  | { kind: "secret"; id: string; item: TurnItem }
  | { kind: "mcp-sign-in"; id: string; notice: McpSignInNotice }
  | { kind: "subagent"; id: string; item: TurnItem }
  | { kind: "plan"; id: string; item: TurnItem }
  | { kind: "file"; id: string; path: string; item: TurnItem }
  | { kind: "image"; id: string; item: TurnItem; index: number }
  | { kind: "page"; id: string; attachmentId: string; artifactPath?: string; title: string; heights: [number, number][]; height: number }
  | { kind: "mcp-app"; id: string; server: string; html?: string; resourceUri?: string; title: string; height?: number }
  | { kind: "workflow"; id: string; workflow: WorkflowView }
  | { kind: "error"; id: string; message: string; detail?: string; link?: { href: string; label: string } }
  /** T3's link, move and feedback cards, and any newer `*_request` this client hands off to T3 Code. */
  | { kind: "card"; id: string; item: TurnItem }
  /** A centered marker for T3's timeline items: a created thread, a fork, a context handoff, a compaction, a notice. */
  | { kind: "timeline"; id: string; at?: string; icon: TimelineIcon; text: string; strong?: string; detail?: string; truncated?: boolean; tone?: "danger"; open?: { threadId: string; label: string } }
  /** An item newer than this client: never dropped silently, it says what it is and opens in T3 Code. */
  | { kind: "unknown"; id: string; at?: string; item: TurnItem }
  | { kind: "model-switch"; id: string; at: string; text: string }
  | { kind: "automated"; id: string; at: string; fromBot: Bot | null; message: AutomatedMessage }
  | { kind: "tool-group"; id: string; at?: string; runId: string | null; calls: ToolCallSummary[] };

export type TimelineIcon = "thread" | "fork" | "handoff" | "compaction" | "notice";

/** The thread a report came from: `environmentId` is set when it ran on another machine. */
export type ReportSender = { threadId: string; environmentId: string | null };

type Ctx = {
  bot: Bot;
  botsByThread: Map<string, Bot>;
  tasks: ScheduledTask[];
  requests: Record<string, RuntimeRequest>;
  /** Vault login id → its site, for "Filling vault login for …" lines. */
  vaultSites?: Record<string, string>;
  voiceCalls?: { at: string; seconds: number }[];
  /** First message on a new model or effort → the divider above it. */
  modelSwitches?: Map<string, string>;
  /** A routine's last report, shown as a line in the Bot's chat without waking it. */
  routineReports?: { id: string; at: string; title: string; summary: string; threadId: string | null; state: "finished" | "passed" | "failed" | "stopped" | "waiting" | "running" | "unavailable"; bot: string }[];
  /** A local thread's title, for reports from threads that aren't Bots. */
  threadTitle?: (threadId: string) => string | undefined;
  /** The T3 thread shown (no machine prefix): a card from another thread (a fork's inherited one) is answered there. */
  threadId?: string;
  environmentId?: string;
  /** Whether to include grouped tool/command call rows in the built timeline (defaults to true for direct callers). */
  includeToolCalls?: boolean;
};

const SENDER_PREFIX = /^From ([^:\n]{1,60}):\s*/;

/** T3 marks a message sent from a thread on another machine with `linkedSender`. */
function linkedSender(item: TurnItem): { threadId: string; environmentId: string; title: string | null } | null {
  const value = item.linkedSender;
  if (!value || typeof value !== "object" || typeof value.threadId !== "string" || !value.threadId || typeof value.environmentId !== "string" || !value.environmentId) return null;
  return { threadId: value.threadId, environmentId: value.environmentId, title: typeof value.title === "string" && value.title.trim() ? value.title.trim() : null };
}

/** The report's first line, without markdown marks, short enough for one line. */
export function reportSummary(text: string) {
  const line = text.split("\n").map((part) => part.replace(/^\s*(?:#{1,6}\s+|>\s*)+/, "").replace(/\*\*|__|`/g, "").replace(/\s+/g, " ").trim()).find(Boolean) ?? "";
  return line.length > 80 ? `${line.slice(0, 79).trimEnd()}…` : line;
}

const toolName = (i: TurnItem) => String(i.toolName ?? i.tool ?? i.name ?? "");
const shortTool = shortToolName;

function parseInput(i: TurnItem): any {
  const v = i.input;
  if (typeof v === "string") {
    try {
      return JSON.parse(v);
    } catch {
      return v;
    }
  }
  return v ?? {};
}

function relPath(fileName: string, root: string) {
  return fileName.startsWith(root) ? fileName.slice(root.length).replace(/^\/+/, "") : fileName.replace(/^\.\//, "");
}

const effortOf = (selection: ModelSelection) => selection.options?.find((option) => REASONING_SELECT_DESCRIPTOR_IDS.has(option.id))?.value;
const effortName = (value: unknown) => {
  const effort = String(value);
  return effort === "xhigh" ? "Extra high" : `${effort[0]?.toUpperCase() ?? ""}${effort.slice(1)}`;
};

/** Every run records its model, so this works on any T3 and for old conversations too. */
export function modelSwitches(runs: Run[], modelName: (selection: ModelSelection) => string) {
  const switches = new Map<string, string>();
  const ordered = runs.filter((run) => run.status !== "queued" && run.modelSelection && run.userMessageId).sort((a, b) => a.ordinal - b.ordinal);
  ordered.forEach((run, index) => {
    const before = ordered[index - 1]?.modelSelection, after = run.modelSelection;
    if (!before) return;
    const model = before.instanceId !== after.instanceId || before.model !== after.model;
    const from = effortOf(before), to = effortOf(after);
    const effort = from !== undefined && to !== undefined && from !== to;
    if (!model && !effort) return;
    const side = (selection: ModelSelection, level: unknown) => [model ? modelName(selection) : "", effort ? effortName(level) : ""].filter(Boolean).join(" ");
    switches.set(run.userMessageId!, `${side(before, from)} → ${side(after, to)}`);
  });
  return switches;
}

/**
 * Some agents (Antigravity) send the command under a name T3 doesn't read, so the approval's
 * prompt is only the tool's title ("Ran command"). The command item for the same native tool
 * call carries the command as `input`; show that instead.
 */
function withCommandText(approval: TurnItem, commandInputs: Map<string, { input: string; title: string | null } | null>): TurnItem {
  if (approval.requestKind !== "command" || approval.nativeItemRef?.driver !== "antigravity") return approval;
  const key = commandKey(approval);
  const tool = key ? commandInputs.get(key) : undefined;
  if (!tool || (approval.prompt && approval.prompt !== tool.title)) return approval;
  return { ...approval, prompt: tool.input };
}

/** One tool call: same run, same driver, same native id. A card the user approves must never borrow another call's command. */
function commandKey(item: TurnItem): string | null {
  const ref = item.nativeItemRef;
  return typeof ref?.nativeId === "string" && ref.nativeId ? JSON.stringify([item.runId ?? null, ref.driver ?? null, ref.nativeId]) : null;
}

export function buildEntries(items: TurnItem[], ctx: Ctx): Entry[] {
  const sorted = [...items].sort((a, b) => a.ordinal - b.ordinal || (a.startedAt ?? "").localeCompare(b.startedAt ?? ""));
  // null marks an ambiguous key (two command items for one call): such approvals keep their own text.
  const commandInputs = new Map<string, { input: string; title: string | null } | null>();
  for (const item of items) {
    const key = commandKey(item);
    if (item.type === "command_execution" && key && typeof item.input === "string" && item.input.trim()) {
      commandInputs.set(key, commandInputs.has(key) ? null : { input: item.input, title: item.title });
    }
  }
  // T3 can append the resumed message before the question's answer update.
  // Fold only messages whose answer card is actually present, in any order.
  const answeredMessages = new Set(items.flatMap((item) => {
    const id = questionAnswerMessageId(item);
    return id ? [id] : [];
  }));
  const out: Entry[] = [];
  // Runs that showed a page inline, even when a later render of the same file replaced its card.
  const pageRuns = new Set<string>();
  const memoryRuns = new Set<string>();
  const filesSeen = new Set<string>();
  const fillsSeen = new Set<string>();
  const unknownSeen = new Set<string>();
  let peerIds = new Set<string>();

  function addPeer(peer: Bot, id: string, messageId: string, direction: "sent" | "received", runId: string | null, at?: string) {
    // Adjacent peer rows merge even when tool calls sit between them in the projection.
    let prevIndex = out.length - 1;
    while (prevIndex >= 0 && out[prevIndex].kind === "tool-group") prevIndex--;
    const prev = prevIndex >= 0 ? out[prevIndex] : undefined;
    if (prev?.kind === "bot-event" && prev.bots[0].slug === peer.slug && (!at || !startsDay(at, prev.at))) {
      peerIds.add(messageId);
      prev.count = peerIds.size;
      prev.messageId = messageId;
      prev.direction = direction;
    } else {
      peerIds = new Set([messageId]);
      out.push({ kind: "bot-event", id, at, direction, messageId, bots: [peer], runId, count: 1 });
    }
  }

  function addToolCall(item: TurnItem) {
    if (ctx.includeToolCalls === false) return;
    const summary = toToolCallSummary(item, ctx.bot.workspaceRoot);
    if (!summary) return;
    const prev = out[out.length - 1];
    const sameRun = !item.runId || !prev || prev.kind !== "tool-group" || !prev.runId || prev.runId === item.runId;
    const sameDay = !summary.at || !prev || prev.kind !== "tool-group" || !startsDay(summary.at, prev.at);
    if (prev?.kind === "tool-group" && sameRun && sameDay) {
      prev.calls.push(summary);
    } else {
      out.push({
        kind: "tool-group",
        id: `tool-group-${summary.id}`,
        ...(summary.at ? { at: summary.at } : {}),
        runId: item.runId ?? null,
        calls: [summary],
      });
    }
  }

  for (const i of sorted) {
    switch (i.type) {
      case "user_message": {
        if (answeredMessages.has(i.messageId)) break;
        // T3 Code's own `/compact` before the prompt cache expires: its compaction item marks it.
        if (typeof i.idleCompaction === "string") break;
        if (!i.text && !(i.attachments?.length > 0)) break;
        const at = i.startedAt ?? i.updatedAt;
        const switched = ctx.modelSwitches?.get(i.messageId);
        if (switched) out.push({ kind: "model-switch", id: `model-${i.id}`, at, text: switched });
        // T3 marks where a fresh session began (`/clear`, or a routine that starts fresh each run).
        if (i.freshContext === true) out.push({ kind: "model-switch", id: `fresh-${i.id}`, at, text: "New session" });
        if (i.scheduledTaskId) {
          const task = ctx.tasks.find((t) => t.id === i.scheduledTaskId);
          out.push({ kind: "event", id: i.id, at, icon: "routine", text: "Running routine", strong: task?.title ?? "Routine" });
          break;
        }
        const automated = automatedMessage(i);
        if (automated) {
          out.push({ kind: "automated", id: i.id, at, fromBot: [...ctx.botsByThread.values()].find((bot) => bot.name === automated.from) ?? null, message: automated });
          break;
        }
        const peer = i.senderThreadId ? ctx.botsByThread.get(i.senderThreadId) ?? null : null;
        const linked = linkedSender(i);
        const fromAgent = i.createdBy === "agent" || i.senderThreadId || linked;
        if (fromAgent) {
          if (peer) {
            addPeer(peer, `peer-h-${i.id}`, i.messageId || i.id, "received", i.runId, at);
            break;
          }
          // Launched threads, delegated tasks and threads on other machines report back as one line that opens.
          const raw = i.text ?? "";
          const sender: ReportSender | null = linked ? { threadId: linked.threadId, environmentId: linked.environmentId }
            : typeof i.senderThreadId === "string" && i.senderThreadId ? { threadId: i.senderThreadId, environmentId: null } : null;
          const known = linked?.title ?? (sender && !sender.environmentId ? ctx.threadTitle?.(sender.threadId) : undefined);
          // A known title wins; only its own "From <title>:" or "From <title>." lead is cut from the summary.
          // Otherwise "From <name>:" names the sender.
          const lead = known ? new RegExp(`^From ${known.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[:.]\\s*`, "i").exec(raw) : SENDER_PREFIX.exec(raw);
          const title = known || lead?.[1]?.trim() || "Another thread";
          const body = lead ? raw.slice(lead[0].length) : raw;
          out.push({ kind: "thread-report", id: i.id, at, title, summary: reportSummary(body), text: raw, sender });
          break;
        }
        // T3 inlines attachment references as markdown images; the attachments render on their own.
        const { quote, text } = parseReply((i.text ?? "")
          .replace(/!\[[^\]]*\]\(t3-context:\/\/[^)]*\)/g, "")
          .replace(/^Ultrathink:\s*/i, "")
          .trim());
        out.push({ kind: "user", id: i.id, text, attachments: i.attachments ?? [], at, replyTo: quote, runId: i.runId, ...(typeof i.messageId === "string" && i.messageId ? { messageId: i.messageId } : {}) });
        break;
      }
      case "assistant_message": {
        if (!i.text && !(i.attachments?.length > 0)) break;
        const at = i.startedAt ?? i.updatedAt;
        // Split on blank-line-separated "message breaks" the agent marks with a lone '---'? Keep one bubble per message.
        out.push({ kind: "bot", id: i.id, text: i.text ?? "", at, streaming: Boolean(i.streaming), attachments: i.attachments ?? [], runId: i.runId });
        break;
      }
      case "approval_request":
        out.push({ kind: "approval", id: i.id, item: withCommandText(i, commandInputs), request: findRequest(ctx.requests, i.requestId) });
        break;
      case "user_input_request":
        out.push({ kind: "question", id: i.id, item: i, request: findRequest(ctx.requests, i.requestId) });
        break;
      case "secret_request":
        out.push({ kind: "secret", id: i.id, item: i });
        break;
      case "system_notice": {
        // A fork can carry a notice from its parent. Only the original conversation owns the action.
        const notice = signInNotice(i, ctx.environmentId);
        if (notice && (!ctx.threadId || askedHere(i, ctx.threadId))) {
          out.push({ kind: "mcp-sign-in", id: i.id, notice });
        } else if (typeof i.message === "string" && i.message.trim()) {
          // T3 shows every notice in its work log; one without a level predates levels and is a warning.
          out.push({ kind: "timeline", id: i.id, at: i.startedAt ?? i.updatedAt, icon: "notice", text: i.message.trim(), ...(i.level === "error" ? { tone: "danger" as const } : {}) });
        }
        break;
      }
      case "link_request":
      case "handoff_request":
      case "feedback_request":
        out.push({ kind: "card", id: i.id, item: i });
        break;
      case "thread_created":
        if (typeof i.targetThreadId === "string" && i.targetThreadId) {
          out.push({ kind: "timeline", id: i.id, at: i.startedAt ?? i.updatedAt, icon: "thread", text: "Created thread", ...(i.title ? { strong: String(i.title) } : {}), open: { threadId: i.targetThreadId, label: "Open chat" } });
        }
        break;
      case "fork": {
        const fromRun = i.source?.type === "run" && typeof i.source.threadId === "string";
        const related = fromRun ? i.source.threadId : typeof i.targetThreadId === "string" ? i.targetThreadId : null;
        out.push({ kind: "timeline", id: i.id, at: i.startedAt ?? i.updatedAt, icon: "fork", text: fromRun ? "Forked from conversation" : "Conversation fork",
          ...(related ? { open: { threadId: related, label: fromRun ? "Open source conversation" : "Open fork" } } : {}) });
        break;
      }
      case "handoff": {
        // A context handoff between harnesses or models in this thread, not a move to another machine.
        const from = [...new Set((Array.isArray(i.fromModelSelections) ? i.fromModelSelections : []).map((selection: any) => selection?.model).filter((model: unknown) => typeof model === "string" && model))];
        const to = typeof i.toModel === "string" && i.toModel ? i.toModel : null;
        const pending = i.status === "pending" || i.status === "running" || i.status === "waiting";
        out.push({ kind: "timeline", id: i.id, at: i.startedAt ?? i.updatedAt, icon: "handoff", text: i.status === "failed" ? "Context handoff failed" : pending ? "Context handoff pending" : "Context handoff",
          ...(to ? { detail: from.length ? `${from.join(", ")} → ${to}` : `→ ${to}` } : {}), ...(i.status === "failed" ? { tone: "danger" as const } : {}) });
        break;
      }
      case "compaction": {
        const line = compactionLine(i);
        out.push({ kind: "timeline", id: i.id, at: i.startedAt ?? i.updatedAt, icon: "compaction", ...line });
        break;
      }
      case "notification": {
        const line = notificationLine(i);
        out.push({ kind: "timeline", id: i.id, at: i.startedAt ?? i.updatedAt, icon: "notice", text: line.text,
          ...(line.outcome ? { strong: line.outcome } : {}), ...(line.detail ? { detail: line.detail, truncated: line.truncated } : {}), ...(i.outcome === "failed" ? { tone: "danger" as const } : {}) });
        break;
      }
      case "subagent":
        out.push({ kind: "subagent", id: i.id, item: i });
        break;
      case "mcp_app":
      case "mcp_app_widget": {
        const widget = mcpAppOf(i);
        if (widget) out.push({ kind: "mcp-app", id: i.id, ...widget });
        break;
      }
      case "workflow":
      case "durable_workflow": {
        const workflow = workflowOf(i);
        if (workflow) out.push({ kind: "workflow", id: i.id, workflow });
        break;
      }
      case "todo_list": {
        // Keep only the latest snapshot for a given checklist (by planId, or within the same run),
        // placed at its latest position so continuing the same checklist in a new turn stays visible.
        const planKey = typeof i.planId === "string" && i.planId ? i.planId : null;
        const previousIndex = out.findLastIndex(
          (entry) =>
            entry.kind === "plan" &&
            entry.item.type === "todo_list" &&
            ((planKey && entry.item.planId === planKey) ||
              (!planKey && i.runId && entry.item.runId === i.runId)),
        );
        if (previousIndex >= 0) {
          const [previous] = out.splice(previousIndex, 1);
          out.push({ kind: "plan", id: previous.id, item: i });
        } else {
          out.push({ kind: "plan", id: i.id, item: i });
        }
        break;
      }
      case "proposed_plan":
        out.push({ kind: "plan", id: i.id, item: i });
        break;
      case "error":
        if (i.failure?.message) out.push({ kind: "error", id: i.id, message: i.failure.message, ...errorExtras(i) });
        break;
      case "run_interrupt_result":
        out.push({ kind: "event", id: i.id, icon: "stop", text: "Stopped" });
        break;
      case "file_change": {
        if (i.status === "failed" || i.status === "error") {
          addToolCall(i);
          break;
        }
        if (i.status !== "completed") break;
        const p = relPath(String(i.fileName ?? ""), ctx.bot.workspaceRoot);
        // A Bot made from a project keeps its memory and library in .bot/.
        const own = ctx.bot.adopted ? ".bot/" : "";
        const other = /\/([a-z0-9][a-z0-9-]*)\/\.bot\/bot\.json$/.exec(String(i.fileName ?? ""));
        if (p !== ".bot/bot.json" && other && /createdBy/.test(String(i.newStr ?? i.diffStr ?? ""))) {
          const created = [...ctx.botsByThread.values()].find((b) => b.slug === other[1]) ?? null;
          const m = /"name"\s*:\s*"([^"]{1,80})"/.exec(String(i.newStr ?? i.diffStr ?? ""));
          out.push({ kind: "event", id: i.id, icon: "task", text: "Created", strong: created?.name ?? m?.[1] ?? other[1], bot: created });
          break;
        }
        if (p === ".bot/bot.json") {
          const m = /"name"\s*:\s*"([^"]{1,80})"/.exec(String(i.newStr ?? i.diffStr ?? ""));
          if (m) out.push({ kind: "event", id: i.id, icon: "rename", text: "Renamed to", strong: m[1] });
          break;
        }
        if (p.startsWith(`${own}memory/`)) {
          const key = i.runId ?? i.id;
          if (memoryRuns.has(key)) break;
          memoryRuns.add(key);
          out.push({ kind: "event", id: i.id, icon: "memory", text: "Updated memory for", strong: ctx.bot.name, bot: ctx.bot });
          break;
        }
        if (p.startsWith(`${own}library/`)) {
          const key = `${i.runId}:${p}`;
          if (filesSeen.has(key)) break;
          filesSeen.add(key);
          out.push({ kind: "file", id: i.id, path: p, item: i });
          break;
        }
        addToolCall(i);
        break;
      }
      case "dynamic_tool":
      case "tool_call":
      case "mcp_tool_call": {
        const name = shortTool(toolName(i));
        const input = parseInput(i);
        // Never surface vault or secret-handling tool payloads in grouped tool rows.
        if (/vault_(?:save|fill)_|request_secret/i.test(name)) {
          if (i.status === "failed") break;
          if (/vault_save_(login|contact)$/.test(name)) {
            const out_ = outputText(i);
            if (i.status !== "completed" || !/"saved"\s*:\s*true/.test(out_)) break;
            const strong = name.endsWith("contact") ? "contact info" : (/"title"\s*:\s*"([^"]{1,200})"/.exec(out_)?.[1] ?? /"site"\s*:\s*"([^"]{1,200})"/.exec(out_)?.[1] ?? "a login");
            out.push({ kind: "event", id: i.id, icon: "vault", text: "Saved to Vault", strong });
          } else if (/vault_fill_(password|username)$/.test(name)) {
            const out_ = outputText(i);
            if (i.status === "completed" && !/"filled"\s*:\s*true/.test(out_)) break;
            const key = `${i.runId}:${input?.loginId}`;
            if (fillsSeen.has(key)) break;
            fillsSeen.add(key);
            const site = /"site"\s*:\s*"([^"]{1,200})"/.exec(out_)?.[1] ?? ctx.vaultSites?.[input?.loginId] ?? "a site";
            out.push({ kind: "event", id: i.id, icon: "vault", text: "Filling vault login for", strong: site });
          }
          break;
        }
        if (i.status === "failed" || i.status === "error") {
          addToolCall(i);
          break;
        }
        if (name === "t3_project_update" && input?.title) {
          out.push({ kind: "event", id: i.id, icon: "rename", text: "Renamed to", strong: input.title });
          break;
        }
        if (name === "schedule_task" && i.status === "completed") {
          out.push({ kind: "event", id: i.id, icon: "routine", text: "Created routine", strong: input?.title ?? input?.name ?? "routine" });
          break;
        }
        if (name === "t3_thread_send") {
          const delivery = botDelivery(i);
          const target = delivery && ctx.botsByThread.get(delivery.recipientThreadId);
          if (target) {
            addPeer(target, i.id, delivery.id, "sent", i.runId, delivery.at);
            break;
          }
          break;
        }
        if (name.endsWith("html_render") && i.status === "completed" && pageOf(i)) {
          const page = pageOf(i)!;
          if (i.runId) pageRuns.add(i.runId);
          const path = typeof input?.path === "string" && input.path.startsWith("/") ? input.path : undefined;
          const previous = path ? out.findIndex((entry) => entry.kind === "page" && entry.artifactPath === path) : -1;
          const card: Extract<Entry, { kind: "page" }> = { kind: "page", id: previous >= 0 ? out[previous].id : i.id, attachmentId: page.attachmentId, artifactPath: path, title: page.title ?? "", heights: page.heights ?? [], height: page.height ?? 480 };
          if (previous >= 0) out[previous] = card; else out.push(card);
          break;
        }
        if (i.status === "completed") {
          const widget = mcpAppOf(i);
          if (widget) {
            out.push({ kind: "mcp-app", id: i.id, ...widget });
            break;
          }
        }
        if (/^preview_(snapshot|screenshot)/.test(name) && i.status === "completed" && hasImage(i)) {
          out.push({ kind: "image", id: i.id, item: i, index: 0 });
          addToolCall(i);
          break;
        }
        addToolCall(i);
        break;
      }
      case "command_execution":
      case "file_search":
      case "web_search":
        addToolCall(i);
        break;
      // Kept internal, as T3 Code keeps them: checkpoints fold into its diff view, reasoning into thinking.
      case "checkpoint": case "reasoning": case "run_interrupt_request":
        break;
      default: {
        if (typeof i.type !== "string") break;
        if (isUnknownRequest(i.type)) {
          out.push({ kind: "card", id: i.id, item: i });
          break;
        }
        if (KNOWN_ITEM_TYPES.has(i.type) || typeof i.type !== "string") break;
        // One line per new kind and run: a newer T3 Code may write many of a kind this client doesn't know.
        const key = `${i.type}:${i.runId ?? ""}`;
        if (unknownSeen.has(key)) break;
        unknownSeen.add(key);
        out.push({ kind: "unknown", id: i.id, at: i.startedAt ?? i.updatedAt, item: i });
        break;
      }
    }
  }
  // A run that showed a page inline doesn't also need a card for the copy it saved to the Library.
  // Also drop earlier-turn todo_list checklists once a newer user message started a subsequent turn.
  const lastUserIndex = out.findLastIndex((e) => e.kind === "user");
  const entries = out.filter((e, index) => {
    if (e.kind === "file" && e.path.endsWith(".html") && !!e.item.runId && pageRuns.has(e.item.runId)) return false;
    if (e.kind === "plan" && e.item.type === "todo_list" && lastUserIndex >= 0 && index < lastUserIndex) return false;
    return true;
  });
  // Keep T3's ordinal order and merge the separately recorded events by instant.
  const events: Extract<Entry, { kind: "voice-call" | "routine-report" }>[] = [
    ...(ctx.voiceCalls ?? []).map((call) => ({ kind: "voice-call" as const, id: `voice-${call.at}`, ...call })),
    ...(ctx.routineReports ?? []).map((report) => ({ kind: "routine-report" as const, ...report, id: `routine-report:${report.id}` })),
  ];
  const timed = events.filter((event) => Number.isFinite(Date.parse(event.at)))
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const timeline: Entry[] = [];
  let lastAt: string | undefined;
  const append = (entry: Entry) => {
    if ("at" in entry && entry.at && Number.isFinite(Date.parse(entry.at))) {
      if (startsDay(entry.at, lastAt)) timeline.push({ kind: "date", id: `date-${entry.id}`, at: entry.at });
      lastAt = entry.at;
    }
    timeline.push(entry);
  };
  let nextEvent = 0;
  for (const entry of entries) {
    const at = "at" in entry && entry.at ? Date.parse(entry.at) : NaN;
    while (nextEvent < timed.length && Date.parse(timed[nextEvent].at) < at) append(timed[nextEvent++]);
    append(entry);
  }
  for (const event of timed.slice(nextEvent)) append(event);
  for (const event of events) if (!Number.isFinite(Date.parse(event.at))) append(event);
  // A Bot can keep posting after it asks; an open question or card stays last so the user can find it.
  const open = (e: Entry) => (e.kind === "question" && requestStatus(e.item, e.request) === "pending")
    || (e.kind === "card" && (!ctx.threadId || askedHere(e.item, ctx.threadId)) && cardState(e.item).kind === "pending");
  return [...timeline.filter((e) => !open(e)), ...timeline.filter(open)];
}

/** What T3's provider failure adds: a retry in progress, when a usage limit resets, Google's verification page. */
function errorExtras(i: TurnItem): { detail?: string; link?: { href: string; label: string } } {
  const parts: string[] = [];
  const retry = i.retry;
  if (retry && typeof retry.attempt === "number") parts.push(typeof retry.maxAttempts === "number" ? `Retrying (attempt ${retry.attempt} of ${retry.maxAttempts})` : `Retrying (attempt ${retry.attempt})`);
  const reset = typeof i.failure?.resetAt === "string" ? new Date(i.failure.resetAt) : null;
  if (reset && Number.isFinite(reset.getTime())) parts.push(`Resets ${reset.toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" })}`);
  const url = typeof i.failure?.verificationUrl === "string" && /^https:\/\/accounts\.google\.com\//.test(i.failure.verificationUrl) ? i.failure.verificationUrl : null;
  return { ...(parts.length ? { detail: parts.join(" · ") } : {}), ...(url ? { link: { href: url, label: "Verify your Google account" } } : {}) };
}

/** A tool's output as text, whatever shape the runtime stored it in (escaped JSON included). */
function outputText(i: TurnItem): string {
  const o = i.output;
  if (o == null) return "";
  const s = typeof o === "string" ? o : JSON.stringify(o);
  return s.replace(/\\"/g, '"');
}

/** html_render stores the page as an attachment and reports its height at several widths. */
function pageOf(i: TurnItem): { attachmentId: string; title?: string; height?: number; heights?: [number, number][] } | null {
  let out = i.output;
  if (typeof out === "string") {
    try {
      out = JSON.parse(out);
    } catch {
      return null;
    }
  }
  const page = out?.htmlRender;
  return page && typeof page.attachmentId === "string" ? page : null;
}

/** Extract an MCP App interactive widget payload from a native MCP App item or an MCP tool call result. */
function mcpAppOf(i: TurnItem): { server: string; html?: string; resourceUri?: string; title: string; height?: number } | null {
  const fullTool = toolName(i);
  const mcpServerMatch = /^mcp__([^_][^]*?)__/.exec(fullTool);
  const nativeWidgetItem = i.type === "mcp_app" || i.type === "mcp_app_widget";
  const nativeEnvelope = i.mcpApp && typeof i.mcpApp === "object" ? (i.mcpApp as Record<string, unknown>) : null;
  // Derive the MCP server strictly from trusted item metadata or the `mcp__<server>__` tool prefix —
  // never let untrusted tool output JSON redirect widget RPC calls to another connected MCP server.
  const trustedServer = (typeof i.server === "string" && i.server.trim())
    || mcpServerMatch?.[1]
    || (nativeEnvelope && typeof nativeEnvelope.server === "string" ? nativeEnvelope.server.trim() : "")
    || "";
  if (!trustedServer) return null;

  const isMcpToolCall = Boolean((typeof i.server === "string" && i.server.trim()) || mcpServerMatch);
  let out = i.output;
  if (isMcpToolCall && typeof out === "string") {
    try { out = JSON.parse(out); } catch { out = null; }
  }
  const raw = nativeEnvelope
    ?? (nativeWidgetItem ? i : null)
    ?? (isMcpToolCall && out && typeof out === "object" && out.mcpApp && typeof out.mcpApp === "object" ? out.mcpApp : null)
    ?? (isMcpToolCall && out && typeof out === "object" && out._meta?.ui && typeof out._meta.ui === "object" ? out._meta.ui : null);
  if (!raw || typeof raw !== "object") return null;
  const html = typeof raw.html === "string" ? raw.html : undefined;
  const resourceUri = typeof raw.resourceUri === "string" ? raw.resourceUri : typeof raw.uri === "string" ? raw.uri : undefined;
  if (!html && !resourceUri) return null;
  const title = (typeof raw.title === "string" && raw.title.trim()) || (typeof i.title === "string" && i.title.trim()) || "App";
  const height = typeof raw.height === "number" && Number.isFinite(raw.height) && raw.height > 0 ? raw.height : undefined;
  return { server: trustedServer, ...(html !== undefined ? { html } : {}), ...(resourceUri !== undefined ? { resourceUri } : {}), title, ...(height !== undefined ? { height } : {}) };
}

/** Extract a durable workflow view from a workflow turn item. */
function workflowOf(i: TurnItem): WorkflowView | null {
  const raw = (i.workflow && typeof i.workflow === "object" ? i.workflow : i) as Record<string, unknown>;
  const id = typeof raw.id === "string" && raw.id ? raw.id : i.id;
  const title = typeof raw.title === "string" && raw.title.trim() ? raw.title.trim() : (typeof i.title === "string" && i.title.trim() ? i.title.trim() : "Workflow");
  const status = typeof raw.status === "string" && raw.status ? raw.status : (typeof i.status === "string" ? i.status : "running");
  const progress = typeof raw.progress === "number" && Number.isFinite(raw.progress) ? raw.progress : null;
  const rawSteps = Array.isArray(raw.steps) ? raw.steps : [];
  const steps = rawSteps.flatMap((entry, idx) => {
    if (!entry || typeof entry !== "object") return [];
    const s = entry as Record<string, unknown>;
    return [{
      id: typeof s.id === "string" && s.id ? s.id : `step-${idx}`,
      title: typeof s.title === "string" && s.title ? s.title : `Step ${idx + 1}`,
      status: typeof s.status === "string" && s.status ? s.status : "pending",
      hook: typeof s.hook === "string" && s.hook ? s.hook : null,
    }];
  });
  return { id, title, status, progress, steps };
}

function hasImage(i: TurnItem) {
  return Boolean(i.viewedImagePath) || (Array.isArray(i.outputImages) && i.outputImages.length > 0) || /"image"/.test(JSON.stringify(i.output ?? "").slice(0, 2000));
}

// ---------- live activity ----------
// One truthful line under the transcript: what the run is doing now, never a rotating filler phrase.
// Labels are message keys only; raw tool input or output never reaches the collapsed line.
const SEARCHING: MessageKey = "chat.activity.web";
const CONNECTED_APP: MessageKey = "chat.activity.app";
const TOOL_KEYS: [RegExp, MessageKey][] = [
  [/^preview_|browser|computer/, "chat.activity.computer"],
  [/web_search|web_fetch|search/, SEARCHING],
  [/schedule_task|scheduled_task/, "chat.activity.routine"],
  [/delegate_task|t3_thread_launch|t3_thread_send|task_status/, "chat.activity.otherBot"],
  [/request_secret/, "chat.activity.input"],
  [/vault_save/, "chat.activity.vault"],
  [/vault_fill/, "chat.activity.signIn"],
  [/^executor|mcp/, CONNECTED_APP],
  [/read|file/, "chat.activity.file"],
];
const LIVE_STATUSES = new Set(["running", "inProgress", "in_progress", "waiting", "pending", "started"]);
const FAILED_STATUSES = new Set(["failed", "error", "cancelled", "canceled", "interrupted", "declined"]);
const CODE_FILE = /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|sh|rb|java|kt|swift|c|cc|cpp|h|cs|php)$/i;
/** Steps kept for the details panel; the newest are the ones worth seeing. */
const MAX_STEPS = 6;

export type ActivityPhase = "preparing" | "working" | "paused" | "waiting-user" | "offline" | "catching-up" | "background";
export type ActivityStep = { id: string; key: MessageKey; state: "running" | "done" | "failed"; count: number; detail: string | null };
export type ActivityHelper = { id: string; title: string | null; progress: string | null };
export type ChatActivity = {
  phase: ActivityPhase;
  /** The collapsed label. */
  key: MessageKey;
  /** Recent steps of the live run, oldest first; repeated steps fold into one with a count. */
  steps: ActivityStep[];
  /** Helpers (subagents) still at work, from any run. */
  helpers: ActivityHelper[];
  /** Work the runtime still does after or beside the run (background tasks). */
  background: boolean;
  /** When the live run started, for the elapsed time in details. */
  startedAt: string | null;
};
export type ActivityInput = {
  items: readonly TurnItem[];
  /** The newest active (not queued) run, if any. */
  run: Run | null | undefined;
  /** The thread waits on the user: an approval, a question, a secret or a link card. */
  pendingRequest?: boolean;
  /** The rows are this device's saved copy; T3's snapshot has not landed yet. */
  stale?: boolean;
  /** No live connection: the browser is offline or the socket went away. */
  offline?: boolean;
  /** Show tool titles in details, as the transcript does with tool activity on. */
  toolDetails?: boolean;
};

const isLive = (status: unknown) => LIVE_STATUSES.has(String(status));

/** The label one turn item earns in the activity line, or null for items that are not work. */
function stepKey(item: TurnItem): MessageKey | null {
  switch (item.type) {
    case "reasoning":
      return "chat.activity.thinking";
    case "assistant_message":
      return "chat.activity.writing";
    case "command_execution":
      return item.title === "Workspace ready" ? "chat.streaming.preparing" : "chat.activity.commands";
    case "file_change":
      return CODE_FILE.test(String(item.fileName ?? "")) ? "chat.activity.code" : "chat.activity.files";
    case "web_search":
      return SEARCHING;
    case "file_search":
      return "chat.activity.searchFiles";
    case "subagent":
      return "chat.activity.helper";
    case "dynamic_tool":
    case "tool_call":
    case "mcp_tool_call": {
      const fullName = toolName(item);
      if (/(?:^|[._-])executor(?:$|[._-])/.test(fullName)) return CONNECTED_APP;
      const n = shortTool(fullName);
      return TOOL_KEYS.find(([re]) => re.test(n))?.[1] ?? "chat.activity.tool";
    }
    default:
      return null;
  }
}

const STEP_DETAIL_LIMIT = 2_000;
const HELPER_PROGRESS_LIMIT = 500;

function boundDetail(text: string, limit = STEP_DETAIL_LIMIT): string | null {
  const flat = text.replace(/\s+/g, " ").trim();
  if (!flat) return null;
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat;
}

const COMMAND_ACTIVITY_TOOL_RE = /^(?:run_command|bash|shell|exec|execute_command|terminal|run_shell_command|command)$/i;

/** A human detail for the expanded panel: a file's name, or full command/path/title when tool activity is shown. */
function stepDetail(item: TurnItem, toolDetails: boolean): string | null {
  if (item.type === "file_change") {
    const raw = String(item.fileName ?? "").trim();
    if (!raw) return null;
    if (toolDetails) return boundDetail(raw);
    const name = raw.split(/[\\/]/).pop()?.trim();
    return name ? boundDetail(name, 200) : null;
  }
  if (!toolDetails || item.type === "reasoning" || item.type === "assistant_message") return null;
  const input = parseInput(item);
  const inputObj = input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : null;
  const isCommandItem =
    item.type === "command_execution" ||
    ((item.type === "dynamic_tool" || item.type === "tool_call" || item.type === "mcp_tool_call") &&
      COMMAND_ACTIVITY_TOOL_RE.test(shortTool(toolName(item))));

  // Prefer the exact recorded command without clipping so long commands stay fully verifiable on expand.
  if (typeof item.command === "string" && item.command.trim()) return item.command;
  if (inputObj) {
    for (const key of ["command", "CommandLine", "cmd", "commandLine", "script"]) {
      const value = inputObj[key];
      if (typeof value === "string" && value.trim()) return value;
    }
  }
  if (typeof item.input === "string" && !inputObj && item.input.trim()) {
    return isCommandItem ? item.input : boundDetail(item.input);
  }
  if (isCommandItem && typeof item.title === "string" && item.title.trim()) {
    return item.title;
  }
  if (inputObj) {
    for (const key of ["path", "file_path", "filePath", "query", "pattern", "url"]) {
      const value = inputObj[key];
      if (typeof value === "string" && value.trim()) return boundDetail(value);
    }
  }
  if (typeof item.title === "string" && item.title.trim()) {
    return boundDetail(item.title);
  }
  if (typeof item.query === "string" && item.query.trim()) return boundDetail(item.query);
  if (typeof item.pattern === "string" && item.pattern.trim()) return boundDetail(item.pattern);
  return null;
}

function stepState(status: unknown): ActivityStep["state"] {
  return isLive(status) ? "running" : FAILED_STATUSES.has(String(status)) ? "failed" : "done";
}

/** Helpers still at work. They can outlive the run that started them. */
function liveHelpers(items: readonly TurnItem[]): ActivityHelper[] {
  const seen = new Set<string>();
  const helpers: ActivityHelper[] = [];
  for (const item of items) {
    if (item.type !== "subagent" || !isLive(item.status)) continue;
    const id = String(item.subagentId ?? item.id);
    if (seen.has(id)) continue;
    seen.add(id);
    const title = typeof item.title === "string" && item.title.trim() ? item.title.trim().slice(0, 200) : null;
    const progress = typeof item.progress === "string" ? boundDetail(item.progress, HELPER_PROGRESS_LIMIT) : null;
    helpers.push({ id, title, progress });
  }
  return helpers;
}

/**
 * What the activity line says now. Null when there is nothing to say: no live run, no request
 * waiting on the user and no helper at work. `background` from the runtime is added by
 * `withBackground`, so the transcript alone never claims background work.
 */
export function describeActivity({ items, run, pendingRequest = false, stale = false, offline = false, toolDetails = false }: ActivityInput): ChatActivity | null {
  const startedAt = run ? run.startedAt ?? run.requestedAt ?? null : null;
  const base = { steps: [] as ActivityStep[], helpers: [] as ActivityHelper[], background: false, startedAt };
  // A saved copy or a lost connection says nothing about now: name that instead of claiming progress.
  if (offline) return run || pendingRequest ? { ...base, phase: "offline", key: "chat.activity.offline" } : null;
  if (stale) return run || pendingRequest ? { ...base, phase: "catching-up", key: "chat.activity.catchingUp" } : null;
  const helpers = liveHelpers(items);
  if (pendingRequest) return { ...base, helpers, phase: "waiting-user", key: "chat.status.waiting" };
  if (!run) return helpers.length ? { ...base, helpers, startedAt: null, phase: "background", key: "chat.activity.background" } : null;
  if (run.status === "preparing" || run.status === "starting") return { ...base, helpers, phase: "preparing", key: "chat.streaming.preparing" };

  // This runs on every streamed update: one pass, no sort of the whole transcript.
  const own: { item: TurnItem; key: MessageKey }[] = [];
  let live: { item: TurnItem; key: MessageKey } | undefined, newest: { item: TurnItem; key: MessageKey } | undefined;
  for (const item of items) {
    if (item.runId !== run.id) continue;
    const key = stepKey(item);
    if (!key) continue;
    const entry = { item, key };
    own.push(entry);
    if (!newest || item.ordinal > newest.item.ordinal) newest = entry;
    if (isLive(item.status) && (!live || item.ordinal > live.item.ordinal)) live = entry;
  }
  own.sort((a, b) => a.item.ordinal - b.item.ordinal);
  const steps: ActivityStep[] = [];
  for (const { item, key } of own) {
    const state = stepState(item.status);
    // Finished thoughts and earlier replies are already in the chat or not worth a row.
    if (state === "done" && (item.type === "reasoning" || item.type === "assistant_message")) continue;
    const detail = stepDetail(item, toolDetails);
    const last = steps.at(-1);
    if (last && last.key === key && last.state === state && last.detail === detail) { last.count++; continue; }
    steps.push({ id: item.id, key, state, count: 1, detail });
  }
  const current = live ?? newest;
  if (run.status === "waiting") {
    return { ...base, helpers, steps: steps.slice(-MAX_STEPS), phase: "paused", key: helpers.length ? "chat.activity.helper" : "chat.activity.paused" };
  }
  return { ...base, helpers, steps: steps.slice(-MAX_STEPS), phase: "working", key: current?.key ?? "chat.activity.thinking" };
}

/** Adds what the runtime knows about background work; with no run, that alone is worth a line. */
export function withBackground(activity: ChatActivity | null, background: boolean): ChatActivity | null {
  if (!background) return activity;
  if (!activity) return { phase: "background", key: "chat.activity.background", steps: [], helpers: [], background: true, startedAt: null };
  // A saved copy or a lost connection can't vouch for background work either.
  if (activity.phase === "offline" || activity.phase === "catching-up") return activity;
  return activity.background ? activity : { ...activity, background: true };
}

/** Same words and details: the line need not re-render. */
export function sameActivity(a: ChatActivity | null, b: ChatActivity | null): boolean {
  return a === b || (!!a && !!b && JSON.stringify(a) === JSON.stringify(b));
}

export function isActiveRun(run: Run | undefined) {
  return Boolean(run && ["preparing", "queued", "starting", "running", "waiting"].includes(run.status));
}
