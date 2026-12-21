import { randomBytes } from "node:crypto";
import {
  TASK_IDLE_DETACH_MS,
  hostOf,
  sanitizeUntrustedTitle,
  type BridgeErrorCode,
  type TaskEndReason,
  type TaskKind,
  type TaskState,
  type TaskSummary,
  type TaskTabSummary,
} from "../../shared/browser-protocol.mts";

export interface TaskTabInput {
  tabId: number;
  origin: string;
  title?: string;
  titleUntrusted?: string;
}

export interface TaskRecord {
  taskId: string;
  deviceId: string;
  botSlug: string;
  kind: TaskKind;
  state: TaskState;
  epoch: number;
  groupId: number | null;
  lockedOrigin: string | null;
  clientMessageId: string | null;
  endReason: TaskEndReason | null;
  tabs: TaskTabSummary[];
  createdAt: number;
  lastCommandAt: number;
  stateBeforeOffline?: "standby" | "active" | "human_control";
  /** When set, mybrowser_act refuses until mybrowser_snapshot completes at or after this epoch (post-handback / ambiguous outcome). */
  snapshotRequiredEpoch?: number;
}

export type TaskValidation =
  | { ok: true; task: TaskRecord }
  | { ok: false; code: BridgeErrorCode; message: string };

export type CreateSharedResult =
  | { ok: true; task: TaskRecord; reused: boolean }
  | { ok: false; code: "tab_not_in_task"; message: string };

function tabSummary(input: TaskTabInput): TaskTabSummary {
  return {
    tabId: input.tabId,
    origin: input.origin,
    host: hostOf(input.origin) ?? "",
    titleUntrusted: sanitizeUntrustedTitle(input.titleUntrusted ?? input.title ?? ""),
  };
}

function newTaskId(): string {
  return `tsk_${randomBytes(16).toString("hex")}`; // 128 bits
}

export class TaskManager {
  private tasks = new Map<string, TaskRecord>();
  private byClientMessage = new Map<string, string>(); // `${deviceId}:${clientMessageId}` -> taskId
  private now: () => number;

  constructor(opts: { now?: () => number } = {}) {
    this.now = opts.now ?? (() => Date.now());
  }

  private liveTabOwner(deviceId: string, tabId: number, exceptTaskId?: string): TaskRecord | null {
    for (const rec of this.tasks.values()) {
      if (rec.deviceId !== deviceId || rec.state === "ended" || rec.taskId === exceptTaskId) continue;
      if (rec.tabs.some((t) => t.tabId === tabId)) return rec;
    }
    return null;
  }

  createOwn(args: {
    deviceId: string;
    botSlug: string;
    groupId: number;
    tabs: TaskTabInput[];
    taskId?: string;
  }): TaskRecord {
    const t = this.now();
    const rec: TaskRecord = {
      taskId: args.taskId ?? newTaskId(),
      deviceId: args.deviceId,
      botSlug: args.botSlug,
      kind: "own",
      state: "standby",
      epoch: 1,
      groupId: args.groupId,
      lockedOrigin: null,
      clientMessageId: null,
      endReason: null,
      tabs: args.tabs.map(tabSummary),
      createdAt: t,
      lastCommandAt: t,
    };
    this.tasks.set(rec.taskId, rec);
    return rec;
  }

