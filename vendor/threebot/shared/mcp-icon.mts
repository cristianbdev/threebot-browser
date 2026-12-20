// An MCP server's icon as T3 Code sends it (`icon` on `mcpGateway.servers`, `mcpGateway.serverIcons`): a small
// image as a data URL, the one the server advertises or its site's favicon, so no client loads an arbitrary host.
// Shared by the gateway, which drops anything else before it reaches the browser, and the web app, which checks
// again before it sets an <img> src.

/** T3 caps an icon at 24 KiB, about 33 KB as base64. Twice that leaves room for an advertised one. */
export const MCP_ICON_MAX_LENGTH = 64 * 1024;

// Raster and SVG images only. An SVG in an <img> runs no script and loads nothing. Base64 as T3 encodes
// it, or percent-encoded text as a server may advertise it: no spaces, quotes or angle brackets either way.
const MCP_ICON = /^data:image\/(?:png|jpeg|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon|svg\+xml)(?:;[a-z0-9-]+=[a-z0-9._-]+)*(?:;base64,[a-z0-9+/]+={0,2}|,[a-z0-9\-._~!$&()*+,;=:@/?%]+)$/i;

/** The icon when it is an image data URL a page may show; undefined for anything else (an address, `javascript:`, HTML). */
export function safeMcpIcon(value: unknown): string | undefined {
  return typeof value === "string" && value.length <= MCP_ICON_MAX_LENGTH && MCP_ICON.test(value) ? value : undefined;
}
