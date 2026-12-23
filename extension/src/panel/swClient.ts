// Panel <-> service-worker client. State arrives over the runtime port; one-shot
// questions use runtime.sendMessage. The chat relay is gone (Embed v3): the panel
// embeds the real Threebot UI instead of speaking chat itself.

export interface SwTaskRecording {
  recordingId: string;
  tabId: number;
  startedAt: number;
  maxDurationMs: number;
  stopping?: boolean;
}

export interface SwTask {
  taskId: string;
  botSlug: string;
  kind: "own" | "shared";
  state: "standby" | "active" | "human_control" | "paused_offline" | "ended";
  epoch: number;
  groupId: number | null;
  lockedOrigin: string | null;
  endReason: string | null;
  tabs: Array<{ tabId: number; origin: string; host: string; titleUntrusted: string }>;
  acting?: boolean;
  titleHint?: string;
  stopping?: boolean;
  recording?: SwTaskRecording | null;
}

export interface SwThreebotApproval {
  attemptId: string;
  status: "pending" | "approved" | "expired" | "cancelled" | "superseded";
  reason: string | null;
  verificationCode: string;
  startedAt: number;
  endedAt: number | null;
}

export interface SavedGrant {
  id: string;
  botSlug: string;
  action: "evaluate" | "upload";
  scope: "origin" | "all";
  origin?: string;
  createdAt: number;
}

export interface PendingConfirmation {
  id: string;
  botSlug: string;
  actionLabel: string;
  host: string;
  expiresAt: number;
  detail?: string;
  grantAction?: "evaluate" | "upload";
  origin?: string;
  sensitive?: boolean;
}

export interface SwState {
  paired: boolean;
  deviceId: string | null;
  deviceName: string;
  bridgeWssUrl: string;
  threebotUrl: string;
  allowAllBots: boolean;
  enabledBots: string[];
  blockedBots: string[];
  blockedDomains: string[];
  sensitiveDomains: string[];
  savedGrants: SavedGrant[];
  hostPermissionMissing: boolean;
  theme: string;
  scopes: string[];
  welcomeFeatures: string[];
  threebotUrlChanged: boolean;
  threebotUrlSuggestion: string | null;
  dnrReady: boolean;
  locale: string;
  embedMode: "unknown" | "present" | "absent";
  setupComplete: boolean;
  threebotPaired: boolean;
  threebotDeviceId: string | null;
  threebotApproval: SwThreebotApproval | null;
  compatAllTabs: boolean;
  panelTabId: number | null;
  panelSurface: string | null;
  mcpSeenAt: Record<string, number>;
  wsState: string;
  wsError: string | null;
  tasks: SwTask[];
  attachedTabIds: number[];
  pendingConfirmations: PendingConfirmation[];
  recentEvents: Array<{ ts: string; kind: string; message: string }>;
}

export const INITIAL_STATE: SwState = {
  paired: false,
  deviceId: null,
  deviceName: "Threebot Browser",
  bridgeWssUrl: "ws://127.0.0.1:3791/ws",
  threebotUrl: "http://127.0.0.1:3780/",
  allowAllBots: true,
  enabledBots: [],
  blockedBots: [],
  blockedDomains: [],
  sensitiveDomains: [],
  savedGrants: [],
  hostPermissionMissing: false,
  theme: "auto",
  scopes: [],
  welcomeFeatures: [],
  threebotUrlChanged: false,
  threebotUrlSuggestion: null,
  dnrReady: false,
  locale: "auto",
  embedMode: "unknown",
  setupComplete: false,
  threebotPaired: false,
  threebotDeviceId: null,
  threebotApproval: null,
  compatAllTabs: false,
  panelTabId: null,
  panelSurface: null,
  mcpSeenAt: {},
  wsState: "idle_disconnected",
  wsError: null,
  tasks: [],
  attachedTabIds: [],
  pendingConfirmations: [],
  recentEvents: [],
};

export class SwClient {
  private port: chrome.runtime.Port | null = null;
  private stateHandlers = new Set<(state: SwState) => void>();
  readonly available: boolean;

  constructor() {
    this.available = typeof chrome !== "undefined" && Boolean(chrome.runtime?.connect);
  }

  connect(): void {
    if (!this.available || this.port) return;
    const port = chrome.runtime.connect({ name: "panel" });
    this.port = port;
    port.onMessage.addListener((msg: any) => {
      if (msg?.type === "state" && msg.state) {
        for (const h of this.stateHandlers) h(msg.state as SwState);
      }
    });
    port.onDisconnect.addListener(() => {
      if (this.port === port) this.port = null;
    });
  }

  onState(handler: (state: SwState) => void): () => void {
    this.stateHandlers.add(handler);
    return () => { this.stateHandlers.delete(handler); };
  }

  async request<T = any>(message: Record<string, unknown>): Promise<T> {
    if (!this.available) throw new Error("Sin APIs de extensión en este contexto.");
    return chrome.runtime.sendMessage(message) as Promise<T>;
  }

  disconnect(): void {
    this.port?.disconnect();
    this.port = null;
  }
}
