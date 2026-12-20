import { shortToolName } from "./botMessages";
import type { TurnItem } from "./types";
import { workspaceFileKind, workspaceFilePath, workspaceLinkPath } from "./workspaceLinks";

export type ToolCallCategory = "read" | "edit" | "command" | "search" | "tool";

/** One structured input argument, already formatted for display (bounded, secrets redacted). */
export type ToolCallInputField = { name: string; value: string };

/**
 * An image the tool looked at or produced. `url` is a raster `data:image/...;base64` source;
 * `workspace` is a workspace-relative image path; `tool-output` is the Nth image T3 keeps for the item.
 */
export type ToolCallImage =
  | { kind: "url"; src: string; alt: string }
  | { kind: "workspace"; path: string; alt: string }
  | { kind: "tool-output"; itemId: string; index: number; alt: string };

export type ToolCallSummary = {
  id: string;
  category: ToolCallCategory;
  name: string;
  /** Plain-English one-line summary, e.g. `Read site/wuhoo.js`, `Ran git status`, `Took a screenshot`. */
  label: string;
  status: "completed" | "failed";
  at?: string;
  filePath?: string;
  command?: string;
  /** Distinct script body when a command tool supplies both a command and a script. */
  script?: string;
  /** The full, untruncated thing the call acted on when it is not a file or command: a query, a URL, a title. */
  target?: string;
  exitCode?: number | null;
  diff?: string;
  additions?: number;
  deletions?: number;
  output?: string;
  error?: string;
  /** Structured input arguments not already shown as the command, path, target or diff. */
  input?: ToolCallInputField[];
  images?: ToolCallImage[];
  /** Optional pre-serialized raw log override; normally serialized lazily via `formatRawToolItem`. */
  raw?: string;
};

export type DiffLine = {
  kind: "hunk" | "add" | "del" | "ctx";
  text: string;
};

export type ShellOutputTail = {
  full: string;
  tail: string;
  totalLines: number;
  truncated: boolean;
  hiddenLines: number;
};

export const SHELL_OUTPUT_TAIL_LINES = 12;

const READ_TOOL_RE = /^(?:read_file|view_file|view_file_outline|view_code_item|open_file|cat|read|list_dir|find_by_name|glob|ls)$|(?:^|_)read_file$/;
const EDIT_TOOL_RE = /^(?:edit_file|write_file|write_to_file|replace_file_content|multi_replace_file_content|apply_patch|patch_file|str_replace|create_file|update_file|edit|write|notebook_edit)$/;
const COMMAND_TOOL_RE = /^(?:run_command|bash|shell|exec|execute_command|terminal|run_shell_command|command)$/;
const SEARCH_TOOL_RE = /^(?:grep|grep_search|ripgrep|rg|search_files|file_search|search|web_search|search_web|web_fetch|fetch)$/;

function relPath(fileName: string, root: string): string {
  const normalized = fileName.replaceAll("\\", "/");
  const normRoot = root.replaceAll("\\", "/").replace(/\/+$/, "");
  if (normRoot && normalized.startsWith(`${normRoot}/`)) return normalized.slice(normRoot.length + 1);
  return normalized.replace(/^\.\//, "");
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

/** First non-blank string, preserving its exact recorded characters without trimming. */
function firstNonBlankRaw(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) return value;
  }
  return undefined;
}

function rawString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string") return value;
  }
  return undefined;
}

function extractOutputText(item: TurnItem): string | undefined {
  const parts: string[] = [];
  if (typeof item.aggregatedOutput === "string" && item.aggregatedOutput) parts.push(item.aggregatedOutput);
  else if (typeof item.stdout === "string" || typeof item.stderr === "string") {
    if (typeof item.stdout === "string" && item.stdout) parts.push(item.stdout);
    if (typeof item.stderr === "string" && item.stderr) parts.push(item.stderr);
  }
  if (parts.length) return parts.join(parts[0].endsWith("\n") ? "" : "\n");

  const out = item.output ?? item.result;
  if (typeof out === "string") return out || undefined;
  const obj = asRecord(out);
  if (!obj) return undefined;
  if (typeof obj.output === "string" && obj.output) return obj.output;
  if (typeof obj.stdout === "string" || typeof obj.stderr === "string") {
    const combined = [typeof obj.stdout === "string" ? obj.stdout : "", typeof obj.stderr === "string" ? obj.stderr : ""].filter(Boolean);
    if (combined.length) return combined.join("\n");
  }
  if (typeof obj.text === "string" && obj.text) return obj.text;
  if (Array.isArray(obj.content)) {
    const texts = obj.content
      .map((block) => asRecord(block)?.text)
      .filter((text): text is string => typeof text === "string" && text.length > 0);
    if (texts.length) return texts.join("\n");
  }
  if (typeof obj.error === "string" && obj.error) return obj.error;
  if (typeof obj.message === "string" && obj.message) return obj.message;
  return undefined;
}

function extractExitCode(item: TurnItem): number | null | undefined {
  if (typeof item.exitCode === "number" && Number.isFinite(item.exitCode)) return item.exitCode;
  const out = asRecord(item.output);
  if (out && typeof out.exitCode === "number" && Number.isFinite(out.exitCode)) return out.exitCode;
  return undefined;
}

function isFailedItem(item: TurnItem, exitCode: number | null | undefined): boolean {
  if (item.status === "failed" || item.status === "error" || item.isError === true) return true;
  if (typeof exitCode === "number" && exitCode !== 0) return true;
  const out = asRecord(item.output);
  if (out && (out.isError === true || out._tag === "OrchestratorMcpFailure" || typeof out.error === "string")) return true;
  return false;
}

function isTerminalToolStatus(status: string): boolean {
  return status === "completed" || status === "failed" || status === "error";
}

/** Synthesize a clean unified diff from before/after strings when `diffStr` is absent. */
export function synthesizeUnifiedDiff(oldText: string, newText: string): string {
  const splitLines = (value: string) => {
    if (!value) return [];
    const normalized = value.replace(/\r\n/g, "\n");
    const lines = normalized.split("\n");
    if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
    return lines;
  };
  const a = splitLines(oldText);
  const b = splitLines(newText);
  if (!a.length && !b.length) return "";
  if (!a.length) return [`@@ -0,0 +1,${b.length} @@`, ...b.map((line) => `+${line}`)].join("\n");
  if (!b.length) return [`@@ -1,${a.length} +0,0 @@`, ...a.map((line) => `-${line}`)].join("\n");

  // Trim shared prefix & suffix to keep hunks compact.
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < a.length - prefix && suffix < b.length - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;

  const midA = a.slice(prefix, a.length - suffix);
  const midB = b.slice(prefix, b.length - suffix);
  if (!midA.length && !midB.length) return "";

  const ctxBefore = a.slice(Math.max(0, prefix - 2), prefix);
  const ctxAfter = a.slice(a.length - suffix, Math.min(a.length, a.length - suffix + 2));

  const diffBody: string[] = [];
  for (const line of ctxBefore) diffBody.push(` ${line}`);

  // Use exact LCS for moderately sized edits; fall back to block replace for huge edits.
  const m = midA.length;
  const n = midB.length;
  if (m * n <= 160_000) {
    const dp = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        dp[i][j] = midA[i] === midB[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midA[i] === midB[j]) {
        diffBody.push(` ${midA[i]}`);
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        diffBody.push(`-${midA[i]}`);
        i++;
      } else {
        diffBody.push(`+${midB[j]}`);
        j++;
      }
    }
    while (i < m) diffBody.push(`-${midA[i++]}`);
    while (j < n) diffBody.push(`+${midB[j++]}`);
  } else {
    for (const line of midA) diffBody.push(`-${line}`);
    for (const line of midB) diffBody.push(`+${line}`);
  }

  for (const line of ctxAfter) diffBody.push(` ${line}`);

  const oldStart = Math.max(1, prefix - ctxBefore.length + 1);
  const newStart = oldStart;
  const oldCount = ctxBefore.length + midA.length + ctxAfter.length;
  const newCount = ctxBefore.length + midB.length + ctxAfter.length;
  return [`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`, ...diffBody].join("\n");
}

