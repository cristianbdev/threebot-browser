// Minimal T3 Code client (orchestration protocol 2; exercise a real runtime with npm run check:t3).
// Transport: Effect RPC over WebSocket, JSON serialization, one message per frame (long ones in parts; see below).
// Uses Node's built-in WebSocket (Node >= 22) and fetch; no dependencies.
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";

// RPC results and stream items are T3 Code's own JSON payloads; T3Adapter models the consumed shapes.
type RpcValue = any;
type Pending = { resolve: (value: RpcValue) => void; reject: (error: unknown) => void; onChunk?: (item: RpcValue) => void };

export function loadToken(path: string): string {
  if (process.env.T3_TOKEN) return process.env.T3_TOKEN.trim();
  return readFileSync(path, "utf8").trim();
}

// Node's built-in WebSocket closes with 1006 on a compressed message that inflates past 4 MiB, and one shell
// snapshot of a busy T3 is larger. With `frameParts` in the socket URL, T3 sends a long text message as parts of
// at most 48 KiB: every part but the last starts with a record separator, which no JSON message does, and the
// last has none. Servers without frame parts ignore the parameter and send whole messages, which pass through.
const FRAME_PARTS_QUERY_PARAM = "frameParts";
const FRAME_PART_PREFIX = "\u001e";
/** The most UTF-16 code units the parts of one message may add up to before the socket is dropped. */
export const MAX_JOINED_FRAME_CHARS = 128 * 1024 * 1024;
/**
 * The most parts one message may span. A message of MAX_JOINED_FRAME_CHARS three-byte characters needs 8,192 parts
 * of 48 KiB; this allows twice that, so only a misbehaving server reaches it.
 */
export const MAX_JOINED_FRAME_PARTS = 16_384;

/** Joins T3's frame parts into whole messages. Push frames in arrival order; `reset` drops a partial message. */
export function createFramePartJoiner(maxChars = MAX_JOINED_FRAME_CHARS, maxParts = MAX_JOINED_FRAME_PARTS) {
  let parts: string[] = [];
  let size = 0;
  const reset = () => { parts = []; size = 0; };
  const fail = (message: string): never => { reset(); throw new Error(message); };
  return {
    /** The whole message once its last part arrives; null while more parts are due. Throws on a bad part sequence. */
    push(frame: string): string | null {
      const part = frame.startsWith(FRAME_PART_PREFIX);
      const length = part ? frame.length - FRAME_PART_PREFIX.length : frame.length;
      // T3 never sends an empty part before the last one; a run of bare separators would grow `parts` for free.
      if (part && length === 0) fail("T3 sent an empty frame part");
      // A part that fills the limit leaves no room for the last part, so it fails now.
      const count = parts.length + 1;
      if (part ? count >= maxParts : count > maxParts) fail(`T3 message exceeds ${maxParts} parts`);
      if (size + length > maxChars) fail(`T3 message exceeds ${maxChars} characters (${size + length} so far)`);
      if (part) {
        parts.push(frame.slice(FRAME_PART_PREFIX.length));
        size += length;
        return null;
      }
      if (parts.length === 0) return frame;
      parts.push(frame);
      const whole = parts.join("");
      reset();
      return whole;
    },
    reset,
    maxChars,
    get pendingChars() { return size; },
    get pendingParts() { return parts.length; },
  };
}

/** Error text for a log line: no URLs (they carry the socket ticket), cookies, credentials or ticket/token values. */
export function sanitizeSocketDetail(text: string): string {
  return text
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/giu, "<url>")
    // Cookie headers and `cookie=...` segments run across `;`-separated pairs.
    .replace(/\b((?:Set-)?Cookie)\s*([=:])\s*[^\s;,=]+(?:=[^\s;,]*)?(?:\s*;\s*[^\s;,=]+(?:=[^\s;,]*)?)*/giu, (_m, name: string, sep: string) =>
      sep === ":" ? `${name}: <redacted>` : `${name}=<redacted>`)
    .replace(/\b(Bearer|Basic)\s+\S+/giu, "$1 <redacted>")
    // Quoted values (`password="two words"`) must consume the full quoted span while preserving surrounding quotes.
    .replace(
      /\b(wsTicket|ticket|token|access_token|refresh_token|id_token|api[_-]?key|password|passwd|secret|session|sid|cookie)(["']?\s*[=:]\s*)(?:(["'])(?:\\.|(?!\3)[^\\])*\3|(?!<redacted>)[^\s&"',;]+)/giu,
      (_m, key: string, sep: string, quote?: string) => (quote ? `${key}${sep}${quote}<redacted>${quote}` : `${key}${sep}<redacted>`),
    )
    .slice(0, 300);
}

