import type { AvatarMaterialName } from "../../../shared/avatar-material.mts";
import type { IosStatusBarStyle } from "../../../shared/ios-status-bar.mts";
import type { BuiltinPaletteId } from "../../../shared/theme-preferences.mts";

export type DetailsTab = "details" | "instructions" | "library" | "computer" | "memory";

export type Bot = {
  slug: string;
  workspaceRoot: string;
  name: string;
  label: string;
  shape: string;
  color: string;
  material?: AvatarMaterialName;
  avatarImage?: string | null;
  avatarPetdex?: string | null;
  /** The animated WebP the still was cropped from; stored and served by the gateway. */
  avatarAnimation?: string | null;
  /** The Bot's own object look, for `shape: "object:<its id>"`. Unvalidated until read through objectAvatars. */
  avatarDefinition?: unknown;
  section: string | null;
  pinned: boolean;
  hidden: boolean;
  primary: boolean;
  creator?: boolean;
  notifications: boolean;
  projectId: string | null;
  mainThreadId: string | null;
  createdAt: string;
  updatedAt?: string;
  model?: ModelSelection | null;
  /** Made from an existing T3 project: it works in that project's folder and keeps its own files in `.bot/`. */
  adopted?: boolean;
  /** The machine the Bot is currently active on ("local": the gateway's, or a remote environmentId). */
  environmentId?: string;
  /** Portable placement metadata: where the Bot is homed, currently active, and per-machine threads. */
  policy?: "pinned" | "portable";
  homeEnvironmentId?: string;
  activeEnvironmentId?: string;
  fallbackOrder?: string[];
  placementEpoch?: number;
  placements?: Record<string, { environmentId: string; projectId: string; mainThreadId: string; role: string; updatedAt: string }>;
  /** This Bot's own "Where coding work runs"; absent or null uses the global setting. */
  codingWork?: CodingWork | null;
  /** The T3 routine that tidies this Bot's memory; absent means it has never been set up here. */
  memoryTidyRoutineId?: string;
  /** How Executor answers app approval prompts for this Bot; absent keeps the configured default. */
  executorApproval?: "ask" | "automatic";
};

/** A T3 project on this machine that could become a Bot. */
export type AdoptableProject = {
  id: string; title: string; workspaceRoot: string;
  /** "local", or the T3 environmentId of the machine the project is on. */
  environmentId: string;
  /** The machine's name, for a project on another machine. */
  machineLabel?: string;
  archived: boolean; exists: boolean; git: boolean;
  /** A project on another machine: the threads it could keep as its main conversation. */
  threads?: Array<{ id: string; title: string; updatedAt: string | null }>;
};

/** A machine as Settings → Machines lists it (server/machines.mts). */
export type Machine = {
  environmentId: string; label: string; local: boolean; status: "online" | "asleep" | "unreachable" | "expired"; lastSeenAt: string | null;
  t3Version: string | null; threebotVersion: string | null; laptop: boolean;
  /** local: this machine. direct: a session there (live threads and files). linked: through T3's link. none: link expired. */
  route: "local" | "direct" | "linked" | "none"; paired: boolean; lastError: string | null;
  alwaysOn?: boolean;
  access?: string | null;
  canAutoPair?: boolean;
  canStreamLinked?: boolean;
  canHandoff?: boolean;
  scheduledTaskGateScripts?: boolean;
  threebotUrl?: string | null;
  threebotStatus?: "detected" | "unreachable" | "not_detected" | "unknown";
  threebotHttpStatus?: number;
  threebotUnreachableUrl?: string;
  tailscaleHost?: string | null;
};
export type CodingMachine = { environmentId: string; label: string };
/** Settings → Machines → Where coding work runs. environmentId "local" is the machine Threebot runs on. */
export type CodingWork = { preferred: CodingMachine | null; fallback: CodingMachine | null };

/** The roster line for a conversation, which T3's shell stream leaves empty. */
export type ThreadPreview = { kind: "text" | "attachment" | "question" | "sent"; role: "user" | "assistant"; text: string; at: string | null; routine?: { taskId: string; runId: string }; routineOrigin?: { taskId: string; runId: string }; remoteWork?: { kind: "active" } | { kind: "done"; at: string }; pass?: true;
  /** A T3 move or feedback card (or a newer request) still waiting on the user in this thread. */
  pendingCard?: { id: string; type: string } };

export type ThreadMeta = { reactions: Record<string, string[]>; voiceCalls: { at: string; seconds: number }[] };

export type GithubFeedbackMode = "ask" | "background" | "off";

