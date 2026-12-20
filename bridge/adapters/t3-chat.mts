// Bounded T3 chat relay (ADR-0002 R1): the only path from the panel to T3.
// Enforcement lives in core/chat-policy.mts; this adapter owns the T3 connection,
// the bot.json reader, the scope index refresh, and per-thread serialized sends.
import fs from "node:fs";
import path from "node:path";
import {
  MAX_AVATAR_DEF_BYTES,
  MAX_BOT_JSON_BYTES,
  bridgeError,
  type BridgeError,
  type DeviceScope,
} from "../../shared/browser-protocol.mts";
import {
  ChatPolicyError,
  ScopeIndex,
  authorizeChatOp,
  authorizeRpcTag,
  buildSendCommand,
  buildShareReference,
  validateInterruptArgs,
  validateSubscribeArgs,
  type AuthorizeResult,
} from "../core/chat-policy.mts";
import type { TaskManager } from "../core/tasks.mts";
import type { ExtensionResult } from "./ws-server.mts";
import { createSharedT3Client, isT3Timeout, sanitizeSocketDetail, T3Client } from "../../vendor/threebot/server/t3rpc.mts";

export interface BotInfo {
  slug: string;
  name: string;
  label: string;
  color: string | null;
  shape: string | null;
  material: string | null;
  avatarDefinition: unknown;
  projectId: string | null;
  mainThreadId: string;
  primary: boolean;
  section: string | null;
}

const SLUG_RE = /^[a-z0-9._-]+$/i;

/** Reads every non-hidden bot's .bot/bot.json under botsRoot. Never touches .botapp/. */
export function readBots(botsRoot: string): BotInfo[] {
  let entries: string[];
  try {
    entries = fs.readdirSync(botsRoot).sort();
  } catch {
    return [];
  }
  const bots: BotInfo[] = [];
  for (const entry of entries) {
    if (entry.startsWith(".")) continue; // covers .botapp and friends
    const botJsonPath = path.join(botsRoot, entry, ".bot", "bot.json");
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(botJsonPath);
    } catch {
      continue;
    }
    if (!stat.isFile() || stat.size > MAX_BOT_JSON_BYTES) continue;
    let parsed: any;
    try {
      parsed = JSON.parse(fs.readFileSync(botJsonPath, "utf8"));
    } catch {
      continue;
    }
    if (typeof parsed?.name !== "string" || !parsed.name) continue;
    if (typeof parsed?.mainThreadId !== "string" || !parsed.mainThreadId) continue;
    if (parsed.hidden === true) continue;
    if (!SLUG_RE.test(entry)) continue;
    let avatarDefinition: unknown = null;
    if (parsed.avatarDefinition !== undefined && parsed.avatarDefinition !== null) {
      const serialized = JSON.stringify(parsed.avatarDefinition);
      if (serialized && Buffer.byteLength(serialized, "utf8") <= MAX_AVATAR_DEF_BYTES) {
        avatarDefinition = parsed.avatarDefinition;
      }
    }
    bots.push({
      slug: entry,
      name: parsed.name,
      label: typeof parsed.label === "string" ? parsed.label : parsed.name,
      color: typeof parsed.color === "string" ? parsed.color : null,
      shape: typeof parsed.shape === "string" ? parsed.shape : null,
      material: typeof parsed.material === "string" ? parsed.material : null,
      avatarDefinition,
      projectId: typeof parsed.projectId === "string" ? parsed.projectId : null,
      mainThreadId: parsed.mainThreadId,
      primary: parsed.primary === true,
      section: typeof parsed.section === "string" ? parsed.section : null,
    });
  }
  return bots;
}

export interface T3StreamHandle {
  done: Promise<unknown>;
  cancel: () => void;
}

export interface T3ClientLike {
  call(tag: string, payload?: object, timeoutMs?: number): Promise<any>;
  stream(tag: string, payload: unknown, onItem: (item: any) => void): T3StreamHandle;
  dispatch(command: object, timeoutMs?: number): Promise<any>;
}

export type TaskCreator = (
  deviceId: string,
  payload: Record<string, unknown>,
) => Promise<ExtensionResult>;

