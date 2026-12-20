// Copies the MV3 pieces Vite does not build (manifest, service worker, icons)
// into dist/ so the folder loads directly as an unpacked extension.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const extRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(extRoot, "dist");

fs.copyFileSync(path.join(extRoot, "manifest.json"), path.join(dist, "manifest.json"));

const swSrc = path.join(extRoot, "src", "sw");
const swDest = path.join(dist, "src", "sw");
fs.mkdirSync(swDest, { recursive: true });
for (const file of fs.readdirSync(swSrc)) {
  if (file.endsWith(".js")) fs.copyFileSync(path.join(swSrc, file), path.join(swDest, file));
}

fs.cpSync(path.join(extRoot, "icons"), path.join(dist, "icons"), { recursive: true });
console.log("Copied manifest.json, src/sw/*.js and icons/ into dist/");