export type Settings = {
  userName: string;
  theme: "system" | "light" | "dark";
  palette: BuiltinPaletteId;
  accent: "bot" | "black";
  locale?: string;
  timezone: string;
  autoReview: boolean;
  /** Requests relayed from the user's other chats and Bots carry their permission. */
  chatPermissions: boolean;
  rules: { alwaysAsk: string[]; allowWithoutAsking: string[] };
  sections: string[];
  defaultModel: ModelSelection | null;
  /** Settings → Avatar drawing model. Null picks a fast model automatically (see lib/avatarDrawing). */
  avatarDrawingModel?: ModelSelection | null;
  /** Settings → Labs: experimental features, saved on the server because they change what Bots get. */
  beta: { projects: boolean; settleBotThreads?: boolean; profiles?: boolean; executor?: boolean };
  codingWork?: CodingWork | null;
  /** Settings → Computer → Remote desktop: shown in the Computer view instead of T3's browser. */
  desktop?: { url: string; howTo: string } | null;
  /** The "Star Threebot on GitHub" reminder was starred or closed: it never shows again. */
  starReminderDismissed?: boolean;
  /** Settings → General: Bot-suggested GitHub issues for Threebot ("ask" | "background" | "off"). */
  githubFeedback?: GithubFeedbackMode;
  /** Settings → Appearance: show grouped tool/command activity rows in Bot chats (default false). */
  showToolActivity?: boolean;
  /** Settings → Appearance: `apple-mobile-web-app-status-bar-style` for the iPhone Home Screen app. */
  iosStatusBarStyle?: IosStatusBarStyle;
};

export type ProviderOptionSelection = { id: string; value: string | boolean };

export type ModelSelection = {
  instanceId: string;
  model: string;
  options?: ProviderOptionSelection[];
};

export type RunStatus =
  | "idle"
  | "preparing"
  | "queued"
  | "starting"
  | "running"
  | "waiting"
  | "completed"
  | "interrupted"
  | "failed"
  | "cancelled"
  | "rolled_back";

export type ThreadShell = {
  id: string;
  projectId: string;
  title: string;
  status: RunStatus;
  activityRunStatus?: RunStatus | null;
  activityRunStartedAt?: string | null;
  activeRunId: string | null;
  latestRunId: string | null;
  /** Missing on older servers; explicit null means no completed latest run. */
  latestRunCompletedAt?: string | null;
  latestRunStartedAt?: string | null;
  latestRunRequestedAt?: string | null;
  modelSelection: ModelSelection;
  runtimeMode: string;
  /** Optional: older shells omit it. */
  interactionMode?: string;
  /** `userOnly` (newer T3 Code): a secret or link card only the user can answer. */
  pendingRuntimeRequest: { id: string; kind: string; blocking: boolean; userOnly?: boolean } | null;
  /** T3 Code's move of this thread to a linked machine (pending, departing, departed or failed). */
  handoff?: unknown;
  latestVisibleMessage: { id: string; role: string; text: string; updatedAt: string } | null;
  latestUserMessageAt: string | null;
  lineage: { parentThreadId: string | null; relationshipToParent: string | null; rootThreadId: string; sideChat?: boolean; workflowStep?: boolean };
  delegatedFrom?: { environmentId: string; threadId: string };
  /** Set when the thread works in its own git worktree instead of the project's folder. */
  worktreePath?: string | null;
  archivedAt: string | null;
  /** Settlement is an inbox lifecycle, independent of the latest run outcome. */
  settledOverride?: "settled" | "active" | null;
  settledAt?: string | null;
  unsettledAt?: string | null;
  snoozedUntil?: string | null;
  autoSettleDisabledAt?: string | null;
  pinnedAt?: string | null;
  pinOrderKey?: string | null;
  activeOrderKey?: string | null;
  lastErrorClass?: string | null;
  limitRecovery?: unknown;
  environmentId?: string;
  lastVisitedAt: string | null;
  lastError?: string | null;
  /** T3 Code's Thread groups (0.1.16+): absent on older servers, null when ungrouped. Read it through threadGroupOf, which honours the machine's setting. */
  group?: ThreadGroup | null;
  /** Thread tags (`thread.tags.set`), absent on older T3 servers. */
  tags?: string[];
  createdAt: string;
  updatedAt: string;
};

/** Threads that share an id are one group, across projects and machines. T3 Code has no group entity. */
export type ThreadGroup = { id: string; name: string };

export type Subagent = {
  id: string;
  title: string | null;
  status: string;
  /** True when an idle provider-native subagent (e.g. a parked swarm worker) is waiting to be woken. */
  parked?: boolean;
  childThreadId: string | null;
  remoteChild?: { threadId: string; environmentId: string; label?: string; stoppedThere?: boolean };
  /** The harness and model T3 runs the task on; older servers may omit them. */
  driver?: string | null;
  providerInstanceId?: string | null;
  model?: string | null;
  progress?: string | null;
  completionDelivery?: { state: string; observedByRunId?: string | null } | null;
  result: string | null;
  startedAt: string | null;
  completedAt: string | null;
  updatedAt: string;
};