  createShared(args: {
    deviceId: string;
    botSlug: string;
    tabId: number;
    origin: string;
    title?: string;
    taskId?: string;
    clientMessageId?: string;
  }): CreateSharedResult {
    // ARGUS-15: reuse only when device, bot, tab and origin all match. A reused
    // identity from another tab/bot must create its own record, never alias.
    const sameShare = (rec: TaskRecord) =>
      rec.deviceId === args.deviceId && rec.botSlug === args.botSlug
      && rec.tabs[0]?.tabId === args.tabId && rec.lockedOrigin === args.origin;
    if (args.clientMessageId) {
      const existingId = this.byClientMessage.get(`${args.deviceId}:${args.clientMessageId}`);
      const existing = existingId ? this.tasks.get(existingId) : undefined;
      if (existing && existing.state !== "ended" && sameShare(existing)) return { ok: true, task: existing, reused: true };
    }
    if (args.taskId) {
      const existing = this.tasks.get(args.taskId);
      if (existing && existing.state !== "ended") {
        if (sameShare(existing)) return { ok: true, task: existing, reused: true };
        return {
          ok: false,
          code: "tab_not_in_task",
          message: "That taskId already belongs to a different share; refusing to alias it.",
        };
      }
    }
    const owner = this.liveTabOwner(args.deviceId, args.tabId);
    if (owner) {
      return {
        ok: false,
        code: "tab_not_in_task",
        message: `Tab ${args.tabId} already belongs to another live task; a tab serves at most one task.`,
      };
    }
    const t = this.now();
    const rec: TaskRecord = {
      taskId: args.taskId ?? newTaskId(),
      deviceId: args.deviceId,
      botSlug: args.botSlug,
      kind: "shared",
      state: "standby",
      epoch: 1,
      groupId: null,
      lockedOrigin: args.origin,
      clientMessageId: args.clientMessageId ?? null,
      endReason: null,
      tabs: [tabSummary({ tabId: args.tabId, origin: args.origin, title: args.title })],
      createdAt: t,
      lastCommandAt: t,
    };
    this.tasks.set(rec.taskId, rec);
    if (args.clientMessageId) {
      this.byClientMessage.set(`${args.deviceId}:${args.clientMessageId}`, rec.taskId);
    }
    return { ok: true, task: rec, reused: false };
  }

  get(taskId: string): TaskRecord | null {
    return this.tasks.get(taskId) ?? null;
  }

  listForBot(botSlug: string): TaskSummary[] {
    return [...this.tasks.values()]
      .filter((t) => t.botSlug === botSlug && t.state !== "ended")
      .map((t) => this.toSummary(t));
  }

  listForDevice(deviceId: string): TaskSummary[] {
    return [...this.tasks.values()]
      .filter((t) => t.deviceId === deviceId && t.state !== "ended")
      .map((t) => this.toSummary(t));
  }

  /** A command arriving turns standby into active and resets the idle-detach clock. */
  noteCommand(taskId: string): void {
    const rec = this.tasks.get(taskId);
    if (!rec || rec.state === "ended") return;
    rec.lastCommandAt = this.now();
    if (rec.state === "standby") rec.state = "active";
  }

  /** active -> standby after TASK_IDLE_DETACH_MS without commands. Tasks never expire. */
  sweepIdle(): TaskRecord[] {
    const t = this.now();
    const transitioned: TaskRecord[] = [];
    for (const rec of this.tasks.values()) {
      if (rec.state === "active" && t - rec.lastCommandAt >= TASK_IDLE_DETACH_MS) {
        rec.state = "standby";
        transitioned.push(rec);
      }
    }
    this.pruneEnded();
    return transitioned;
  }

  /** ARGUS-20: bound memory by forgetting the oldest ended records (and their idempotency keys). */
  pruneEnded(maxEnded = 100): number {
    const ended = [...this.tasks.values()]
      .filter((rec) => rec.state === "ended")
      .sort((a, b) => a.createdAt - b.createdAt);
    let pruned = 0;
    for (const rec of ended.slice(0, Math.max(0, ended.length - maxEnded))) {
      this.tasks.delete(rec.taskId);
      pruned += 1;
    }
    if (pruned > 0) {
      for (const [key, taskId] of this.byClientMessage) {
        if (!this.tasks.has(taskId)) this.byClientMessage.delete(key);
      }
    }
    return pruned;
  }

  /** Live records for a bot (internal routing/notification use; handles stay out of MCP status). */
  recordsForBot(botSlug: string): TaskRecord[] {
    return [...this.tasks.values()].filter((t) => t.botSlug === botSlug && t.state !== "ended");
  }

  /** Require a fresh mybrowser_snapshot before allowing further actions in this task. */
  markSnapshotRequired(taskId: string, epoch?: number): void {
    const rec = this.tasks.get(taskId);
    if (!rec || rec.state === "ended") return;
    rec.snapshotRequiredEpoch = Math.max(rec.snapshotRequiredEpoch ?? 0, epoch ?? rec.epoch);
  }

