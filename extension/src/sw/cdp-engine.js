// Thin chrome.debugger wrapper. CDP authorization lives in cdp-policy.js (B1): this
// engine only attaches/detaches and sends already-authorized commands.
// Raw chrome.debugger.sendCommand target shape: { tabId } for a task tab session, or
// { tabId, sessionId } for a tracked OOPIF child session.

import { isDeniedCdpMethod } from "./cdp-policy.js";

export class CdpDeniedError extends Error {
  constructor(method, message = `CDP method denied: ${method}`) {
    super(message);
    this.name = "CdpDeniedError";
    this.code = "operation_not_allowed";
    this.method = method;
  }
}

/**
 * @param chrome.debugger-shaped {attach, detach, sendCommand}
 */
export function createCdpEngine(debuggerApi) {
  return {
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
    /** Send a raw (policy-approved) command to the debuggee; defense-in-depth check on denied methods. */
    async send(target, method, params = {}) {
      if (isDeniedCdpMethod(method)) throw new CdpDeniedError(method);
      return debuggerApi.sendCommand(target, method, params);
    },
  };
}