export type ProjectShell = {
  id: string;
  title: string;
  workspaceRoot: string;
  defaultModelSelection: ModelSelection | null;
  /** Set in T3 Code; missing on older servers. */
  pinnedAt?: string | null;
  archivedAt?: string | null;
  createdAt: string;
  updatedAt: string;
};

export type TurnItem = {
  id: string;
  threadId: string;
  runId: string | null;
  ordinal: number;
  status: string;
  title: string | null;
  type: string;
  startedAt: string | null;
  completedAt: string | null;
  updatedAt: string;
  parentItemId: string | null;
  [k: string]: any;
};

export type Run = {
  id: string;
  ordinal: number;
  status: RunStatus;
  requestedAt: string;
  startedAt: string | null;
  completedAt: string | null;
  modelSelection: ModelSelection;
  userMessageId?: string;
};

export type RuntimeRequest = {
  id: string;
  kind: string;
  status: "pending" | "resolved" | "expired" | "cancelled";
  responseCapability?: { type: string };
};

export type ProviderOptionChoice = { id: string; label: string; description?: string; isDefault?: boolean };

export type ProviderOptionDescriptor =
  | {
      id: string;
      label: string;
      description?: string;
      type: "select";
      options: ProviderOptionChoice[];
      currentValue?: string;
      promptInjectedValues?: string[];
    }
  | { id: string; label: string; description?: string; type: "boolean"; currentValue?: boolean };

export type ProviderModel = {
  slug: string;
  name: string;
  shortName?: string;
  subProvider?: string;
  aliases?: string[];
  isCustom?: boolean;
  isDefault?: boolean;
  isLegacy?: boolean;
  badge?: "new";
  capabilities?: { optionDescriptors?: ProviderOptionDescriptor[] };
};

export type ProviderAuth = {
  status?: string;
  type?: string;
  label?: string;
  email?: string;
};

export type Provider = {
  instanceId: string;
  driver: string;
  displayName: string;
  enabled: boolean;
  status: string;
  accentColor?: string;
  auth?: ProviderAuth;
  message?: string;
  models: ProviderModel[];
  /** False when the provider can't roll a conversation back (T3 Code hides Revert for it). */
  supportsConversationRollback?: boolean;
};

/** Per provider instance, from T3's `server.getConfig().settings.providerModelPreferences`. */
export type ProviderModelPreferences = Record<string, { hiddenModels: string[]; modelOrder: string[] }>;

export type ScheduledTask = {
  id: string;
  /** The paired machine whose T3 owns this routine; absent for this machine's own. Threebot adds it, T3 does not send it. */
  environmentId?: string;
  title: string;
  prompt: string;
  enabled: boolean;
  schedule:
    | { type: "interval"; everyMs: number }
    | { type: "fixed_time"; timeOfDay: string; weekdays?: number[] }
    | { type: "once"; runAt: string }
    | { type: "webhook"; [k: string]: unknown };
  projectId: string;
  threadId: string | null;
  /** Where runs go. T3 versions before thread modes omit it; their bound tasks continue the conversation. */
  threadMode?: "new_thread" | "continue" | "fresh_session";
  /** The model T3 starts a thread with. A run bound to an existing thread follows that thread's model instead. */
  modelSelection?: ModelSelection;
  runtimeMode?: string;
  interactionMode?: string;
  workspaceStrategy?: unknown;
  /** Stamped on each run's message. T3 keeps createdBy from creation but overwrites creationSource on every save, so edits send back what is stored. */
  createdBy?: "user" | "agent" | "system";
  creationSource?: "web" | "mobile" | "mcp" | "provider" | "server";
  nextRunAt?: string | null;
  lastRunAt?: string | null;
  lastRunStatus?: string | null;
  lastRunError?: string | null;
  /** True when the last succeeded dispatch is still waiting in the thread queue unread by the agent. */
  lastRunQueued?: boolean;
  /** True while the turn triggered by the last succeeded dispatch is still in progress. */
  lastRunInProgress?: boolean;
  runCount?: number;
  /** Why T3 won't run this task at all, such as an administrator's policy. */
  blockedByPolicy?: string;
  /** Fallback model chain (up to 6 models across 3 provider families). */
  fallbackModels?: { instanceId: string; model: string }[];
  /** Zero-token gate script run before each scheduled run (exit 0 runs; any non-zero exit skips). */
  gateScript?: string | null;
};

export type SnoozePreset = { kind: "after"; minutes: number } | { kind: "at"; day: "today" | "tomorrow" | "monday" | "tuesday" | "wednesday" | "thursday" | "friday" | "saturday" | "sunday"; time: string };
export type RuntimeFeatures = { shellOlderSettled: boolean; threadFind: boolean; threadResumeCompletionMarker: boolean; sideChats: boolean; threadForceStop: boolean; voiceTranscription: boolean; freshContext: boolean; scheduledTaskThreadModes: boolean; scheduledTaskGateScripts?: boolean; linkThreadStream?: boolean; htmlPreviewTheme?: boolean };