/** Parse a unified diff string into syntax-colored lines (stripping git file header boilerplate). */
export function parseDiffLines(diff: string): DiffLine[] {
  if (!diff.trim()) return [];
  const raw = diff.replace(/\r\n/g, "\n").split("\n");
  if (raw.length > 1 && raw[raw.length - 1] === "") raw.pop();
  const lines: DiffLine[] = [];
  for (const line of raw) {
    if (line.startsWith("diff --git ") || line.startsWith("index ") || line.startsWith("--- ") || line.startsWith("+++ ")) {
      continue;
    }
    if (line.startsWith("@@")) lines.push({ kind: "hunk", text: line });
    else if (line.startsWith("+")) lines.push({ kind: "add", text: line });
    else if (line.startsWith("-")) lines.push({ kind: "del", text: line });
    else lines.push({ kind: "ctx", text: line });
  }
  return lines;
}

export function countDiffChanges(diff: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const line of parseDiffLines(diff)) {
    if (line.kind === "add") additions++;
    else if (line.kind === "del") deletions++;
  }
  return { additions, deletions };
}

/** Return the last N lines of shell output with exact truncation metadata. */
export function tailShellOutput(output: string, limit = SHELL_OUTPUT_TAIL_LINES): ShellOutputTail {
  const normalized = output.replace(/\r\n/g, "\n");
  const trimmedTrailingNewline = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
  if (!trimmedTrailingNewline) {
    return { full: "", tail: "", totalLines: 0, truncated: false, hiddenLines: 0 };
  }
  const lines = trimmedTrailingNewline.split("\n");
  const totalLines = lines.length;
  if (totalLines <= limit) {
    return { full: trimmedTrailingNewline, tail: trimmedTrailingNewline, totalLines, truncated: false, hiddenLines: 0 };
  }
  const tail = lines.slice(-limit).join("\n");
  return {
    full: trimmedTrailingNewline,
    tail,
    totalLines,
    truncated: true,
    hiddenLines: totalLines - limit,
  };
}

/** Stable ordering that surfaces failed tool calls first while preserving relative order. */
export function orderToolCallsErrorsFirst(calls: readonly ToolCallSummary[]): ToolCallSummary[] {
  const failed: ToolCallSummary[] = [];
  const ok: ToolCallSummary[] = [];
  for (const call of calls) {
    if (call.status === "failed") failed.push(call);
    else ok.push(call);
  }
  return [...failed, ...ok];
}

function pluralize(count: number, one: string, many: string): string {
  return count === 1 ? `1 ${one}` : `${count} ${many}`;
}

function formatCategoryCount(category: ToolCallCategory, count: number): string {
  switch (category) {
    case "read":
      return `Read ${pluralize(count, "file", "files")}`;
    case "edit":
      return `Edited ${pluralize(count, "file", "files")}`;
    case "command":
      return `Ran ${pluralize(count, "command", "commands")}`;
    case "search":
      return count === 1 ? "1 search" : `${count} searches`;
    case "tool":
      return `Used ${pluralize(count, "tool", "tools")}`;
  }
}

/** Compact summary label for a consecutive group of tool calls (e.g. `"Read 6 files"`, `"Ran 3 commands"`). */
export function formatToolGroupSummary(calls: readonly ToolCallSummary[]): string {
  if (!calls.length) return "";
  const counts = new Map<ToolCallCategory, number>();
  for (const call of calls) {
    counts.set(call.category, (counts.get(call.category) ?? 0) + 1);
  }
  const parts: string[] = [];
  for (const [category, count] of counts) {
    parts.push(formatCategoryCount(category, count));
  }
  return parts.join(" · ");
}

function errorSummaryOf(item: TurnItem, exitCode: number | null | undefined, output: string | undefined): string | undefined {
  const direct = firstString(
    item.error,
    item.failure?.message,
    asRecord(item.output)?.error,
    asRecord(item.output)?.message,
    item.stderr,
  );
  if (direct) return direct.split(/\r?\n/, 1)[0]?.slice(0, 220);
  if (typeof exitCode === "number" && exitCode !== 0) return `Command exited with code ${exitCode}`;
  if (output) {
    const lastLine = output.trim().split(/\r?\n/).at(-1);
    if (lastLine) return lastLine.slice(0, 220);
  }
  return undefined;
}

// ---------- plain-English labels ----------

const LABEL_SUBJECT_LIMIT = 80;
const LABEL_QUOTE_LIMIT = 60;

/** Collapse whitespace and cap a label fragment; the full value always stays available in the detail. */
function clip(value: string, limit = LABEL_SUBJECT_LIMIT): string {
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length > limit ? `${flat.slice(0, limit - 1).trimEnd()}…` : flat;
}

const quoted = (value: string) => `"${clip(value, LABEL_QUOTE_LIMIT)}"`;