function describeSocketError(event: Event): string {
  const error = (event as ErrorEvent).error as (Error & { code?: unknown; cause?: { code?: unknown; message?: unknown } }) | undefined;
  const fields = [
    error?.name,
    error?.message || (event as ErrorEvent).message,
    typeof error?.code === "string" ? error.code : undefined,
    typeof error?.cause?.code === "string" ? error.cause.code : typeof error?.cause?.message === "string" ? error.cause.message : undefined,
  ].filter((field): field is string => typeof field === "string" && field.length > 0);
  return fields.length ? sanitizeSocketDetail(fields.join(": ")) : "no detail";
}

// What T3 sends back over the socket (Effect RPC's server messages). A tag this client does not know is skipped, so a
// newer server can add messages; a known tag with the wrong shape fails the socket.
type ServerMessage =
  | { _tag: "Pong" | "Unknown" }
  | { _tag: "Defect"; defect: unknown }
  | { _tag: "Chunk"; requestId: string; values: unknown[] }
  | { _tag: "Exit"; requestId: string; exit: { _tag: "Success"; value: unknown } | { _tag: "Failure"; cause: unknown } };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function requestIdOf(msg: Record<string, unknown>): string | null {
  const id = msg.requestId;
  if (typeof id === "string" && id.length > 0) return id;
  if (typeof id === "number" && Number.isSafeInteger(id) && id >= 0) return String(id);
  return null;
}

/** Checks one envelope from T3; throws on one that cannot be handled safely. */
export function parseServerMessage(value: unknown): ServerMessage {
  if (!isRecord(value) || typeof value._tag !== "string") throw new Error("T3 sent a message that is not an RPC envelope");
  const tag = value._tag;
  const invalid = () => new Error(`T3 sent an invalid ${tag} message`);
  switch (tag) {
    case "Pong": return { _tag: "Pong" };
    case "Defect": return { _tag: "Defect", defect: value.defect };
    case "Chunk": {
      const requestId = requestIdOf(value);
      if (requestId === null || !Array.isArray(value.values)) throw invalid();
      return { _tag: "Chunk", requestId, values: value.values };
    }
    case "Exit": {
      const requestId = requestIdOf(value);
      const exit = value.exit;
      if (requestId === null || !isRecord(exit)) throw invalid();
      if (exit._tag === "Success") return { _tag: "Exit", requestId, exit: { _tag: "Success", value: exit.value } };
      if (exit._tag === "Failure") return { _tag: "Exit", requestId, exit: { _tag: "Failure", cause: exit.cause } };
      throw invalid();
    }
    default: return { _tag: "Unknown" };
  }
}

function defectKind(defect: unknown): string {
  if (!isRecord(defect)) return typeof defect;
  const kind = defect._tag ?? defect.name;
  return typeof kind === "string" ? kind : "unknown";
}

const utf8 = new TextDecoder("utf-8", { fatal: true });

/** A binary frame as text, held to the same size limit as a joined text message. */
function decodeBinaryFrame(frames: ReturnType<typeof createFramePartJoiner>, raw: unknown): string {
  // T3 splits only text frames, so a binary frame inside a split message is out of order.
  if (frames.pendingParts > 0) throw new Error("T3 sent a binary frame inside a split message");
  let bytes: Uint8Array;
  if (raw instanceof ArrayBuffer) bytes = new Uint8Array(raw);
  else if (ArrayBuffer.isView(raw)) bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  // A Blob (binaryType changed after connect) can only be read asynchronously, after later frames.
  else throw new Error(`T3 sent a binary frame this client cannot read (${raw instanceof Blob ? "Blob" : typeof raw})`);
  if (bytes.byteLength > frames.maxChars) throw new Error(`T3 binary message exceeds ${frames.maxChars} bytes (${bytes.byteLength})`);
  try { return utf8.decode(bytes); } catch { throw new Error(`T3 sent a binary message that is not UTF-8 (${bytes.byteLength} bytes)`); }
}

/** The error a call gets when T3 does not answer within the client's `timeoutMs`. */
export class T3TimeoutError extends Error {
  name = "T3TimeoutError";
}
/** A call or fetch that ran out of time: this client's own limit, or an aborted `AbortSignal.timeout`. */
export const isT3Timeout = (error: unknown) => {
  const name = (error as { name?: unknown } | null)?.name;
  return name === "T3TimeoutError" || name === "TimeoutError";
};

