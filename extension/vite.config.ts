import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const here = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      // Vendored files live outside extension/, so pin framework deps explicitly.
      react: path.resolve(here, "node_modules/react"),
      "react-dom": path.resolve(here, "node_modules/react-dom"),
      "@threebot/lib": path.resolve(here, "../vendor/threebot/web/src/lib"),
      "@threebot/i18n": path.resolve(here, "../vendor/threebot/shared/i18n"),
      "@threebot/styles": path.resolve(here, "../vendor/threebot/web/src/styles"),
      "@threebot/web": path.resolve(here, "../vendor/threebot/web/src"),
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: false,
    target: "es2022",
    chunkSizeWarningLimit: 600,
  },
});
