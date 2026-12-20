// Strict CDP relay policy for Option B1 (playwright-core over a task-scoped CDP relay
// hosted by the extension's service worker).
//
// Invariants:
//  - Root (no sessionId) commands NEVER reach chrome.debugger directly. Only an explicit
//    synthetic allowlist is answered locally (and Target.setAutoAttach attaches only the
//    tabs owned by that task). Anything else at root is denied, which closes the
//    Playwright Extension v0.4.0 / BrowserMCP hole that forwarded root Storage.* /
//    Network.getAllCookies commands to an arbitrary attached tab.
//  - Browser-level reads/mutations (cookies, storage, permissions, browser contexts,
//    target discovery, Fetch interception, Browser.close/crash) are denied always, with
//    or without a sessionId, both here and in the bridge mirror validation.
//  - Session commands must belong to a tab of that task (`tb-tab-<tabId>`) or to a child
//    session (OOPIF) tracked for that tab.
//  - Page.navigate and Target.createTarget validate http(s) scheme, the user's
//    blockedDomains and (for shared tasks) the locked origin.
//  - Page.bringToFront / Target.activateTarget are no-ops so automation never steals the
//    user's focus.
//
// Dependency-free (imports only policy.js) so Node tests can import it directly.

import { checkUrl, originOf } from "./policy.js";

export const VIRTUAL_TAB_SESSION_PREFIX = "tb-tab-";
export const VIRTUAL_BROWSER_CONTEXT_ID = "tb-default";

/**
 * Chrome debugger reasons for which we must never re-attach automatically.
 * `canceled_by_user` is the standard Chrome DetachReason; extra defensive values are kept
 * harmlessly in case a Chromium fork emits them.
 */
export const NO_REATTACH_REASONS = Object.freeze(new Set([
  "canceled_by_user",
  "paused",
  "not_allowed",
]));

/** Synthetic browser-level identity (never a real browser target). */
export const SYNTHETIC_BROWSER_VERSION = Object.freeze({
  protocolVersion: "1.3",
  product: "Chrome/Threebot-Browser",
  userAgent: "Threebot-Browser-Relay/1.0",
});

/** Root (no sessionId) commands answered synthetically by the extension. */
export const ROOT_SYNTHETIC_METHODS = Object.freeze(new Set([
  "Browser.getVersion",
  "Browser.setDownloadBehavior",
  "Target.getTargetInfo",
  "Target.setAutoAttach",
  "Target.createTarget",
  "Target.closeTarget",
]));

/** Commands that are answered {} without touching debugger or page focus. */
export const NOOP_CDP_METHODS = Object.freeze(new Set([
  "Page.bringToFront",
  "Target.activateTarget",
]));

/** Always denied, regardless of sessionId. */
export const DENIED_CDP_METHODS = Object.freeze(new Set([
  // Network cookie/browser-cache methods (reads included: per-profile cookies are out of scope).
  "Network.getAllCookies",
  "Network.getCookies",
  "Network.setCookie",
  "Network.setCookies",
  "Network.deleteCookies",
  "Network.clearBrowserCookies",
  "Network.clearBrowserCache",
  // Browser-level permissions / lifecycle.
  "Browser.grantPermissions",
  "Browser.resetPermissions",
  "Browser.setPermission",
  "Browser.close",
  "Browser.crash",
  // Browser context / target discovery and cross-target attachment.
  "Target.createBrowserContext",
  "Target.disposeBrowserContext",
  "Target.getBrowserContexts",
  "Target.attachToTarget",
  "Target.attachToBrowserTarget",
  "Target.getTargets",
  "Target.setDiscoverTargets",
  // MHTML / cross-origin resource dumps not needed by playwright-core (ARGUS-15).
  "Page.captureSnapshot",
  "Page.getResourceContent",
  "Page.searchInResource",
]));

export const DENIED_CDP_PREFIXES = Object.freeze(["Storage.", "Fetch."]);

/**
 * Explicit session-level allowlist (ARGUS-07): only the CDP domains and narrow Network/Target
 * methods that playwright-core actually uses on an attached page/OOPIF session.
 * Everything else (e.g. Network.setExtraHTTPHeaders, Network.getResponseBody, Debugger.*,
 * Profiler.*, SystemInfo.*) is denied by default.
 */
export const ALLOWED_SESSION_CDP_PREFIXES = Object.freeze([
  "Page.",
  "Runtime.",
  "DOM.",
  "Input.",
  "Accessibility.",
  "Emulation.",
  "Log.",
  "Inspector.",
  "CSS.",
  "Overlay.",
  "Security.",
  "DOMSnapshot.",
  "Audits.",
]);

