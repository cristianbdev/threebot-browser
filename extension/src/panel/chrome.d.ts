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
    const lastError: { message?: string } | undefined;
  }
}
