import { defineConfig } from "vite";

export default defineConfig({
  optimizeDeps: {
    // Scan the worker before the first format request so Vite can serve all parsers immediately.
    entries: ["index.html", "src/format-worker.ts"],
  },
});