/** `bash -lc 'git status'` reads as `git status`: the wrapper is noise in a one-line label. */
function unwrapShell(command: string): string {
  const match = /^(?:\/usr\/bin\/env\s+)?(?:\/(?:usr\/)?bin\/)?(?:ba|z)?sh\s+-l?c\s+(['"])([\s\S]*)\1\s*$/.exec(command.trim());
  return match ? match[2] : command;
}

/** A short readable preview of a command for its one-line label: the first line, unwrapped and capped. */
export function commandPreview(command: string, limit = LABEL_SUBJECT_LIMIT): string {
  const lines = unwrapShell(command).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const first = clip(lines[0] ?? "", limit);
  return lines.length > 1 && !first.endsWith("…") ? `${first} …` : first;
}

/** `slack_read_channel` → `slack read channel`. */
export function friendlyToolName(name: string): string {
  return name.replace(/[_-]+/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2").replace(/\s+/g, " ").trim().toLowerCase() || "tool";
}

/** The MCP server (or tool namespace) a tool came from, when the item or its name says so. */
function toolServer(item: TurnItem, rawName: string): string | undefined {
  const direct = firstString(item.server, item.serverName, item.mcpServer);
  if (direct) return direct;
  const parts = rawName.split(/__|\./).filter(Boolean);
  if (parts.length < 2) return undefined;
  const server = parts.at(-2);
  return server && !/^(?:mcp|functions|tools?|default_api)$/i.test(server) ? server : undefined;
}

type FriendlyLabel = { label: string; target?: string; used: string[] };

const URL_KEYS = ["url", "Url", "URL", "href", "uri", "link", "pageUrl"];
const QUERY_KEYS = ["query", "Query", "q", "search", "searchTerm", "search_query", "pattern", "Pattern"];
const TEXT_KEYS = ["text", "Text", "value", "Value"];

function pick(input: Record<string, unknown> | null, keys: readonly string[]): { key: string; value: string } | undefined {
  if (!input) return undefined;
  for (const key of keys) {
    const value = input[key];
    if (typeof value === "string" && value.trim()) return { key, value: value.trim() };
  }
  return undefined;
}

/** Recognizable browser, memory, messaging and helper tools read as what they did; anything else as `Used <tool>`. */
function friendlyToolLabel(name: string, rawName: string, input: Record<string, unknown> | null, item: TurnItem): FriendlyLabel {
  const lower = name.toLowerCase();
  const url = pick(input, URL_KEYS);
  const query = pick(input, QUERY_KEYS);
  const text = pick(input, TEXT_KEYS);
  const usedUrl = url ? [url.key] : [];

  if (/screenshot/.test(lower)) {
    return { label: url ? `Took a screenshot of ${clip(url.value)}` : "Took a screenshot", ...(url ? { target: url.value } : {}), used: usedUrl };
  }
  if (url && /(?:^|_)(?:navigate|open|goto|go_to|visit|open_url|open_page|new_tab|load)(?:_|$)/.test(lower)) {
    return { label: `Opened ${clip(url.value)}`, target: url.value, used: usedUrl };
  }
  if (/snapshot|browser_state|page_state|accessibility_tree|window_state|desktop_state/.test(lower)) {
    return { label: url ? `Read the page at ${clip(url.value)}` : "Read the page", ...(url ? { target: url.value } : {}), used: usedUrl };
  }
  if (/click/.test(lower)) {
    const what = pick(input, ["element", "selector", "ref", "label", "description", "text", "target", "name"]);
    return { label: what ? `Clicked ${clip(what.value, LABEL_QUOTE_LIMIT)}` : "Clicked on the page", ...(what ? { target: what.value } : {}), used: what ? [what.key] : [] };
  }
  if (/type_text|(?:^|_)type$|(?:^|_)fill(?:_|$)|set_value|input_text/.test(lower)) {
    return { label: text ? `Typed ${quoted(text.value)}` : "Typed text", ...(text ? { target: text.value } : {}), used: text ? [text.key] : [] };
  }
  if (/press_key|hotkey|key_press|send_keys/.test(lower)) {
    const key = pick(input, ["key", "keys", "combo", "Key"]);
    return { label: key ? `Pressed ${clip(key.value, 40)}` : "Pressed a key", used: key ? [key.key] : [] };
  }
  if (/scroll/.test(lower)) return { label: "Scrolled the page", used: [] };
  if (/memory|remember|recall/.test(lower)) {
    if (query) return { label: `Searched memory for ${quoted(query.value)}`, target: query.value, used: [query.key] };
    if (/save|write|add|store|remember|update|create|put/.test(lower)) return { label: "Saved to memory", used: [] };
    return { label: "Read memory", used: [] };
  }
  if (/send_message|post_message|send_email|send_mail|reply|t3_thread_send/.test(lower)) {
    const to = pick(input, ["recipient", "Recipient", "to", "channel", "channel_id", "channelId", "threadId", "conversation"]);
    return { label: to ? `Sent a message to ${clip(to.value, 40)}` : "Sent a message", ...(to ? { target: to.value } : {}), used: to ? [to.key] : [] };
  }
  if (/^(?:delegate_task|invoke_subagent|spawn_agent|t3_thread_launch|create_threads|run_workflow)$/.test(lower)) {
    return { label: "Started a helper", used: [] };
  }
  if (/^(?:task_status|t3_thread_read|manage_subagents)$/.test(lower)) return { label: "Checked on a helper", used: [] };
  if (/schedule/.test(lower)) return { label: "Scheduled a routine", used: [] };
  if (/generate_image|image_gen|create_image|image-generator/.test(lower)) return { label: "Generated an image", used: [] };
  if (url && /fetch|browse|read_url|get_url|download|scrape|crawl/.test(lower)) {
    return { label: `Fetched ${clip(url.value)}`, target: url.value, used: usedUrl };
  }
  if (query && /search|find|lookup|query/.test(lower)) {
    return { label: `Searched for ${quoted(query.value)}`, target: query.value, used: [query.key] };
  }

  const server = toolServer(item, rawName);
  const friendly = friendlyToolName(name);
  const label = server && !friendly.startsWith(friendlyToolName(server)) ? `Used ${friendly} (${server})` : `Used ${friendly}`;
  const title = firstString(item.title);
  const fallbackTarget = title && friendlyToolName(title) !== friendly ? { key: "", value: title } : url ?? pick(input, ["path", "file_path", "filePath"]) ?? query;
  return { label, ...(fallbackTarget ? { target: fallbackTarget.value } : {}), used: fallbackTarget?.key ? [fallbackTarget.key] : [] };
}

// ---------- structured inputs ----------

const SECRET_KEY_RE = /(?:^|[_-])pass(?:word|wd|phrase)?$|password|passwd|passphrase|secret|token|api[_-]?key|authorization|bearer|cookie|credential|private[_-]?key|session[_-]?key|^otp$|^pin$/i;
const INPUT_VALUE_LIMIT = 2_000;
const INPUT_FIELD_LIMIT = 24;

function boundText(value: string, limit: number): string {
  return value.length > limit ? `${value.slice(0, limit)}… [${value.length - limit} more characters]` : value;
}

function firstNonWhitespaceIndex(value: string, from = 0): number {
  let i = from;
  while (i < value.length && value.charCodeAt(i) <= 32) i++;
  return i;
}

function lastNonWhitespaceChar(value: string): string {
  for (let i = value.length - 1; i >= 0; i--) {
    if (value.charCodeAt(i) > 32) return value[i];
  }
  return "";
}

function isStandaloneJsonCandidate(value: string, start: number): boolean {
  if (start >= value.length) return false;
  const first = value[start];
  if (first === "{") return true;
  if (first !== "[") return false;
  const next = firstNonWhitespaceIndex(value, start + 1);
  if (next >= value.length) return false;
  const ch = value[next];
  // Structured JSON arrays (`[{...`, `[[...`, `["...`, `[]`) are always treated as JSON (even if truncated).
  if (ch === "{" || ch === "[" || ch === '"' || ch === "]") return true;
  // Scalar JSON arrays (`[1, 2]`, `[true]`, `[-1]`, `[null]`): require closing `]` when non-oversized
  // so ordinary bracket-prefixed logs like `[2026-12-15] Build complete` stay plain text.
  const isScalarStart =
    ch === "-" ||
    (ch >= "0" && ch <= "9") ||
    /^(?:true|false|null)(?:[\s,\]]|$)/.test(value.slice(next, next + 6));
  if (!isScalarStart) return false;
  if (value.length - start > RAW_JSON_PARSE_LIMIT) return true;
  return lastNonWhitespaceChar(value) === "]";
}

function findBalancedJsonEnd(text: string, start: number): number {
  const open = text[start];
  const close = open === "{" ? "}" : "]";
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === open) {
      depth++;
      if (depth > RAW_DEPTH_LIMIT + 2) return -1;
    } else if (ch === close) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Redacts credentials on a non-JSON plain-text segment without touching already-sanitized JSON blocks. */
function redactPlainTextSegment(segment: string): string {
  if (!segment) return segment;
  let out = segment;
  if (out.includes('"') && out.includes(":")) {
    out = out.replace(/"([^"\\]{1,64})"(\s*:\s*)"(?:\\.|[^"\\])*(?:"|$)/g, (match, key: string, sep: string) =>
      SECRET_KEY_RE.test(key) ? `"${key}"${sep}"[redacted]"` : match,
    );
    out = out.replace(/"([^"\\]{1,64})"(\s*:\s*)(?:-?\d+(?:\.\d+)?|true|false)\b/g, (match, key: string, sep: string) =>
      SECRET_KEY_RE.test(key) ? `"${key}"${sep}"[redacted]"` : match,
    );
  }
  if (/bearer\s+/i.test(out)) {
    out = out.replace(/\b(Bearer\s+)(?!\[redacted\])[A-Za-z0-9._~+/=-]{6,}/gi, "$1[redacted]");
  }
  if (out.includes("=") || out.includes(":")) {
    out = out.replace(
      /\b([A-Za-z_][A-Za-z0-9_.-]{1,40})(\s*[=:]\s*)(?:Basic\s+)?(\[redacted\]|\[[^\]\s"']+\]|[^\s"',;}\]&]+)/g,
      (match, key: string, sep: string, val: string) =>
        SECRET_KEY_RE.test(key) && val !== "[redacted]" ? `${key}${sep}[redacted]` : match,
    );
  }
  return out;
}

/**
 * Redacts embedded credentials on an already length-bounded plain string:
 * - Embedded JSON objects (`{...}`) and arrays of objects (`[{...}]`) are parsed and recursively sanitized once.
 * - Plain bracketed scalars (e.g. `pin=[123456]`) stay in the plain-text segment so `pin=` redaction masks them.
 * - Non-JSON prefix/suffix segments around embedded JSON receive plain-text credential redaction only,
 *   avoiding double-redaction of already-sanitized JSON output.
 */
function redactPlainStringSecrets(text: string): string {
  if (!text.includes("{") && !text.includes("[")) return redactPlainTextSegment(text);
  let out = "";
  let plainStart = 0;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "{" || ch === "[") {
      const end = findBalancedJsonEnd(text, i);
      if (end !== -1) {
        const candidate = text.slice(i, end + 1);
        const isEmbeddedCandidate = ch === "{" || candidate.includes("{");
        if (isEmbeddedCandidate) {
          try {
            const parsed: unknown = JSON.parse(candidate);
            if (parsed && typeof parsed === "object") {
              out += redactPlainTextSegment(text.slice(plainStart, i));
              const budget: SanitizeBudget = { chars: RAW_STRING_LIMIT, nodes: 120, truncated: false };
              const sanitized = sanitizeRaw(parsed, 0, "", budget, new WeakSet());
              out += JSON.stringify(sanitized);
              i = end + 1;
              plainStart = i;
              continue;
            }
          } catch {
            if ((ch === "{" && (candidate.includes(":") || SECRET_KEY_RE.test(candidate))) || (ch === "[" && SECRET_KEY_RE.test(candidate))) {
              out += redactPlainTextSegment(text.slice(plainStart, i));
              out += "[omitted: embedded JSON]";
              i = end + 1;
              plainStart = i;
              continue;
            }
          }
        }
      } else {
        const rest = text.slice(i);
        if (ch === "{" || (ch === "[" && rest.includes("{"))) {
          out += redactPlainTextSegment(text.slice(plainStart, i));
          out += "[omitted: embedded JSON]";
          return out;
        }
      }
    }
    i++;
  }
  if (plainStart < text.length) out += redactPlainTextSegment(text.slice(plainStart));
  return out;
}

