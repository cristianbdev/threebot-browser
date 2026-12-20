function normalizePath(path: string): string[] | null {
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") { if (!parts.length) return null; parts.pop(); }
    else parts.push(part);
  }
  return parts;
}

/** Filesystem paths from RPC are already decoded; percent signs are literal filename characters. */
export function workspaceFilePath(path: string): string | null {
  if (path.startsWith("/") || /^[a-z][a-z\d+.-]*:/i.test(path) || /[\\\x00-\x1f\x7f]/.test(path)) return null;
  const parts = normalizePath(path);
  return parts?.length ? parts.join("/") : null;
}

/** Resolve local references without ever treating an HTTP URL as a workspace file. */
export function workspaceLinkPath(href: string, workspaceRoot: string, fromPath?: string): string | null {
  if (!workspaceRoot.startsWith("/") || workspaceRoot === "/" || /[\\\x00-\x1f\x7f]/.test(href)) return null;
  let source = href;
  if (/^file:/i.test(source)) {
    try {
      const url = new URL(source);
      if (url.hostname || url.search) return null;
      source = url.pathname;
    } catch { return null; }
  } else if (/^[a-z][a-z\d+.-]*:/i.test(source) || source.startsWith("//")) return null;
  // Fragments identify content within the file, never a different resource.
  source = source.split("#", 1)[0];
  if (!source || source.includes("?")) return null;
  try { source = decodeURIComponent(source); } catch { return null; }
  if (/[\\\x00-\x1f\x7f?#]/.test(source) || /%[\da-f]{2}/i.test(source)) return null;
  if (/^[a-z][a-z\d+.-]*:/i.test(source) || source.startsWith("//")) return null;
  const root = normalizePath(workspaceRoot);
  if (!root?.length) return null;
  let parts: string[] | null;
  if (source.startsWith("/")) {
    const absolute = normalizePath(source);
    if (!absolute || !root.every((part, index) => part === absolute[index])) return null;
    parts = absolute.slice(root.length);
  } else {
    // Plain prose, web routes and anchors are not implicit filesystem links.
    if (!source.startsWith("./") && !source.startsWith("../") && !source.startsWith("library/") && !/\.[a-z\d]{1,12}$/i.test(source)) return null;
    const directory = fromPath ? fromPath.split("/").slice(0, -1).join("/") : "";
    parts = normalizePath(`${source.startsWith("library/") ? "" : directory}/${source}`);
  }
  return parts?.length ? parts.join("/") : null;
}

/** Control characters (C0, DEL, C1), line separators and bidirectional overrides: never in a path we show or sign. */
const UNSAFE_PATH_CHARACTERS = /[\x00-\x1f\x7f-\x9f\u061c\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/;

/**
 * The host file a Markdown image names by absolute path: `/…`, `C:\…`, `C:/…` or a local `file:///…`
 * URL, as T3 Code draws it. Pictures only, and only for an image's `src`: never a link's `href`, so a
 * message can't turn a host path into something to click.
 *
 * Markdown percent-encodes what it can't put in a URL (a space, a backslash), so the path is decoded
 * once; a fragment is dropped. A query, a `file://` URL for another host, a `~` path, a control
 * character, a double encoding or a name that isn't a picture are refused. T3 checks the file again
 * before it signs a URL for it.
 */
export function localImagePath(src: string): string | null {
  if (typeof src !== "string" || UNSAFE_PATH_CHARACTERS.test(src)) return null;
  let source = src;
  if (/^file:/i.test(source)) {
    // `file:tmp/x.png` would parse as `/tmp/x.png`: a file URL must name its path from the root.
    if (!/^file:\//i.test(source)) return null;
    let url: URL;
    try { url = new URL(source); } catch { return null; }
    if (url.protocol !== "file:" || url.hostname || url.port || url.username || url.password || url.search) return null;
    source = url.pathname;
    // `file:///C:/x.png`: the drive follows the URL's leading slash.
    if (/^\/[a-z]:/i.test(source)) source = source.slice(1);
  } else {
    // Absolute as written: an encoded slash or drive (`%2Ftmp`, `C%3A`) is not a way in.
    if (!/^(\/|[a-z]:)/i.test(source)) return null;
    source = source.split("#", 1)[0];
    if (source.includes("?")) return null;
  }
  // Markdown leaves a `%` that isn't an escape (`50%off.png`) as written: only whole escapes decode.
  source = source.replace(/(?:%[\da-f]{2})+/gi, (run) => { try { return decodeURIComponent(run); } catch { return run; } });
  if (UNSAFE_PATH_CHARACTERS.test(source) || /[?#]/.test(source) || /%[\da-f]{2}/i.test(source)) return null;
  let path: string | null = null;
  const drive = /^([a-z]):[\\/]/i.exec(source);
  if (drive) {
    // Windows: either separator. A colon past the drive names an alternate data stream, not a file.
    const rest = source.slice(3);
    if (rest.includes(":") || /^[\\/]/.test(rest)) return null;
    const parts = normalizePath(rest.replaceAll("\\", "/"));
    path = parts?.length ? `${drive[1].toUpperCase()}:\\${parts.join("\\")}` : null;
  } else if (source.startsWith("/") && !source.startsWith("//") && !source.includes("\\")) {
    const parts = normalizePath(source);
    path = parts?.length ? `/${parts.join("/")}` : null;
  }
  return path && workspaceFileKind(path) === "image" ? path : null;
}

/**
 * Whether react-markdown's `urlTransform` should keep `url` as written: only an image's `src` naming a
 * host picture. `key` and `tagName` are the attribute and element react-markdown passes in.
 */
export function keepsLocalImageSrc(url: string, key: string, tagName: string | undefined): boolean {
  return key === "src" && tagName === "img" && localImagePath(url) !== null;
}

export function workspaceFileKind(path: string): "image" | "video" | "audio" | "html" | "pdf" | "sheet" | "doc" | "text" | "file" {
  if (/\.(png|jpe?g|gif|webp|svg|avif|bmp|ico|heic|tiff?)$/i.test(path)) return "image";
  if (/\.(mp4|webm|mov|m4v|ogv)$/i.test(path)) return "video";
  if (/\.(mp3|wav|ogg|oga|m4a|aac|flac|opus)$/i.test(path)) return "audio";
  if (/\.html?$/i.test(path)) return "html";
  if (/\.pdf$/i.test(path)) return "pdf";
  if (/\.xlsx$/i.test(path)) return "sheet";
  if (/\.docx$/i.test(path)) return "doc";
  if (/\.(md|txt|csv|json|ya?ml|xml|log|[cm]?[jt]sx?|css|sh|py|sql)$/i.test(path) || /(^|\/)(README|LICENSE)$/i.test(path)) return "text";
  return "file";
}

export type WorkspaceResource = { _tag: "workspace-file"; threadId: string; path: string };
/** A picture on the host outside the workspace, by absolute path (see `localImagePath`). */
export type MediaFileResource = { _tag: "media-file"; threadId: string; path: string };
export type LibraryResource = WorkspaceResource | MediaFileResource | { _tag: "attachment"; attachmentId: string; disposition?: "inline" | "attachment" };