export class T3Client {
  declare baseUrl: string;
  declare token: string;
  declare clientLabel: string;
  declare beforeRequest?: () => Promise<unknown>;
  /** When set, connect, `http` and `call` give up after this many milliseconds instead of waiting forever. */
  declare timeoutMs?: number;
  declare nextId: number;
  declare pending: Map<string, Pending>;
  declare ws: WebSocket;
  declare pingTimer: ReturnType<typeof setInterval>;
  /** The current socket's partly received message, if any. */
  declare frames: ReturnType<typeof createFramePartJoiner>;

  /** The most characters (text) or bytes (binary) one message may have before the socket is dropped. */
  declare maxMessageChars: number;

  constructor({ baseUrl, token, clientLabel = "bot", beforeRequest, timeoutMs, maxMessageChars = MAX_JOINED_FRAME_CHARS }: { baseUrl: string; token: string; clientLabel?: string; beforeRequest?: () => Promise<unknown>; timeoutMs?: number; maxMessageChars?: number }) {
    this.baseUrl = baseUrl.replace(/\/$/, "");
    this.token = token;
    this.clientLabel = clientLabel;
    this.beforeRequest = beforeRequest;
    this.timeoutMs = timeoutMs;
    this.maxMessageChars = maxMessageChars;
    this.nextId = 1;
    this.pending = new Map(); // requestId -> { resolve, reject, onChunk }
  }