  /** Clear the fresh-snapshot requirement once mybrowser_snapshot succeeds in this epoch. */
  clearSnapshotRequired(taskId: string, epoch: number): void {
    const rec = this.tasks.get(taskId);
    if (!rec || rec.snapshotRequiredEpoch === undefined) return;
    if (epoch >= rec.snapshotRequiredEpoch) rec.snapshotRequiredEpoch = undefined;
  }

  updateFromExtension(args: {
    deviceId: string;
    taskId: string;
    state: TaskState;
    epoch: number;
    reason?: TaskEndReason;
    tabs?: TaskTabInput[];
    groupId?: number | null;
  }): TaskRecord | null {
    const rec = this.tasks.get(args.taskId);
    if (!rec || rec.deviceId !== args.deviceId) return null;
    // Extension owns revocation: ended always wins and is never resurrected.
    if (args.state === "ended") {
      if (rec.state !== "ended") {
        rec.state = "ended";
        rec.endReason = args.reason ?? rec.endReason ?? "bot_closed";
        rec.epoch = Math.max(rec.epoch + 1, args.epoch);
      }
      return rec;
    }
    if (rec.state === "ended") return rec;
    if (args.epoch < rec.epoch) return rec;
    const prevState = rec.state;
    rec.epoch = args.epoch;
    rec.state = args.state;
    // Returning from human control forces a fresh snapshot before the bot can act again
    // (the human may have scrolled, navigated, or edited the page while holding control).
    if (prevState === "human_control" && args.state !== "human_control") {
      rec.snapshotRequiredEpoch = Math.max(rec.snapshotRequiredEpoch ?? 0, rec.epoch);
    }
    if (args.tabs) rec.tabs = args.tabs.map(tabSummary);
    if (args.groupId !== undefined) rec.groupId = args.groupId;
    rec.lastCommandAt = this.now();
    return rec;
  }

  markDeviceOffline(deviceId: string): void {
    for (const rec of this.tasks.values()) {
      if (rec.deviceId !== deviceId || rec.state === "ended") continue;
      // Connection lifecycle and human-control lifecycle are separate: losing WS never
      // clears or masks `human_control`.
      if (rec.state === "standby" || rec.state === "active") {
        rec.stateBeforeOffline = rec.state;
        rec.state = "paused_offline";
      }
    }
  }

  reconcileOnReconnect(
    deviceId: string,
    extTasks: Array<{ taskId: string; state: TaskState; epoch: number; stateBeforeOffline?: TaskState }>,
  ): TaskSummary[] {
    const extById = new Map(extTasks.map((t) => [t.taskId, t]));
    const active: TaskSummary[] = [];
    for (const rec of this.tasks.values()) {
      if (rec.deviceId !== deviceId || rec.state === "ended") continue;
      const ext = extById.get(rec.taskId);
      if (!ext || ext.state === "ended") {
        rec.state = "ended";
        rec.endReason = "browser_restart";
        rec.epoch = Math.max(rec.epoch + 1, ext?.epoch ?? rec.epoch + 1);
        continue;
      }
      const prevEffective = rec.state === "paused_offline" ? rec.stateBeforeOffline : rec.state;
      // ARGUS-06/23: the extension's live non-offline view wins (e.g. if the user took
      // control and handed it back while offline, ext.state="standby" wins over stale
      // bridge memory). Bridge stateBeforeOffline is only a fallback when both sides are paused_offline.
      if (ext.state === "human_control") {
        rec.state = "human_control";
      } else if (ext.state === "paused_offline") {
        rec.state = ext.stateBeforeOffline ?? rec.stateBeforeOffline ?? "standby";
      } else {
        rec.state = ext.state;
      }
      rec.stateBeforeOffline = undefined;
      rec.epoch = Math.max(rec.epoch, ext.epoch);
      if (prevEffective === "human_control" && rec.state !== "human_control") {
        rec.snapshotRequiredEpoch = Math.max(rec.snapshotRequiredEpoch ?? 0, rec.epoch);
      }
      active.push(this.toSummary(rec));
    }
    return active;
  }

