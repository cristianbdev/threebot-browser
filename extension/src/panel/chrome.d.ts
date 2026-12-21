// Minimal chrome.* surface used by the panel (avoids a @types/chrome dependency).
declare namespace chrome {
  namespace runtime {
    interface Port {
      name: string;
      postMessage(message: unknown): void;
      onMessage: { addListener(callback: (message: any, port: Port) => void): void };
      onDisconnect: { addListener(callback: (port: Port) => void): void };
      disconnect(): void;
    }
    function connect(info?: { name?: string }): Port;
    function sendMessage(message: unknown): Promise<any>;
    function getManifest(): { version?: string };
    const id: string;
    const lastError: { message?: string } | undefined;
  }
  namespace tabs {
    interface Tab {
      id?: number;
      url?: string;
    }
    function getCurrent(): Promise<Tab | undefined>;
    function create(createProperties: { url?: string }): Promise<Tab>;
  }
  namespace windows {
    interface Window {
      id?: number;
    }
    function getCurrent(): Promise<Window | undefined>;
  }
  namespace storage {
    const local: {
      get(key: string): Promise<Record<string, unknown>>;
      set(items: Record<string, unknown>): Promise<void>;
    };
  }
  namespace permissions {
    function request(permissions: { origins?: string[] }): Promise<boolean>;
    function contains(permissions: { origins?: string[] }): Promise<boolean>;
  }
}