  /** `path` under the base URL. Base and `path` queries both stay, fragments go, and `ws` swaps http(s) for ws(s). */
  #url(path: string, ws = false): URL {
    const url = new URL(this.baseUrl);
    const clean = path.split("#", 1)[0] ?? "";
    const q = clean.indexOf("?");
    url.pathname = url.pathname.replace(/\/+$/u, "") + (q === -1 ? clean : clean.slice(0, q));
    if (q !== -1) {
      for (const [key, value] of new URLSearchParams(clean.slice(q + 1))) {
        url.searchParams.append(key, value);
      }
    }
    url.hash = "";
    if (ws) url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    return url;
  }

  async http(path: string, init: RequestInit = {}): Promise<RpcValue> {
    if (this.beforeRequest) await this.beforeRequest();
    const res = await fetch(this.#url(path), {
      ...init,
      ...(this.beforeRequest ? { redirect: "error" } : {}),
      ...(this.timeoutMs && !init.signal ? { signal: AbortSignal.timeout(this.timeoutMs) } : {}),
      headers: { authorization: `Bearer ${this.token}`, ...(init.headers ?? {}) },
    });
    const text = await res.text();
    let body: RpcValue;
    try { body = JSON.parse(text); } catch { body = text; }
    if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status} ${path}`), { body });
    return body;
  }

  async connect() {
    // Browsers cannot set Authorization on a WebSocket, so T3 mints a short-lived ticket.
    // (With the `ws` package you could instead send `Authorization: Bearer ...` on the upgrade.)
    const { ticket } = await this.http("/api/auth/websocket-ticket/rpc", { method: "POST" });
    if (this.beforeRequest) await this.beforeRequest();
    const url = this.#url("/ws", true);
    url.searchParams.set("orchestrationProtocol", "2"); // required, else HTTP 426
    url.searchParams.set("wsTicket", ticket);
    url.searchParams.set("clientSurface", "web");
    url.searchParams.set(FRAME_PARTS_QUERY_PARAM, "1");
    this.ws = new WebSocket(url);
    // Binary frames as ArrayBuffer, which can be read synchronously; a Blob cannot.
    this.ws.binaryType = "arraybuffer";
    let timer: ReturnType<typeof setTimeout> | undefined;
    await new Promise((resolve, reject) => {
      this.ws.addEventListener("open", resolve, { once: true });
      // A refused or failed upgrade gives an ErrorEvent with an empty TypeError: name it, so callers can tell a T3
      // that isn't up yet (transient, nothing sent) from a real error.
      this.ws.addEventListener("error", (e) => {
        const detail = sanitizeSocketDetail(((e as ErrorEvent).error as Error | undefined)?.message || (e as ErrorEvent).message || "");
        reject(Object.assign(new Error(`T3 socket failed to open${detail ? `: ${detail}` : ""}`), { name: "T3SocketError", code: "ECONNREFUSED" }));
      }, { once: true });
      if (this.timeoutMs) timer = setTimeout(() => { reject(new T3TimeoutError("T3 socket did not open in time")); this.ws.close(); }, this.timeoutMs);
    }).finally(() => clearTimeout(timer));
    const ws = this.ws;
    const frames = this.frames = createFramePartJoiner(this.maxMessageChars);
    ws.addEventListener("message", (ev) => this.#onFrame(ws, frames, ev.data));
    const openedAt = Date.now();
    const lived = () => ((Date.now() - openedAt) / 1000).toFixed(1);
    // Node reports a failure after the open as an error event just before a 1006 close: log what it says.
    ws.addEventListener("error", (e) => console.warn(`[t3rpc] socket error after ${lived()} s: ${describeSocketError(e)}`));
    ws.addEventListener("close", (ev) => {
      clearInterval(this.pingTimer);
      frames.reset();
      // How long the socket lived goes into the error, so a log shows a drop on a fixed lifetime.
      // The close reason is the peer's text, so it is sanitized like any other detail.
      const reason = ev.reason ? sanitizeSocketDetail(ev.reason) : "";
      const error = `socket closed ${ev.code}${reason ? ` ${reason}` : ""} after ${lived()} s`;
      for (const p of this.pending.values()) p.reject(new Error(error));
      this.pending.clear();
    });
    this.pingTimer = setInterval(() => this.#send({ _tag: "Ping" }), 10_000);
  }

  close() {
    clearInterval(this.pingTimer);
    try { this.#send({ _tag: "Eof" }); } catch {}
    this.ws?.close();
  }

  #send(msg: Record<string, unknown>) { this.ws.send(JSON.stringify(msg)); }

  // Anything T3 sends that cannot be joined, decoded, parsed or validated leaves the stream's state unknown, so the
  // socket is dropped: pending calls fail now and the next caller reconnects. Nothing may throw out of this listener:
  // Node reports that as an uncaught exception, which would take the gateway down.
  #onFrame(ws: WebSocket, frames: ReturnType<typeof createFramePartJoiner>, raw: unknown) {
    // Frames still arriving after a drop belong to the abandoned stream.
    if (ws.readyState !== WebSocket.OPEN) return;
    try {
      const text = typeof raw === "string" ? frames.push(raw) : decodeBinaryFrame(frames, raw);
      if (text === null) return;
      let data: unknown;
      try { data = JSON.parse(text); } catch { throw new Error(`T3 sent a message that is not JSON (${text.length} characters)`); }
      // A whole batch is checked before any of it settles a call, so a bad envelope never strands a pending entry.
      this.#dispatch((Array.isArray(data) ? data : [data]).map(parseServerMessage));
    } catch (error) {
      this.#drop(ws, frames, error instanceof Error ? error.message : "T3 message handling failed");
    }
  }

  #drop(ws: WebSocket, frames: ReturnType<typeof createFramePartJoiner>, reason: string) {
    const detail = sanitizeSocketDetail(reason);
    console.warn(`[t3rpc] ${detail}; closing the socket`);
    frames.reset();
    const error = new Error(detail);
    for (const p of this.pending.values()) p.reject(error);
    this.pending.clear();
    clearInterval(this.pingTimer);
    try { ws.close(4000, "bad message"); } catch {}
  }

  #dispatch(messages: ServerMessage[]) {
    for (const msg of messages) {
      // A defect can echo a request, secrets included, so only its kind is logged.
      if (msg._tag === "Defect") { console.error("[rpc defect]", defectKind(msg.defect)); continue; }
      if (msg._tag !== "Chunk" && msg._tag !== "Exit") continue;
      const p = this.pending.get(msg.requestId);
      if (!p) continue;
      if (msg._tag === "Chunk") {
        // Server waits for an Ack before sending the next chunk of a stream.
        this.#send({ _tag: "Ack", requestId: msg.requestId });
        try {
          for (const v of msg.values) p.onChunk?.(v);
        } catch (error) {
          // A throwing consumer ends its own stream, not the socket every other call shares.
          this.pending.delete(msg.requestId);
          try { this.#send({ _tag: "Interrupt", requestId: msg.requestId }); } catch {}
          p.reject(error);
          let detail = "unknown error";
          try { detail = sanitizeSocketDetail(error instanceof Error ? error.message : String(error)); } catch {}
          console.warn(`[t3rpc] a stream handler threw (${detail}); interrupting the stream`);
        }
      } else if (msg.exit._tag === "Success") {
        this.pending.delete(msg.requestId);
        p.resolve(msg.exit.value);
      } else {
        const err = Object.assign(new Error(describeCause(msg.exit.cause)), { cause: msg.exit.cause });
        this.pending.delete(msg.requestId);
        p.reject(err);
      }
    }
  }

  /** Unary RPC. */
  call(tag: string, payload: object = {}, timeoutMs?: number): Promise<RpcValue> {
    // A closed socket drops what is sent without an error, so the answer would never come.
    if (this.ws?.readyState !== WebSocket.OPEN) return Promise.reject(new Error("socket not open"));
    const id = String(this.nextId++);
    const limit = timeoutMs ?? this.timeoutMs;
    return new Promise<RpcValue>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const settle = <T,>(fn: (value: T) => void) => (value: T) => { clearTimeout(timer); fn(value); };
      this.pending.set(id, { resolve: settle(resolve), reject: settle(reject) });
      if (limit && limit > 0) {
        timer = setTimeout(() => {
          // A late answer finds no pending entry and is dropped.
          this.pending.delete(id);
          reject(new T3TimeoutError(`T3 did not answer ${tag} in ${limit} ms`));
        }, limit);
      }
      try {
        this.#send({ _tag: "Request", id, tag, payload, headers: [] });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  /** Streaming RPC. Returns { done: Promise, cancel() }. */
  stream(tag: string, payload: unknown, onItem: (item: RpcValue) => void): { done: Promise<unknown>; cancel: () => void } {
    const id = String(this.nextId++);
    let cancelled = false;
    // A cancelled stream resolves with no value.
    const done = new Promise<RpcValue>((resolve: (value?: RpcValue) => void, reject) => {
      this.pending.set(id, {
        resolve,
        // A cancelled stream ends with an Exit whose cause is [{_tag:"Interrupt"}...]; treat as normal end.
        reject: (err: unknown) => (cancelled ? resolve() : reject(err)),
        onChunk: onItem,
      });
    });
    done.catch(() => {}); // callers that care should await `done`
    this.#send({ _tag: "Request", id, tag, payload, headers: [] });
    return {
      done,
      cancel: () => { cancelled = true; this.#send({ _tag: "Interrupt", requestId: id }); },
    };
  }

  dispatch(command: object, timeoutMs?: number): Promise<RpcValue> {
    return this.call("orchestration.dispatchCommand", { commandId: randomUUID(), ...command }, timeoutMs);
  }
}

/** Maintain one shared open T3Client across concurrent callers, reconnecting after close. */
export function createSharedT3Client(create: () => T3Client): () => Promise<T3Client> {
  let client: T3Client | null = null;
  let connecting: Promise<T3Client> | null = null;
  return async () => {
    if (client && client.ws?.readyState === WebSocket.OPEN) return client;
    if (!connecting) {
      const attempt = (async () => {
        const next = create();
        try {
          await next.connect();
          if (next.ws?.readyState !== WebSocket.OPEN) throw new Error("socket not open");
        } catch (error) {
          next.close();
          throw error;
        }
        next.ws.addEventListener("close", () => {
          if (client === next) client = null;
        }, { once: true });
        client = next;
        return next;
      })().finally(() => {
        if (connecting === attempt) connecting = null;
      });
      connecting = attempt;
    }
    return connecting;
  };
}

function safeJson(value: unknown): string {
  try { return JSON.stringify(value) ?? String(value); } catch { return "[unserializable]"; }
}

// The cause is T3's encoded Effect Cause, so its shape is checked field by field below.
function describeCause(cause: RpcValue, depth = 0): string {
  if (!cause) return "unknown failure";
  if (depth > 16) return "[nested cause]";
  // Effect v4 encodes a Cause as an array of reasons: [{_tag:"Fail",error}|{_tag:"Die",defect}|{_tag:"Interrupt"}]
  if (Array.isArray(cause)) return cause.map((item) => describeCause(item, depth + 1)).join("; ");
  if (cause._tag === "Interrupt") return "interrupted";
  if (cause._tag === "Fail") return safeJson(cause.error);
  if (cause._tag === "Die") return "defect: " + safeJson(cause.defect);
  if (Array.isArray(cause.failures)) return cause.failures.map((item: RpcValue) => describeCause(item, depth + 1)).join("; ");
  return safeJson(cause);
}

export { randomUUID };