  validateCommand(args: { taskId: string; botSlug: string; epoch: number }): TaskValidation {
    const rec = this.tasks.get(args.taskId);
    if (!rec || rec.botSlug !== args.botSlug) {
      return { ok: false, code: "no_task", message: "Unknown task for this bot." };
    }
    if (rec.state === "ended") {
      return { ok: false, code: "task_ended", message: "Task has ended." };
    }
    if (args.epoch !== rec.epoch) {
      return { ok: false, code: "aborted_by_human", message: "Task epoch changed; a Stop or takeover superseded this command." };
    }
    if (rec.state === "human_control") {
      return { ok: false, code: "human_in_control", message: "The user has taken control of this task." };
    }
    if (rec.state === "paused_offline") {
      return { ok: false, code: "device_offline", message: "Device is offline; task is paused." };
    }
    return { ok: true, task: rec };
  }

  checkSharedNavigation(taskId: string, targetOrigin: string): TaskValidation {
    const rec = this.tasks.get(taskId);
    if (!rec) return { ok: false, code: "no_task", message: "Unknown task." };
    if (rec.kind === "shared" && rec.lockedOrigin && targetOrigin !== rec.lockedOrigin) {
      return {
        ok: false,
        code: "shared_tab_origin_locked",
        message: `Shared tab is locked to ${rec.lockedOrigin}; the bot cannot navigate it to another origin.`,
      };
    }
    return { ok: true, task: rec };
  }

  takeOver(taskId: string): TaskRecord | null {
    const rec = this.tasks.get(taskId);
    if (!rec || rec.state === "ended") return null;
    rec.state = "human_control";
    rec.epoch += 1;
    return rec;
  }

  handBack(taskId: string): TaskRecord | null {
    const rec = this.tasks.get(taskId);
    if (!rec || rec.state === "ended") return null;
    rec.state = "standby";
    rec.epoch += 1;
    rec.lastCommandAt = this.now();
    return rec;
  }

  endTask(taskId: string, reason: TaskEndReason): TaskRecord | null {
    const rec = this.tasks.get(taskId);
    if (!rec || rec.state === "ended") return rec ?? null;
    rec.state = "ended";
    rec.endReason = reason;
    rec.epoch += 1;
    return rec;
  }

  endAllForBot(botSlug: string, reason: TaskEndReason = "bot_disabled", deviceId?: string): void {
    for (const rec of this.tasks.values()) {
      if (rec.botSlug === botSlug && rec.state !== "ended" && (!deviceId || rec.deviceId === deviceId)) {
        this.endTask(rec.taskId, reason);
      }
    }
  }

  revokeAllForDevice(deviceId: string): void {
    for (const rec of this.tasks.values()) {
      if (rec.deviceId === deviceId && rec.state !== "ended") this.endTask(rec.taskId, "device_revoked");
    }
  }

  /** Status for MCP: counts only, never task handles. */
  statusForBot(botSlug: string, opts: { enabledHere: boolean; deviceOnline: boolean }): { device: "online" | "offline"; enabledHere: boolean; activeTasks: number; note: string } {
    const activeTasks = [...this.tasks.values()].filter((t) => t.botSlug === botSlug && t.state !== "ended").length;
    if (!opts.enabledHere || !opts.deviceOnline) {
      return {
        device: opts.deviceOnline ? "online" : "offline",
        enabledHere: opts.enabledHere,
        activeTasks,
        note: "Este bot no está habilitado en este navegador o el dispositivo está apagado.",
      };
    }
    return {
      device: "online",
      enabledHere: true,
      activeTasks,
      note: activeTasks > 0
        ? `${activeTasks} tarea${activeTasks === 1 ? "" : "s"} vivas (grupos propios y pestañas compartidas). Los handles de tarea no se exponen.`
        : "Sin tareas vivas. Abre una con mybrowser_open cuando el usuario lo pida.",
    };
  }

  toSummary(rec: TaskRecord): TaskSummary {
    return {
      taskId: rec.taskId,
      botSlug: rec.botSlug,
      kind: rec.kind,
      state: rec.state,
      epoch: rec.epoch,
      groupId: rec.groupId,
      lockedOrigin: rec.lockedOrigin,
      endReason: rec.endReason,
      tabs: rec.tabs.map((t) => ({ ...t })),
    };
  }
}
