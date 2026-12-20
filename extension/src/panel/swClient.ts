// Panel <-> service-worker client. State arrives over the runtime port; one-shot
// questions use runtime.sendMessage; chat relay rides the same port (chat.req/res/frame).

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
  titleHint?: string;
}

export interface SwState {
  paired: boolean;
  deviceId: string | null;
  deviceName: string;
  bridgeWssUrl: string;
  threebotUrl: string;
  enabledBots: string[];
  blockedDomains: string[];
  sensitiveDomains: string[];
  theme: string;
  scopes: string[];
  wsState: string;
  wsError: string | null;
  tasks: SwTask[];
  attachedTabIds: number[];
  pendingConfirmations: Array<{ id: string; botSlug: string; actionLabel: string; host: string; expiresAt: number }>;
  recentEvents: Array<{ ts: string; kind: string; message: string }>;
}

export const INITIAL_STATE: SwState = {
  paired: false,
  deviceId: null,
  deviceName: "Brave-Lenovo",
  bridgeWssUrl: "wss://cristianbdev-hp.tail3c914c.ts.net:10007/ws",
  threebotUrl: "https://cristianbdev-hp.tail3c914c.ts.net:10005/",
  enabledBots: [],
  blockedDomains: [],
  sensitiveDomains: [],
  theme: "auto",
  scopes: [],
  wsState: "idle_disconnected",
  wsError: null,
  tasks: [],
  attachedTabIds: [],
  pendingConfirmations: [],
  recentEvents: [],
};

export interface ChatResponse {
  ok: boolean;
  data?: any;
  error?: { code: string; message: string; retryable?: boolean; currentOrigin?: string };
}

export type ChatFrameHandler = (msg: { type: string; subId?: string; frame?: unknown; reason?: string }) => void;

export class SwClient {
  private port: chrome.runtime.Port | null = null;
  private stateHandlers = new Set<(state: SwState) => void>();
  private confirmHandlers = new Set<(confirmation: SwState["pendingConfirmations"][number]) => void>();
  private frameHandlers = new Set<ChatFrameHandler>();
  private pendingChat = new Map<number, { resolve: (r: ChatResponse) => void; op: string; subId?: string }>();
  private chatCounter = 0;
  private subs = new Map<string, number>(); // subId -> chat request counter (for cleanup symmetry)
  readonly available: boolean;

  constructor() {
    this.available = typeof chrome !== "undefined" && Boolean(chrome.runtime?.connect);
  }

  connect(): void {
    if (!this.available || this.port) return;
    const port = chrome.runtime.connect({ name: "panel" });
    this.port = port;
    port.onMessage.addListener((msg: any) => this.onPortMessage(msg));
    port.onDisconnect.addListener(() => {
      if (this.port === port) this.port = null;
      for (const pending of this.pendingChat.values()) {
        pending.resolve({ ok: false, error: { code: "device_offline", message: "Panel desconectado del service worker.", retryable: true } });
      }
      this.pendingChat.clear();
    });
  }

  onState(handler: (state: SwState) => void): () => void {
    this.stateHandlers.add(handler);
    return () => { this.stateHandlers.delete(handler); };
  }

  onFrame(handler: ChatFrameHandler): () => void {
    this.frameHandlers.add(handler);
    return () => { this.frameHandlers.delete(handler); };
  }

  private onPortMessage(msg: any): void {
    if (msg?.type === "state" && msg.state) {
      for (const h of this.stateHandlers) h(msg.state as SwState);
      return;
    }
    if (msg?.type === "confirm.request" && msg.confirmation) {
      for (const h of this.confirmHandlers) h(msg.confirmation);
      return;
    }
    if (msg?.type === "chat.res") {
      const pending = this.pendingChat.get(Number(msg.id));
      if (pending) {
        this.pendingChat.delete(Number(msg.id));
        if (pending.op === "subscribe" && msg.ok && typeof msg.data?.subId === "string") {
          this.subs.set(msg.data.subId, Number(msg.id));
        }
        pending.resolve({ ok: msg.ok === true, data: msg.data, error: msg.error });
      }
      return;
    }
    if (msg?.type === "chat.frame" || msg?.type === "chat.resync" || msg?.type === "chat.end") {
      for (const h of this.frameHandlers) h(msg);
      if (msg.type === "chat.end" && typeof msg.subId === "string") this.subs.delete(msg.subId);
    }
  }

  async request<T = any>(message: Record<string, unknown>): Promise<T> {
    if (!this.available) throw new Error("Sin APIs de extensión en este contexto.");
    return chrome.runtime.sendMessage(message) as Promise<T>;
  }

  chatRequest(op: string, args: Record<string, unknown>, timeoutMs = 30_000): Promise<ChatResponse> {
    if (!this.port) {
      return Promise.resolve({ ok: false, error: { code: "device_offline", message: "Sin conexión con el service worker.", retryable: true } });
    }
    this.chatCounter += 1;
    const id = this.chatCounter;
    return new Promise<ChatResponse>((resolve) => {
      const timer = setTimeout(() => {
        if (this.pendingChat.delete(id)) {
          resolve({ ok: false, error: { code: "timeout", message: "El chat no respondió a tiempo.", retryable: true } });
        }
      }, timeoutMs);
      if (typeof timer === "object" && timer !== null && "unref" in timer) {
        (timer as { unref: () => void }).unref();
      }
      this.pendingChat.set(id, {
        op,
        resolve: (r) => { clearTimeout(timer); resolve(r); },
      });
      this.port!.postMessage({ type: "chat.req", id, op, args });
    });
  }

  disconnect(): void {
    this.port?.disconnect();
    this.port = null;
  }
}