function sanitizeJsonLikeString(
  value: string,
  depth: number,
  budget: SanitizeBudget,
  seen: WeakSet<object>,
): unknown | undefined {
  if (value === "[redacted]") return undefined;
  const start = firstNonWhitespaceIndex(value);
  if (!isStandaloneJsonCandidate(value, start)) return undefined;
  const bodyLen = value.length - start;
  if (bodyLen > RAW_JSON_PARSE_LIMIT || depth >= RAW_DEPTH_LIMIT) {
    budget.truncated = true;
    return "[omitted: unparsed JSON payload]";
  }
  const trimmed = value.slice(start).trimEnd();
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object") {
      return sanitizeRaw(parsed, depth + 1, "", budget, seen);
    }
  } catch {
    // Fits within parse budget but is not valid JSON (e.g. `[2026-12-15] Build complete [cached]`):
    // fall through to plain-text & embedded-JSON redaction instead of omitting non-JSON logs.
    return undefined;
  }
  return undefined;
}

function formatInputValue(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value === "string") {
    const start = firstNonWhitespaceIndex(value);
    if (isStandaloneJsonCandidate(value, start)) {
      const budget: SanitizeBudget = { chars: INPUT_VALUE_LIMIT, nodes: 120, truncated: false };
      const sanitized = sanitizeJsonLikeString(value, 0, budget, new WeakSet());
      if (typeof sanitized === "string") return sanitized;
      if (sanitized !== undefined) {
        try {
          return boundText(JSON.stringify(sanitized, null, 2), INPUT_VALUE_LIMIT);
        } catch {
          return "[omitted: unparsed JSON payload]";
        }
      }
    }
    const sliced = value.length > INPUT_VALUE_LIMIT ? value.slice(0, INPUT_VALUE_LIMIT) : value;
    const redacted = redactPlainStringSecrets(sliced);
    return value.length > INPUT_VALUE_LIMIT
      ? `${redacted}… [${value.length - INPUT_VALUE_LIMIT} more characters]`
      : redacted;
  }
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value) && value.every((entry) => ["string", "number", "boolean"].includes(typeof entry))) {
    return boundText(redactPlainStringSecrets(value.join(", ").slice(0, INPUT_VALUE_LIMIT + 1)), INPUT_VALUE_LIMIT);
  }
  try {
    const budget: SanitizeBudget = { chars: INPUT_VALUE_LIMIT, nodes: 120, truncated: false };
    return boundText(JSON.stringify(sanitizeRaw(value, 0, "", budget, new WeakSet()), null, 2), INPUT_VALUE_LIMIT);
  } catch {
    return undefined;
  }
}

/** Display-ready input arguments, skipping the ones the row already shows and redacting secrets. */
function inputFields(input: Record<string, unknown> | null, exclude: readonly string[]): ToolCallInputField[] | undefined {
  if (!input) return undefined;
  const skip = new Set(exclude);
  const fields: ToolCallInputField[] = [];
  for (const name in input) {
    if (!Object.hasOwn(input, name) || skip.has(name)) continue;
    const value = input[name];
    const formatted = isSecretKey(name) ? (value === undefined || value === null || value === "" ? undefined : "[redacted]") : formatInputValue(value);
    if (formatted === undefined) continue;
    fields.push({ name: name.length > RAW_KEY_LENGTH_LIMIT ? `${name.slice(0, RAW_KEY_LENGTH_LIMIT)}…` : name, value: formatted });
    if (fields.length >= INPUT_FIELD_LIMIT) break;
  }
  return fields.length ? fields : undefined;
}

