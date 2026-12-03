import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./tests",
  use: {
    baseURL: "http://127.0.0.1:1421",
    channel: process.env.PLAYWRIGHT_CHANNEL,
  },
  webServer: {
    command: "npm exec vite -- --host 127.0.0.1 --port 1421 --strictPort",
    url: "http://127.0.0.1:1421",
  },
});