export interface T3ChatAdapterOptions {
  botsRoot: string;
  baseUrl: string;
  getToken: () => string | null;
  tasks: TaskManager;
  createSharedTask: TaskCreator;
  findDeviceForBot: (botSlug: string) => string | null;
  createClient?: () => Promise<T3ClientLike>;
  createSharedClient?: () => Promise<T3ClientLike>;
  /** ARGUS-07: third argument is the task epoch captured before the bridge ends it. */
  onTaskDispatchFailed?: (deviceId: string, taskId: string, epochBeforeEnd: number) => void;
  shellCacheMs?: number;
  /** ARGUS-10: bounded reconnect backoff between attempts before chat.end. */
  reconnectDelaysMs?: number[];
}

export const MAX_SUBS_PER_DEVICE_THREAD = 4;
export const MAX_SUBS_PER_DEVICE = 16;

function sleepUnref(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/**
 * ARGUS-07: a dispatch timeout/connection failure is ambiguous — T3 may have
 * accepted the message — so the shared task must survive for an idempotent retry.
 * Only definitive rejections end it.
 */
export function isAmbiguousDispatchError(err: unknown): boolean {
  if (isT3Timeout(err)) return true;
  const message = err instanceof Error ? err.message : String(err);
  // ARGUS-26: pre-send errors ("token not configured", "socket not open", "ECONNREFUSED")
  // guarantee T3 never received the message, so they are definitive rejections, not ambiguous.
  if (/token not configured|socket not open|ECONNREFUSED/i.test(message)) return false;
  return /socket closed|T3SocketError|timed out|TimeoutError/i.test(message);
}

interface Subscription {
  subId: string;
  deviceId: string;
  threadId: string;
  send: (payload: Record<string, unknown>) => void;
  handle: T3StreamHandle | null;
  cancelled: boolean;
  lastSequence: number | undefined;
}

export type ChatOpResult =
  | { ok: true; data: any }
  | { ok: false; error: BridgeError };

function toChatError(err: unknown): BridgeError {
  if (err instanceof ChatPolicyError) return err.toBridgeError();
  const message = err instanceof Error ? err.message : String(err);
  if (/socket not open|ECONNREFUSED|token|websocket-ticket/i.test(message)) {
    return bridgeError("t3_unavailable", "T3 is unavailable; retry shortly.", { retryable: true });
  }
  return bridgeError("t3_rejected", sanitizeSocketDetail(message).slice(0, 300));
}

export class T3ChatAdapter {
  private opts: T3ChatAdapterOptions;
  private index: ScopeIndex | null = null;
  private shellFetchedAt = 0;
  private shellCacheMs: number;
  private sharedClient: (() => Promise<T3ClientLike>) | null = null;
  private subscriptions = new Map<string, Subscription>();
  private subCounter = 0;
  private sendQueues = new Map<string, Promise<void>>();

  constructor(opts: T3ChatAdapterOptions) {
    this.opts = opts;
    this.shellCacheMs = opts.shellCacheMs ?? 15_000;
    if (opts.createSharedClient) {
      this.sharedClient = opts.createSharedClient;
    } else if (opts.createClient) {
      // Test seam: an injected factory already returns a ready client-like object.
      const make = opts.createClient;
      this.sharedClient = () => make();
    }
  }

  close(): void {
    for (const sub of this.subscriptions.values()) {
      sub.cancelled = true;
      try { sub.handle?.cancel(); } catch { /* socket already gone */ }
    }
    this.subscriptions.clear();
  }

  /** WS relay entry (ExtensionWsServer ChatRelay shape). */
  handleChatRequest(
    device: { deviceId: string; scopes: string[] },
    msg: Record<string, unknown>,
    send: (payload: Record<string, unknown>) => void,
  ): void {
    const id = typeof msg.id === "string" ? msg.id : null;
    const op = typeof msg.op === "string" ? msg.op : "";
    const args = (msg.args ?? {}) as Record<string, unknown>;
    void this.handleOp(device.deviceId, device.scopes as DeviceScope[], op, args, send)
      .then((result) => {
        if (result.ok) {
          send({ type: "chat.res", id, ok: true, data: result.data });
        } else {
          send({ type: "chat.res", id, ok: false, error: result.error });
        }
      })
      .catch((err) => {
        send({ type: "chat.res", id, ok: false, error: toChatError(err) });
      });
  }

  handleDeviceDisconnect(deviceId: string): void {
    for (const [subId, sub] of this.subscriptions) {
      if (sub.deviceId !== deviceId) continue;
      sub.cancelled = true;
      try { sub.handle?.cancel(); } catch { /* ignore */ }
      this.subscriptions.delete(subId);
    }
  }

  private async client(): Promise<T3ClientLike> {
    if (!this.sharedClient) {
      const getToken = this.opts.getToken;
      this.sharedClient = createSharedT3Client((() => {
        const token = getToken();
        if (!token) throw new Error("t3 token not configured (run: node bridge/cli.mts t3 setup)");
        // ARGUS-10: unary calls get a hard 30 s bound so serialPerThread never hangs.
        return new T3Client({ baseUrl: this.opts.baseUrl, token, clientLabel: "threebot-browser", timeoutMs: 30_000 });
      }) as never) as unknown as () => Promise<T3ClientLike>;
    }
    return this.sharedClient();
  }

  private scopeIndex(bots: BotInfo[]): ScopeIndex {
    if (!this.index) this.index = new ScopeIndex(bots, []);
    return this.index;
  }

  /** First snapshot value of orchestration.subscribeShell (Ada §2.3; pattern from t3-adapter). */
  private async fetchShellThreads(client: T3ClientLike): Promise<Array<{ id: string; projectId?: string | null }>> {
    if (!authorizeRpcTag("orchestration.subscribeShell")) return [];
    return new Promise((resolve, reject) => {
      let handle: T3StreamHandle | undefined;
      const timer = setTimeout(() => {
        try { handle?.cancel(); } catch { /* ignore */ }
        reject(new Error("Timed out waiting for orchestration.subscribeShell"));
      }, 15_000);
      timer.unref();
      handle = client.stream("orchestration.subscribeShell", { omitIdleSubagents: true }, (frame: any) => {
        if (frame?.kind === "snapshot" && Array.isArray(frame.snapshot?.threads)) {
          clearTimeout(timer);
          const threads = frame.snapshot.threads;
          try { handle?.cancel(); } catch { /* ignore */ }
          resolve(threads);
        }
      });
      void handle.done.then(
        () => { clearTimeout(timer); reject(new Error("T3 ended subscribeShell before its snapshot")); },
        (err) => { clearTimeout(timer); reject(err); },
      );
    });
  }

  private async assertBotThread(threadId: string, bots: BotInfo[]): Promise<AuthorizeResult & { botSlug?: string }> {
    const index = this.scopeIndex(bots);
    const direct = index.assertThreadInScope(threadId);
    if (direct.ok) {
      const slug = index.botSlugForThread(threadId);
      return slug ? { ok: true, botSlug: slug } : direct;
    }
    // Unknown thread: refresh the shell index once within the cache window.
    if (Date.now() - this.shellFetchedAt >= this.shellCacheMs) {
      try {
        const client = await this.client();
        const threads = await this.fetchShellThreads(client);
        index.updateShell(threads);
        this.shellFetchedAt = Date.now();
      } catch { /* fall through to the denial below */ }
    }
    const retry = index.assertThreadInScope(threadId);
    if (retry.ok) {
      const slug = index.botSlugForThread(threadId);
      return slug ? { ok: true, botSlug: slug } : retry;
    }
    return retry;
  }

  async handleOp(
    deviceId: string,
    scopes: readonly DeviceScope[],
    op: string,
    args: Record<string, unknown>,
    send?: (payload: Record<string, unknown>) => void,
  ): Promise<ChatOpResult> {
    try {
      const share = (args.share ?? null) as { tabId?: unknown; expectedOrigin?: unknown } | null;
      const authz = authorizeChatOp(op, scopes, { share: Boolean(share) });
      if (!authz.ok) return { ok: false, error: bridgeError(authz.code, authz.message) };

      switch (op) {
        case "bots.list": {
          return { ok: true, data: { bots: readBots(this.opts.botsRoot) } };
        }
        case "subscribe": {
          const { threadId, afterSequence } = validateSubscribeArgs(args);
          const bots = readBots(this.opts.botsRoot);
          const scope = await this.assertBotThread(threadId, bots);
          if (!scope.ok) return { ok: false, error: bridgeError(scope.code, scope.message) };
          if (!send) return { ok: false, error: bridgeError("invalid_arguments", "subscribe requires a live channel.") };
          // ARGUS-09d: reference-counted subscriptions with a hard per-device bound.
          let perThread = 0;
          let perDevice = 0;
          for (const sub of this.subscriptions.values()) {
            if (sub.deviceId !== deviceId) continue;
            perDevice += 1;
            if (sub.threadId === threadId) perThread += 1;
          }
          if (perThread >= MAX_SUBS_PER_DEVICE_THREAD || perDevice >= MAX_SUBS_PER_DEVICE) {
            return { ok: false, error: bridgeError("rate_limited", "Too many chat subscriptions for this device.") };
          }
          const subId = await this.openSubscription(deviceId, threadId, afterSequence, send);
          return { ok: true, data: { subId, threadId } };
        }
        case "unsubscribe": {
          const subId = typeof args.subId === "string" ? args.subId : "";
          const sub = this.subscriptions.get(subId);
          if (sub && sub.deviceId === deviceId) {
            sub.cancelled = true;
            try { sub.handle?.cancel(); } catch { /* ignore */ }
            this.subscriptions.delete(subId);
          }
          return { ok: true, data: { subId, closed: true } };
        }
        case "interrupt": {
          const { threadId, runId } = validateInterruptArgs(args);
          const bots = readBots(this.opts.botsRoot);
          const scope = await this.assertBotThread(threadId, bots);
          if (!scope.ok) return { ok: false, error: bridgeError(scope.code, scope.message) };
          const client = await this.client();
          await client.dispatch({ type: "run.interrupt", threadId, runId, commandId: `interrupt-${Date.now()}` });
          return { ok: true, data: { threadId, runId, interrupted: true } };
        }
        case "send": {
          return await this.serialPerThread(String(args.threadId ?? ""), () => this.sendMessage(deviceId, args));
        }
        default:
          return { ok: false, error: bridgeError("operation_not_allowed", `Chat operation ${op} is not available.`) };
      }
    } catch (err) {
      return { ok: false, error: toChatError(err) };
    }
  }

  private async serialPerThread<T>(threadId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.sendQueues.get(threadId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    this.sendQueues.set(threadId, prev.then(() => current));
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private async openSubscription(
    deviceId: string,
    threadId: string,
    afterSequence: number | undefined,
    send: (payload: Record<string, unknown>) => void,
  ): Promise<string> {
    const client = await this.client();
    const subId = `sub_${++this.subCounter}`;
    const sub: Subscription = { subId, deviceId, threadId, send, handle: null, cancelled: false, lastSequence: afterSequence };
    this.subscriptions.set(subId, sub);
    this.attachStream(sub, client, afterSequence);
    return subId;
  }

  private attachStream(sub: Subscription, client: T3ClientLike, afterSequence: number | undefined): void {
    const payload: Record<string, unknown> = {
      threadId: sub.threadId,
      requestCompletionMarker: true,
      acceptBoundedSnapshot: true,
    };
    if (afterSequence !== undefined) payload.afterSequence = afterSequence;
    sub.handle = client.stream("orchestration.subscribeThread", payload, (frame: any) => {
      // ARGUS-11: the real snapshot sequence field is frame.snapshotSequence.
      const seq = typeof frame?.snapshotSequence === "number" ? frame.snapshotSequence
        : typeof frame?.sequence === "number" ? frame.sequence
        : typeof frame?.projection?.sequence === "number" ? frame.projection.sequence : undefined;
      if (seq !== undefined) sub.lastSequence = seq;
      sub.send({ type: "chat.frame", subId: sub.subId, frame });
    });
    void sub.handle.done.then(
      () => this.onStreamEnded(sub, client, "stream_ended"),
      () => this.onStreamEnded(sub, client, "stream_error"),
    ).catch(() => {});
  }

  private async onStreamEnded(sub: Subscription, _client: T3ClientLike, reason: string): Promise<void> {
    if (sub.cancelled || !this.subscriptions.has(sub.subId)) return;
    sub.send({ type: "chat.resync", subId: sub.subId });
    // ARGUS-10/22: bounded exponential backoff (~30 s total) against a FRESH client only,
    // so brief T3 restarts recover automatically with afterSequence instead of ending early.
    const delays = this.opts.reconnectDelaysMs ?? [100, 250, 500, 1000, 2000, 4000, 5000, 5000, 5000, 5000];
    for (const delay of delays) {
      await sleepUnref(delay);
      if (sub.cancelled || !this.subscriptions.has(sub.subId)) return;
      try {
        const fresh = await this.client();
        const readyState = (fresh as { ws?: { readyState?: unknown } }).ws?.readyState;
        if (readyState !== undefined && readyState !== 1) throw new Error("T3 socket not open");
        this.attachStream(sub, fresh, sub.lastSequence);
        return;
      } catch { /* next backoff step */ }
    }
    if (sub.cancelled || !this.subscriptions.has(sub.subId)) return;
    this.subscriptions.delete(sub.subId);
    sub.send({ type: "chat.end", subId: sub.subId, reason });
  }

  private async sendMessage(deviceId: string, args: Record<string, unknown>): Promise<ChatOpResult> {
    const threadId = typeof args.threadId === "string" ? args.threadId : "";
    const clientMessageId = typeof args.clientMessageId === "string" ? args.clientMessageId : "";
    const text = typeof args.text === "string" ? args.text : "";
    const bots = readBots(this.opts.botsRoot);
    const scope = await this.assertBotThread(threadId, bots);
    if (!scope.ok || !scope.botSlug) {
      return { ok: false, error: bridgeError(scope.ok ? "thread_out_of_scope" : scope.code, scope.ok ? "Thread is not in scope." : scope.message) };
    }
    const botSlug = scope.botSlug;

    const share = (args.share ?? null) as { tabId?: unknown; expectedOrigin?: unknown } | null;
    let shareReference: string | undefined;
    let createdTaskId: string | null = null;
    let createdDeviceId: string | null = null;

    if (share) {
      const tabId = share.tabId;
      const expectedOrigin = share.expectedOrigin;
      if (typeof tabId !== "number" || !Number.isInteger(tabId) || typeof expectedOrigin !== "string" || !expectedOrigin) {
        return { ok: false, error: bridgeError("invalid_arguments", "share requires numeric tabId and expectedOrigin.") };
      }
      // ARGUS-08: validate text (and the exact reference length) BEFORE creating any task.
      // The placeholder taskId has the same length as the real one, so sizes match exactly.
      const plannedReference = buildShareReference({ taskId: `tsk_${"0".repeat(32)}`, origin: expectedOrigin });
      buildSendCommand({ threadId, clientMessageId, text, shareReference: plannedReference });
      const taskResult = await this.opts.createSharedTask(deviceId, {
        bot: botSlug,
        tabId,
        expectedOrigin,
        clientMessageId,
      });
      if (!taskResult.ok) {
        // origin_changed carries currentOrigin for the panel's I5 confirmation.
        return { ok: false, error: taskResult.error };
      }
      const data = taskResult.data ?? {};
      const taskId = typeof data.taskId === "string" ? data.taskId : "";
      const origin = typeof data.origin === "string" ? data.origin : expectedOrigin;
      const created = this.opts.tasks.createShared({
        deviceId, botSlug, tabId, origin, taskId: taskId || undefined, clientMessageId,
      });
      if (!created.ok) {
        // Extension already created its side; tell it to drop the task (ARGUS-08 cleanup).
        if (taskId) {
          try { this.opts.onTaskDispatchFailed?.(deviceId, taskId, 1); } catch { /* best effort */ }
        }
        return { ok: false, error: bridgeError(created.code, created.message) };
      }
      createdTaskId = created.task.taskId;
      createdDeviceId = deviceId;
      shareReference = buildShareReference({ taskId: createdTaskId, origin });
    }

    try {
      const command = buildSendCommand({
        threadId,
        clientMessageId,
        text,
        ...(typeof args.freshContext === "boolean" ? { freshContext: args.freshContext } : {}),
        ...(shareReference ? { shareReference } : {}),
      });
      const client = await this.client();
      await client.dispatch(command);
    } catch (err) {
      if (createdTaskId && !isAmbiguousDispatchError(err)) {
        // ARGUS-07: notify the extension with the epoch BEFORE the bridge bumps it,
        // then end the bridge record. Ambiguous failures keep the task for retry.
        const epochBeforeEnd = this.opts.tasks.get(createdTaskId)?.epoch ?? 1;
        try { this.opts.onTaskDispatchFailed?.(createdDeviceId ?? deviceId, createdTaskId, epochBeforeEnd); } catch { /* best effort */ }
        this.opts.tasks.endTask(createdTaskId, "dispatch_failed");
      }
      return { ok: false, error: toChatError(err) };
    }
    return {
      ok: true,
      data: {
        messageId: clientMessageId,
        threadId,
        ...(createdTaskId ? { taskId: createdTaskId } : {}),
      },
    };
  }
}