// ---------- raw step log ----------

const RAW_STRING_LIMIT = 4_000;
const RAW_ARRAY_LIMIT = 50;
const RAW_KEY_LIMIT = 80;
const RAW_KEY_LENGTH_LIMIT = 160;
const MAX_SENSITIVE_KEY_SCAN_LENGTH = 4_096;
const RAW_DEPTH_LIMIT = 8;
const RAW_NODE_LIMIT = 600;
const RAW_JSON_PARSE_LIMIT = 250_000;
/** The raw log is bounded so a huge step can never freeze the DOM when opened. */
export const RAW_LOG_LIMIT = 60_000;

const BASE64_RE = /^[A-Za-z0-9+/=\s]+$/;

type SanitizeBudget = { chars: number; nodes: number; truncated: boolean };

function isSecretKey(key: string): boolean {
  if (!key) return false;
  // Fail closed on absurdly long keys so a credential keyword can never hide past a scan prefix.
  if (key.length > MAX_SENSITIVE_KEY_SCAN_LENGTH) return true;
  return SECRET_KEY_RE.test(key);
}

function sanitizeRaw(
  value: unknown,
  depth: number,
  key: string,
  budget: SanitizeBudget,
  seen: WeakSet<object>,
): unknown {
  if (isSecretKey(key) && value !== undefined && value !== null && value !== "") {
    budget.chars = Math.max(0, budget.chars - 12);
    return "[redacted]";
  }
  if (budget.nodes <= 0 || budget.chars <= 0) {
    budget.truncated = true;
    return "[… truncated]";
  }
  budget.nodes--;

  if (typeof value === "string") {
    if (value.length > 256 && /^data:/i.test(value.slice(0, 16))) {
      const head = /^data:([^;,]{0,80})/i.exec(value.slice(0, 96))?.[1] || "binary";
      const note = `[${head} data · ${value.length} characters omitted]`;
      budget.chars = Math.max(0, budget.chars - note.length - 4);
      return note;
    }
    if (value.length > 1_024) {
      const sample = value.slice(0, 1_024);
      if (BASE64_RE.test(sample) && !/\s{2,}/.test(sample)) {
        const note = `[binary data · ${value.length} characters omitted]`;
        budget.chars = Math.max(0, budget.chars - note.length - 4);
        return note;
      }
    }
    const jsonSanitized = sanitizeJsonLikeString(value, depth, budget, seen);
    if (jsonSanitized !== undefined) {
      if (typeof jsonSanitized === "string") budget.chars = Math.max(0, budget.chars - jsonSanitized.length - 4);
      return jsonSanitized;
    }
    const allowed = Math.min(RAW_STRING_LIMIT, Math.max(0, budget.chars));
    if (allowed === 0) {
      budget.truncated = true;
      return "[… truncated]";
    }
    const sliced = value.length > allowed ? value.slice(0, allowed) : value;
    const redacted = redactPlainStringSecrets(sliced);
    if (value.length > allowed) {
      budget.truncated = true;
      budget.chars = 0;
      return `${redacted}… [${value.length - allowed} more characters]`;
    }
    budget.chars = Math.max(0, budget.chars - redacted.length - 4);
    return redacted;
  }

  if (value === null || typeof value !== "object") {
    const out = typeof value === "bigint" ? String(value) : typeof value === "function" || typeof value === "symbol" ? undefined : value;
    if (out !== undefined) budget.chars = Math.max(0, budget.chars - String(out).length - 2);
    return out;
  }

  if (seen.has(value)) return "[circular]";
  if (depth >= RAW_DEPTH_LIMIT) {
    budget.truncated = true;
    return Array.isArray(value) ? `[array · ${value.length} items]` : "[object]";
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const items: unknown[] = [];
      const maxItems = Math.min(value.length, RAW_ARRAY_LIMIT);
      for (let index = 0; index < maxItems; index++) {
        if (budget.nodes <= 0 || budget.chars <= 0) {
          budget.truncated = true;
          items.push("… [truncated]");
          return items;
        }
        items.push(sanitizeRaw(value[index], depth + 1, "", budget, seen));
      }
      if (value.length > RAW_ARRAY_LIMIT) {
        budget.truncated = true;
        items.push(`… ${value.length - RAW_ARRAY_LIMIT} more items`);
      }
      return items;
    }
    const out: Record<string, unknown> = {};
    const record = value as Record<string, unknown>;
    let keyCount = 0;
    for (const entryKey in record) {
      if (!Object.hasOwn(record, entryKey)) continue;
      const safeKey = entryKey.length > RAW_KEY_LENGTH_LIMIT ? `${entryKey.slice(0, RAW_KEY_LENGTH_LIMIT)}…` : entryKey;
      const keyCost = safeKey.length + 6;
      if (keyCount >= RAW_KEY_LIMIT || budget.nodes <= 0 || budget.chars < keyCost) {
        budget.truncated = true;
        out["…"] = "truncated";
        return out;
      }
      if (entryKey.length > RAW_KEY_LENGTH_LIMIT) budget.truncated = true;
      keyCount++;
      budget.chars -= keyCost;
      const sanitized = sanitizeRaw(record[entryKey], depth + 1, entryKey, budget, seen);
      if (sanitized !== undefined) out[safeKey] = sanitized;
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

const rawSourceBySummary = new WeakMap<ToolCallSummary, TurnItem>();

/**
 * Lazily format a pretty-printed, secret-redacted, budget-bounded JSON log for a tool summary or raw turn item.
 * Traversal enforces a shared character/node budget so huge payloads never serialize millions of characters.
 */
export function formatRawToolItem(source: unknown, limit = RAW_LOG_LIMIT): string {
  const resolved =
    source && typeof source === "object"
      ? (rawSourceBySummary.get(source as ToolCallSummary) ?? source)
      : source;
  const budget: SanitizeBudget = { chars: limit, nodes: RAW_NODE_LIMIT, truncated: false };
  let text: string;
  try {
    text = JSON.stringify(sanitizeRaw(resolved, 0, "", budget, new WeakSet()), null, 2) ?? "";
  } catch {
    return "[raw step could not be serialized]";
  }
  if (text.length > limit) {
    return `${text.slice(0, limit)}\n… [raw log truncated: ${text.length - limit} more characters]`;
  }
  if (budget.truncated) {
    return `${text}\n… [raw log truncated]`;
  }
  return text;
}

/** Alias for `formatRawToolItem`. */
export const rawToolLog = formatRawToolItem;

// ---------- images ----------

const IMAGE_LIMIT = 8;
const DATA_IMAGE_RE = /^data:image\/(?:png|jpe?g|gif|webp|avif);base64,[A-Za-z0-9+/]+=*$/i;
const IMAGE_MIME_RE = /^image\/(?:png|jpe?g|gif|webp|avif)$/i;

/**
 * Only raster `data:image/(png|jpeg|jpg|gif|webp|avif);base64,...` sources are auto-rendered directly.
 * External `http:`/`https:` URLs, SVG data URIs, `javascript:`, `vbscript:`, `data:text/html`, `blob:`,
 * and `file:` URIs are rejected to prevent IP/timing leaks, local-network probing, and script execution.
 */
export function safeImageSrc(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const src = value.trim();
  if (!src || !/^data:/i.test(src)) return null;
  const compact = src.replace(/\s+/g, "");
  return DATA_IMAGE_RE.test(compact) ? compact : null;
}

function normalizeAbsoluteSegments(path: string): string[] | null {
  if (!path.startsWith("/") || /[\\\x00-\x1f\x7f]/.test(path)) return null;
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (!parts.length) return null;
      parts.pop();
    } else {
      parts.push(part);
    }
  }
  return parts;
}

