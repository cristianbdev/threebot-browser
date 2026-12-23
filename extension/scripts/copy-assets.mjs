// Copies the MV3 pieces Vite does not build (manifest, service worker, icons)
// into dist/ so the folder loads directly as an unpacked extension.
//
// Spike/test builds can point the manifest at a throwaway gateway with env vars:
//   TB_SPIKE_THREEBOT_ORIGIN=http://localhost:4310 TB_SPIKE_BRIDGE_WS_ORIGIN=ws://localhost:4391 \
//     npm --prefix extension run build
// which appends those origins to host_permissions and externally_connectable.matches.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { writeSwI18n } from "./generate-sw-i18n.mjs";

const extRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(extRoot, "dist");

// Regenerate extension/src/sw/i18n.js from shared/i18n/*.json (zero manual duplication)
// before Vite builds the panel and assets are copied into dist/.
writeSwI18n();

const manifest = JSON.parse(fs.readFileSync(path.join(extRoot, "manifest.json"), "utf8"));
const spikeThreebot = process.env.TB_SPIKE_THREEBOT_ORIGIN;
const spikeBridge = process.env.TB_SPIKE_BRIDGE_WS_ORIGIN;
if (spikeThreebot) {
  // http(s) match patterns do not cover ws(s): the DNR WebSocket injection needs the
  // ws twin of the Threebot origin as its own host permission (pre-spike P3).
  const clean = spikeThreebot.replace(/\/$/, "");
  const wsTwin = clean.replace(/^https:/, "wss:").replace(/^http:/, "ws:");
  manifest.host_permissions = [...new Set([...(manifest.host_permissions ?? []), `${clean}/*`, `${wsTwin}/*`])];
}
if (spikeBridge) manifest.host_permissions = [...new Set([...(manifest.host_permissions ?? []), `${spikeBridge.replace(/\/$/, "")}/*`])];
if (spikeThreebot) {
  manifest.externally_connectable = {
    matches: [...new Set([...(manifest.externally_connectable?.matches ?? []), `${spikeThreebot.replace(/\/$/, "")}/*`])],
  };
}
fs.writeFileSync(path.join(dist, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);

const swSrc = path.join(extRoot, "src", "sw");
const swDest = path.join(dist, "src", "sw");
fs.mkdirSync(swDest, { recursive: true });
for (const file of fs.readdirSync(swSrc)) {
  if (file.endsWith(".js")) fs.copyFileSync(path.join(swSrc, file), path.join(swDest, file));
}

const overlaySrc = path.join(extRoot, "src", "overlay");
if (fs.existsSync(overlaySrc)) {
  const overlayDest = path.join(dist, "src", "overlay");
  fs.mkdirSync(overlayDest, { recursive: true });
  for (const file of fs.readdirSync(overlaySrc)) {
    if (file.endsWith(".js")) fs.copyFileSync(path.join(overlaySrc, file), path.join(overlayDest, file));
  }
}

fs.cpSync(path.join(extRoot, "icons"), path.join(dist, "icons"), { recursive: true });
console.log("Copied manifest.json, src/sw/*.js (incl. generated i18n.js), src/overlay/*.js and icons/ into dist/");