export const ALLOWED_SESSION_CDP_METHODS = Object.freeze(new Set([
  "Network.enable",
  "Network.disable",
  "Network.setCacheDisabled",
  "Network.emulateNetworkConditions",
  "Network.setUserAgentOverride",
  "Target.setAutoAttach",
  "Target.getTargetInfo",
  "Target.detachFromTarget",
]));

export function isAllowedSessionCdpMethod(method) {
  if (typeof method !== "string" || !method) return false;
  if (isDeniedCdpMethod(method)) return false;
  if (ALLOWED_SESSION_CDP_METHODS.has(method)) return true;
  return ALLOWED_SESSION_CDP_PREFIXES.some((prefix) => method.startsWith(prefix));
}

export function isDeniedCdpMethod(method) {
  if (typeof method !== "string" || !method) return false;
  if (DENIED_CDP_METHODS.has(method)) return true;
  return DENIED_CDP_PREFIXES.some((prefix) => method.startsWith(prefix));
}

export function virtualSessionForTab(tabId) {
  return `${VIRTUAL_TAB_SESSION_PREFIX}${tabId}`;
}

export function tabIdFromVirtualSession(sessionId) {
  if (typeof sessionId !== "string" || !sessionId.startsWith(VIRTUAL_TAB_SESSION_PREFIX)) return null;
  const rest = sessionId.slice(VIRTUAL_TAB_SESSION_PREFIX.length);
  if (!/^\d+$/.test(rest)) return null;
  const n = Number(rest);
  return Number.isSafeInteger(n) ? n : null;
}

export function isOwnedSession(sessionId, { tabIds = [], childSessionIds = [] } = {}) {
  if (typeof sessionId !== "string" || !sessionId) return false;
  const tabId = tabIdFromVirtualSession(sessionId);
  if (tabId !== null) return tabIds.includes(tabId);
  return childSessionIds.includes(sessionId);
}

function deny(code, message) {
  return { action: "deny", code, message };
}

function validateNavigationUrl(url, { taskKind, lockedOrigin, blockedDomains }) {
  if (typeof url !== "string" || !url) {
    return deny("url_blocked", "Navigation URL is required and must be http(s).");
  }
  const check = checkUrl(url, blockedDomains);
  if (check.blocked) {
    return deny("url_blocked", `Navigation URL blocked (${check.reason}).`);
  }
  if (taskKind === "shared") {
    if (!lockedOrigin) return deny("origin_locked", "Shared tab has no locked origin; navigation denied.");
    if (check.origin !== lockedOrigin) {
      return deny("origin_locked", `Shared tab is locked to ${lockedOrigin}; navigation to ${check.origin} denied.`);
    }
  }
  return null;
}

/**
 * Pure classification of a single CDP command received on a task-scoped relay.
 *
 * @param {object} input
 * @param {string} input.method
 * @param {object} [input.params]
 * @param {string} [input.sessionId]
 * @param {"own"|"shared"|"group"|string} [input.taskKind]
 * @param {string|null} [input.lockedOrigin]
 * @param {string[]} [input.blockedDomains]
 * @param {number[]} [input.tabIds] tabs owned by the task
 * @param {string[]} [input.childSessionIds] OOPIF/child sessions tracked for the task's tabs
 * @returns {{action:"deny",code:string,message:string}
 *          |{action:"noop",result:object}
 *          |{action:"synthetic",kind:string,result?:object,params?:object}
 *          |{action:"allow"}}
 */