/**
 * Resolve a workspace-relative image path, or null when outside the workspace or not an image.
 * Literal filesystem paths preserve `#`, `?`, and `%`; only actual `file:` URLs go through URL link parsing.
 */
function workspaceImagePath(path: string, workspaceRoot: string): string | null {
  const normalized = path.trim();
  if (!normalized || /[\\\x00-\x1f\x7f]/.test(normalized)) return null;
  let rel: string | null = null;
  if (/^file:/i.test(normalized)) {
    rel = workspaceLinkPath(normalized, workspaceRoot);
  } else if (normalized.startsWith("/")) {
    if (!workspaceRoot.startsWith("/") || workspaceRoot === "/") return null;
    const rootParts = normalizeAbsoluteSegments(workspaceRoot);
    const absParts = normalizeAbsoluteSegments(normalized);
    if (!rootParts?.length || !absParts || absParts.length <= rootParts.length) return null;
    if (!rootParts.every((part, index) => part === absParts[index])) return null;
    rel = workspaceFilePath(absParts.slice(rootParts.length).join("/"));
  } else {
    rel = workspaceFilePath(normalized.replace(/^\.\//, ""));
  }
  return rel && workspaceFileKind(rel) === "image" ? rel : null;
}

function imageAlt(name: string, index: number, total: number): string {
  return total > 1 ? `${name} image ${index + 1}` : `${name} image`;
}

function extractImages(item: TurnItem, workspaceRoot: string, readPath: string | undefined, name: string): ToolCallImage[] | undefined {
  type Found = { kind: "url"; src: string } | { kind: "workspace"; path: string } | { kind: "tool-output"; index: number };
  const found: Found[] = [];
  const seen = new Set<string>();
  const add = (image: Found) => {
    if (found.length >= IMAGE_LIMIT) return;
    const key = image.kind === "url" ? `u:${image.src.length}:${image.src.slice(0, 64)}:${image.src.slice(-64)}` : image.kind === "workspace" ? `w:${image.path}` : `t:${image.index}`;
    if (seen.has(key)) return;
    seen.add(key);
    found.push(image);
  };
  const addReference = (value: unknown) => {
    if (typeof value !== "string" || !value.trim()) return;
    const src = safeImageSrc(value);
    if (src) return add({ kind: "url", src });
    if (/^[a-z][a-z\d+.-]*:/i.test(value.trim()) && !/^file:/i.test(value.trim())) return;
    const path = workspaceImagePath(value, workspaceRoot);
    if (path) add({ kind: "workspace", path });
  };
  // An image block T3 keeps for the item: draw its bytes when present, else ask T3 for the Nth image.
  const addBlock = (value: unknown, index: number) => {
    const block = asRecord(value);
    if (!block) return false;
    const type = typeof block.type === "string" ? block.type : "";
    const source = asRecord(block.source);
    const imageUrl = block.image_url ?? block.imageUrl;
    if (type === "image" || type === "input_image" || type === "output_image" || type === "image_url" || source?.type === "base64") {
      const mime = firstString(block.mimeType, block.mime_type, block.mediaType, block.media_type, source?.media_type, source?.mediaType) ?? "image/png";
      const data = firstString(block.data, source?.data);
      const url = firstString(typeof imageUrl === "string" ? imageUrl : asRecord(imageUrl)?.url, block.url, source?.url);
      if (data && IMAGE_MIME_RE.test(mime)) {
        const src = safeImageSrc(`data:${mime};base64,${data}`);
        if (src) add({ kind: "url", src });
      } else if (url) addReference(url);
      else add({ kind: "tool-output", index });
      return true;
    }
    return false;
  };

  const outputImages = Array.isArray(item.outputImages) ? item.outputImages : null;
  if (outputImages?.length) {
    outputImages.forEach((entry: unknown, index: number) => {
      if (!addBlock({ type: "image", ...(asRecord(entry) ?? {}) }, index)) add({ kind: "tool-output", index });
    });
  } else {
    let index = 0;
    for (const container of [item.output, item.result]) {
      const obj = asRecord(container);
      const blocks = Array.isArray(container) ? container : Array.isArray(obj?.content) ? obj.content : null;
      if (!blocks) continue;
      for (const block of blocks.slice(0, 64)) if (addBlock(block, index)) index++;
    }
  }

  const output = asRecord(item.output);
  const input = asRecord(item.input);
  for (const value of [
    item.imageUrl,
    item.image_url,
    item.image,
    item.dataUrl,
    item.screenshot,
    item.screenshotUrl,
    item.screenshotPath,
    output?.imageUrl,
    output?.image_url,
    output?.image,
    output?.dataUrl,
    output?.screenshot,
    output?.screenshotUrl,
    output?.screenshotPath,
    input?.imageUrl,
    input?.image_url,
    input?.image,
    input?.imagePath,
  ]) {
    addReference(value);
  }
  for (const value of [output?.path, output?.filePath, output?.file_path, input?.path, input?.filePath, input?.file_path]) {
    if (typeof value !== "string") continue;
    const path = workspaceImagePath(value, workspaceRoot);
    if (path) add({ kind: "workspace", path });
  }
  for (const list of [item.attachments, output?.attachments, item.images, output?.images]) {
    if (!Array.isArray(list)) continue;
    for (const entry of list.slice(0, 32)) {
      if (typeof entry === "string") { addReference(entry); continue; }
      const attachment = asRecord(entry);
      if (!attachment) continue;
      const mime = firstString(attachment.mimeType, attachment.mime_type, attachment.contentType, attachment.type);
      const ref = firstString(attachment.url, attachment.src, attachment.path, attachment.filePath);
      const data = firstString(attachment.data);
      if (data && mime && IMAGE_MIME_RE.test(mime)) {
        const src = safeImageSrc(`data:${mime};base64,${data}`);
        if (src) add({ kind: "url", src });
      } else if (ref && (!mime || /^image\//i.test(mime) || workspaceFileKind(ref) === "image")) addReference(ref);
    }
  }

  if (typeof item.viewedImagePath === "string" && item.viewedImagePath) {
    const path = workspaceImagePath(item.viewedImagePath, workspaceRoot);
    add(path ? { kind: "workspace", path } : { kind: "tool-output", index: 0 });
  }
  if (readPath) {
    const path = workspaceImagePath(readPath, workspaceRoot);
    if (path) add({ kind: "workspace", path });
  }

  if (!found.length) return undefined;
  return found.map((image, index): ToolCallImage => {
    const alt = imageAlt(name, index, found.length);
    if (image.kind === "url") return { kind: "url", src: image.src, alt };
    if (image.kind === "workspace") return { kind: "workspace", path: image.path, alt: image.path.split("/").at(-1) ?? alt };
    return { kind: "tool-output", itemId: item.id, index: image.index, alt };
  });
}

// ---------- summaries ----------

const PATH_KEYS = ["path", "file_path", "filePath", "AbsolutePath", "Path", "TargetFile", "target", "file", "filename", "DirectoryPath", "SearchDirectory", "SearchPath", "dir", "directory"];
const COMMAND_KEYS = ["command", "CommandLine", "cmd", "commandLine", "script"];
const EDIT_CONTENT_KEYS = ["diff", "patch", "old_string", "new_string", "oldStr", "newStr", "oldString", "newString", "TargetContent", "ReplacementContent", "Target", "Replacement", "content", "Content", "CodeContent"];

function withExtras(summary: ToolCallSummary, item: TurnItem, extras: { input?: ToolCallInputField[]; images?: ToolCallImage[] }): ToolCallSummary {
  const full: ToolCallSummary = {
    ...summary,
    ...(extras.input?.length ? { input: extras.input } : {}),
    ...(extras.images?.length ? { images: extras.images } : {}),
  };
  rawSourceBySummary.set(full, item);
  return full;
}

function listLabel(filePath: string): string {
  return `Listed ${filePath.endsWith("/") ? filePath : `${filePath}/`}`;
}

function readVerb(lower: string, filePath: string, input: Record<string, unknown> | null): { label: string; target?: string; used: string[] } {
  if (/^(?:list_dir|ls|list_directory|list_files)$/.test(lower)) return { label: listLabel(filePath), used: [] };
  if (/^(?:find_by_name|glob)$/.test(lower)) {
    const pattern = pick(input, ["Pattern", "pattern", "glob", "name", "query"]);
    if (pattern) return { label: `Found files matching ${quoted(pattern.value)}`, target: pattern.value, used: [pattern.key] };
    return { label: `Searched ${filePath}`, used: [] };
  }
  return { label: `Read ${filePath}`, used: [] };
}

function editVerb(lower: string, filePath: string, item: TurnItem, oldText: string | undefined, newText: string | undefined): string {
  const kind = typeof item.kind === "string" ? item.kind.toLowerCase() : asRecord(item.kind)?.type;
  if (kind === "delete" || kind === "remove") return `Deleted ${filePath}`;
  if (kind === "add" || kind === "create" || /^(?:create_file|write_to_file)$/.test(lower) || (oldText === "" && newText)) return `Created ${filePath}`;
  return `Edited ${filePath}`;
}

const summaryCache = new WeakMap<TurnItem, { root: string; status: string; updatedAt: unknown; summary: ToolCallSummary | null }>();

/**
 * Normalize a terminal T3 tool-activity `TurnItem` into a `ToolCallSummary` for grouped display.
 * Returns `null` for non-tool items or items still running.
 *
 * Summaries are cached per item object (and its status), so a transcript rebuilt on every streamed
 * token reuses the same summary objects and memoized rows compare them by identity.
 */
export function toToolCallSummary(item: TurnItem, workspaceRoot: string): ToolCallSummary | null {
  const cached = summaryCache.get(item);
  if (cached && cached.root === workspaceRoot && cached.status === item.status && cached.updatedAt === item.updatedAt) return cached.summary;
  const summary = buildToolCallSummary(item, workspaceRoot);
  summaryCache.set(item, { root: workspaceRoot, status: item.status, updatedAt: item.updatedAt, summary });
  return summary;
}

function pickCommand(
  item: TurnItem,
  inputObj: Record<string, unknown> | null,
  plainInput: string | undefined,
  fallback: string,
): { command: string; script?: string; excludeKeys: string[] } {
  const command =
    firstNonBlankRaw(
      item.command,
      inputObj?.command,
      inputObj?.CommandLine,
      inputObj?.cmd,
      inputObj?.commandLine,
      inputObj?.script,
      plainInput,
      item.title,
    ) ?? fallback;
  const excludeKeys: string[] = [];
  if (inputObj) {
    for (const key of COMMAND_KEYS) {
      if (inputObj[key] === command) excludeKeys.push(key);
    }
  }
  const rawScript = typeof inputObj?.script === "string" && inputObj.script.trim().length > 0 ? inputObj.script : undefined;
  const script = rawScript && rawScript !== command ? rawScript : undefined;
  if (script) excludeKeys.push("script");
  return { command, ...(script ? { script } : {}), excludeKeys };
}

function buildToolCallSummary(item: TurnItem, workspaceRoot: string): ToolCallSummary | null {
  if (!isTerminalToolStatus(item.status)) return null;
  const at = item.completedAt ?? item.startedAt ?? item.updatedAt ?? undefined;

  if (item.type === "command_execution") {
    const inputObj = asRecord(item.input);
    const plainInput = typeof item.input === "string" && !inputObj && item.input.trim() ? item.input : undefined;
    const { command, script, excludeKeys } = pickCommand(item, inputObj, plainInput, "Command");
    const exitCode = extractExitCode(item);
    const output = extractOutputText(item);
    const failed = isFailedItem(item, exitCode);
    const error = failed ? errorSummaryOf(item, exitCode, output) : undefined;
    const cwd = firstString(item.cwd, item.workingDirectory);
    const fields = inputFields({ ...(cwd ? { cwd } : {}), ...(inputObj ?? {}) }, excludeKeys);
    return withExtras({
      id: item.id,
      category: "command",
      name: "command_execution",
      label: `Ran ${commandPreview(command)}`,
      status: failed ? "failed" : "completed",
      ...(at ? { at } : {}),
      command,
      ...(script ? { script } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(output ? { output } : {}),
      ...(error ? { error } : {}),
    }, item, { input: fields, images: extractImages(item, workspaceRoot, undefined, "Command") });
  }

  if (item.type === "file_change") {
    const rawPath = firstString(item.fileName, item.path, item.filePath, item.title) ?? "File";
    const filePath = relPath(rawPath, workspaceRoot);
    const diffStr = firstString(item.diffStr, item.diff, item.patch);
    const oldText = rawString(item.oldStr, item.oldString, item.old_string, item.before);
    const newText = rawString(item.newStr, item.newString, item.new_string, item.after, item.content);
    const diff = diffStr ?? (oldText !== undefined || newText !== undefined ? synthesizeUnifiedDiff(oldText ?? "", newText ?? "") : undefined);
    const counts = diff ? countDiffChanges(diff) : undefined;
    const failed = isFailedItem(item, undefined);
    const output = extractOutputText(item);
    const error = failed ? errorSummaryOf(item, undefined, output) : undefined;
    return withExtras({
      id: item.id,
      category: "edit",
      name: "file_change",
      label: editVerb("file_change", filePath, item, oldText, newText),
      status: failed ? "failed" : "completed",
      ...(at ? { at } : {}),
      filePath,
      ...(diff ? { diff } : {}),
      ...(counts && (counts.additions > 0 || counts.deletions > 0) ? { additions: counts.additions, deletions: counts.deletions } : {}),
      ...(error ? { error } : {}),
    }, item, {});
  }

  if (item.type === "file_search" || item.type === "web_search") {
    const inputObj = asRecord(item.input);
    const action = asRecord(item.action);
    const query = firstString(item.query, item.pattern, inputObj?.query, inputObj?.pattern, action?.query);
    const url = firstString(action?.url, inputObj?.url);
    const where = firstString(item.path, inputObj?.path);
    const web = item.type === "web_search";
    let label: string;
    let target: string | undefined;
    if (query) {
      label = web ? `Searched the web for ${quoted(query)}` : `Searched for ${quoted(query)}${where ? ` in ${clip(relPath(where, workspaceRoot), 40)}` : ""}`;
      target = query;
    } else if (url) {
      label = `Opened ${clip(url)}`;
      target = url;
    } else {
      const title = firstString(item.title);
      label = title ? clip(title) : web ? "Searched the web" : "Searched files";
      target = title;
    }
    const output = extractOutputText(item);
    const failed = isFailedItem(item, undefined);
    const error = failed ? errorSummaryOf(item, undefined, output) : undefined;
    return withExtras({
      id: item.id,
      category: "search",
      name: item.type,
      label,
      status: failed ? "failed" : "completed",
      ...(at ? { at } : {}),
      ...(target ? { target } : {}),
      ...(output ? { output } : {}),
      ...(error ? { error } : {}),
    }, item, { input: inputFields(inputObj, ["query", "pattern", "url"]), images: extractImages(item, workspaceRoot, undefined, web ? "Web search" : "Search") });
  }

  if (item.type === "dynamic_tool" || item.type === "tool_call" || item.type === "mcp_tool_call") {
    const rawName = String(item.toolName ?? item.tool ?? item.name ?? "");
    const name = shortToolName(rawName) || "tool";
    const lower = name.toLowerCase();
    const inputObj = asRecord(item.input);
    const plainInput = typeof item.input === "string" && !inputObj && item.input.trim() ? item.input : undefined;
    const exitCode = extractExitCode(item);
    const output = extractOutputText(item);
    const failed = isFailedItem(item, exitCode);
    const error = failed ? errorSummaryOf(item, exitCode, output) : undefined;
    const status: ToolCallSummary["status"] = failed ? "failed" : "completed";
    const base = { id: item.id, name, status, ...(at ? { at } : {}) };
    const friendly = friendlyToolName(name);

    if (READ_TOOL_RE.test(lower)) {
      const rawPath = firstString(
        inputObj?.path,
        inputObj?.file_path,
        inputObj?.filePath,
        inputObj?.AbsolutePath,
        inputObj?.Path,
        inputObj?.DirectoryPath,
        inputObj?.SearchDirectory,
        inputObj?.target,
        plainInput,
        item.fileName,
        item.title,
      ) ?? name;
      const filePath = relPath(rawPath, workspaceRoot);
      const verb = readVerb(lower, filePath, inputObj);
      return withExtras({
        ...base,
        category: "read",
        label: verb.label,
        filePath,
        ...(verb.target ? { target: verb.target } : {}),
        ...(output ? { output } : {}),
        ...(error ? { error } : {}),
      }, item, { input: inputFields(inputObj, [...PATH_KEYS, ...verb.used]), images: extractImages(item, workspaceRoot, rawPath, friendly) });
    }

    if (EDIT_TOOL_RE.test(lower)) {
      const rawPath = firstString(
        inputObj?.path,
        inputObj?.file_path,
        inputObj?.filePath,
        inputObj?.TargetFile,
        inputObj?.Path,
        item.fileName,
        item.title,
      ) ?? name;
      const filePath = relPath(rawPath, workspaceRoot);
      const diffStr = firstString(item.diffStr, item.diff, inputObj?.diff, inputObj?.patch, plainInput);
      const oldText = rawString(item.oldStr, inputObj?.old_string, inputObj?.oldStr, inputObj?.TargetContent, inputObj?.Target);
      const newText = rawString(item.newStr, inputObj?.new_string, inputObj?.newStr, inputObj?.ReplacementContent, inputObj?.Replacement, inputObj?.content, inputObj?.Content, inputObj?.CodeContent);
      const diff = diffStr ?? (oldText !== undefined || newText !== undefined ? synthesizeUnifiedDiff(oldText ?? "", newText ?? "") : undefined);
      const counts = diff ? countDiffChanges(diff) : undefined;
      return withExtras({
        ...base,
        category: "edit",
        label: editVerb(lower, filePath, item, oldText, newText),
        filePath,
        ...(diff ? { diff } : {}),
        ...(counts && (counts.additions > 0 || counts.deletions > 0) ? { additions: counts.additions, deletions: counts.deletions } : {}),
        ...(error ? { error } : {}),
      }, item, { input: inputFields(inputObj, [...PATH_KEYS, ...(diff ? EDIT_CONTENT_KEYS : [])]) });
    }

    if (COMMAND_TOOL_RE.test(lower)) {
      const { command, script, excludeKeys } = pickCommand(item, inputObj, plainInput, name);
      return withExtras({
        ...base,
        category: "command",
        label: `Ran ${commandPreview(command)}`,
        command,
        ...(script ? { script } : {}),
        ...(exitCode !== undefined ? { exitCode } : {}),
        ...(output ? { output } : {}),
        ...(error ? { error } : {}),
      }, item, { input: inputFields(inputObj, excludeKeys), images: extractImages(item, workspaceRoot, undefined, "Command") });
    }

    if (SEARCH_TOOL_RE.test(lower)) {
      const query = pick(inputObj, QUERY_KEYS);
      const url = pick(inputObj, URL_KEYS);
      const where = pick(inputObj, ["path", "Path", "SearchPath", "SearchDirectory", "directory", "dir"]);
      const web = /web|^fetch$/.test(lower);
      let label: string;
      let target: string | undefined;
      const used: string[] = [];
      if (url && /fetch/.test(lower)) {
        label = `Fetched ${clip(url.value)}`;
        target = url.value;
        used.push(url.key);
      } else if (query) {
        label = web
          ? `Searched the web for ${quoted(query.value)}`
          : `Searched for ${quoted(query.value)}${where ? ` in ${clip(relPath(where.value, workspaceRoot), 40)}` : ""}`;
        target = query.value;
        used.push(query.key);
      } else if (url) {
        label = `Fetched ${clip(url.value)}`;
        target = url.value;
        used.push(url.key);
      } else if (plainInput) {
        label = web ? `Searched the web for ${quoted(plainInput)}` : `Searched for ${quoted(plainInput)}`;
        target = plainInput;
      } else {
        const title = firstString(item.title);
        label = web ? "Searched the web" : title ? clip(title) : "Searched files";
        target = title;
      }
      return withExtras({
        ...base,
        category: "search",
        label,
        ...(target ? { target } : {}),
        ...(output ? { output } : {}),
        ...(error ? { error } : {}),
      }, item, { input: inputFields(inputObj, used), images: extractImages(item, workspaceRoot, undefined, friendly) });
    }

    const recognized = friendlyToolLabel(name, rawName, inputObj, item);
    const fields = inputFields(inputObj, recognized.used) ?? (plainInput ? [{ name: "input", value: boundText(plainInput, INPUT_VALUE_LIMIT) }] : undefined);
    return withExtras({
      ...base,
      category: "tool",
      label: recognized.label,
      ...(recognized.target ? { target: recognized.target } : {}),
      ...(output ? { output } : {}),
      ...(error ? { error } : {}),
    }, item, { input: fields, images: extractImages(item, workspaceRoot, undefined, friendly) });
  }

  return null;
}
