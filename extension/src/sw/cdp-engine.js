// Closed CDP engine (Ada §5.3): the extension is the only place that speaks CDP,
// and only through this frozen allowlist. The bridge never sends method names.
// Forbidden forever: Runtime.*, Network.*, Fetch.*, Storage.*, Emulation.*,
// cookie methods, Browser.*, Target.createTarget.

export const CDP_ALLOWLIST = Object.freeze(new Set([
  "Accessibility.getFullAXTree",
  "Accessibility.queryAXTree",
  "DOM.getDocument",
  "DOM.describeNode",
  "DOM.getBoxModel",
  "DOM.scrollIntoViewIfNeeded",
  "DOM.focus",
  "DOM.resolveNode",
  "Input.dispatchMouseEvent",
  "Input.dispatchKeyEvent",
  "Input.insertText",
  "Page.enable",
  "Page.navigate",
  "Page.getFrameTree",
  "Page.getLayoutMetrics",
  "Page.captureScreenshot",
  "Page.setLifecycleEventsEnabled",
  "Page.handleJavaScriptDialog",
  "Target.setAutoAttach",
]));

export function isAllowedCdpMethod(method) {
  return typeof method === "string" && CDP_ALLOWLIST.has(method);
}

export class CdpDeniedError extends Error {
  constructor(method) {
    super(`CDP method not allowed: ${method}`);
    this.name = "CdpDeniedError";
    this.code = "operation_not_allowed";
  }
}

/**
 * @param debuggerApi chrome.debugger-shaped {attach, detach, sendCommand}
 */
export function createCdpEngine(debuggerApi) {
  return {
    allowlist: CDP_ALLOWLIST,
    async attach(tabId) {
      return debuggerApi.attach({ tabId }, "1.3");
    },
    async detach(tabId) {
      try {
        await debuggerApi.detach({ tabId });
        return true;
      } catch {
        return false;
      }
    },
    async call(tabId, method, params = {}, sessionId = undefined) {
      if (!isAllowedCdpMethod(method)) throw new CdpDeniedError(method);
      const target = sessionId ? { tabId, sessionId } : { tabId };
      return debuggerApi.sendCommand(target, method, params);
    },
  };
}