export function classifyCdpCommand(input = {}) {
  const {
    method,
    params = {},
    sessionId,
    taskKind = null,
    lockedOrigin = null,
    blockedDomains = [],
    tabIds = [],
    childSessionIds = [],
  } = input;

  if (typeof method !== "string" || !method) {
    return deny("invalid_arguments", "CDP method is required.");
  }
  if (isDeniedCdpMethod(method)) {
    return deny("operation_not_allowed", `CDP method denied: ${method}`);
  }
  if (NOOP_CDP_METHODS.has(method)) {
    return { action: "noop", result: {} };
  }

  // ---------------------------------------------------------------- root commands
  if (!sessionId) {
    switch (method) {
      case "Browser.getVersion":
        return { action: "synthetic", kind: "getVersion", result: { ...SYNTHETIC_BROWSER_VERSION } };
      case "Browser.setDownloadBehavior":
        return { action: "synthetic", kind: "setDownloadBehavior", result: {} };
      case "Target.getTargetInfo":
        return { action: "synthetic", kind: "getTargetInfo", result: {} };
      case "Target.setAutoAttach":
        if (params?.flatten !== true) {
          return deny("operation_not_allowed", "Root Target.setAutoAttach requires flatten: true.");
        }
        return { action: "synthetic", kind: "setAutoAttach" };
      case "Target.createTarget": {
        if (taskKind !== "own" && taskKind !== "group") {
          return deny("origin_locked", "Target.createTarget is not allowed in a shared task; use the bot's own tab group.");
        }
        const url = typeof params?.url === "string" ? params.url : "";
        const blocked = validateNavigationUrl(url, { taskKind: "own", lockedOrigin: null, blockedDomains });
        if (blocked) return blocked;
        return { action: "synthetic", kind: "createTarget", params: { url } };
      }
      case "Target.closeTarget": {
        if (taskKind !== "own" && taskKind !== "group") {
          return deny("origin_locked", "Target.closeTarget is not allowed in a shared task.");
        }
        const targetId = params?.targetId;
        const owned = typeof targetId === "string" && tabIds.map(String).includes(targetId);
        if (!owned) {
          return deny("tab_not_in_task", "Target.closeTarget target does not belong to this task.");
        }
        return { action: "synthetic", kind: "closeTarget", params: { tabId: Number(targetId) } };
      }
      default:
        return deny("operation_not_allowed", `Root CDP command not allowed: ${method}`);
    }
  }

  // ---------------------------------------------------------------- session commands
  if (!isOwnedSession(sessionId, { tabIds, childSessionIds })) {
    return deny("operation_not_allowed", `CDP session is not owned by this task: ${sessionId}`);
  }
  if (method === "Target.createTarget" || method === "Target.closeTarget") {
    return deny("operation_not_allowed", `${method} must be sent at the root of the task relay.`);
  }
  // OOPIF auto-attach is enabled by the extension itself (waitForDebuggerOnStart:false)
  // and tabs are never paused, so Playwright's per-session auto-attach / runIfWaiting
  // calls are acknowledged synthetically instead of forwarded to chrome.debugger.
  if (method === "Target.setAutoAttach") {
    if (params?.flatten !== true) {
      return deny("operation_not_allowed", "Target.setAutoAttach requires flatten: true.");
    }
    return { action: "synthetic", kind: "sessionAutoAttach", result: {} };
  }
  if (method === "Target.getTargetInfo") {
    const ownedTabId = tabIdFromVirtualSession(sessionId);
    if (ownedTabId !== null && (!params?.targetId || String(params.targetId) === String(ownedTabId))) {
      return { action: "synthetic", kind: "sessionTargetInfo", params: { tabId: ownedTabId } };
    }
    return deny("operation_not_allowed", "Target.getTargetInfo is only allowed for the owned tab session.");
  }
  if (method === "Runtime.runIfWaitingForDebugger") {
    return { action: "synthetic", kind: "runIfWaitingForDebugger", result: {} };
  }
  if (!isAllowedSessionCdpMethod(method)) {
    return deny("operation_not_allowed", `CDP session method not in allowlist: ${method}`);
  }
  if (method === "Page.navigate") {
    const blocked = validateNavigationUrl(params?.url, { taskKind, lockedOrigin, blockedDomains });
    if (blocked) return blocked;
  }
  return { action: "allow" };
}

/**
 * Chrome wraps a rejected chrome.debugger.sendCommand error as `Error: {"code":-32000,"message":"..."}`.
 * Parse the embedded CDP error so protocol failures stay honest instead of becoming
 * generic invalid_arguments errors.
 */
export function parseDebuggerError(err) {
  const raw = typeof err === "string" ? err : String(err?.message || err || "Unknown debugger error");
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start !== -1 && end > start) {
    try {
      const parsed = JSON.parse(raw.slice(start, end + 1));
      if (parsed && typeof parsed === "object" && typeof parsed.message === "string") {
        return {
          code: typeof parsed.code === "number" ? parsed.code : undefined,
          message: parsed.message,
          ...(parsed.data !== undefined ? { data: parsed.data } : {}),
        };
      }
    } catch {
      // Not JSON: fall through to the raw message.
    }
  }
  return { code: undefined, message: raw.replace(/^Error:\s*/i, "") };
}

export function isNoReattachReason(reason) {
  return typeof reason === "string" && NO_REATTACH_REASONS.has(reason);
}
