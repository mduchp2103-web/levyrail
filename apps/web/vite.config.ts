import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

// ADR-002: web and API share one origin. In development Vite forwards the API paths to the local
// API (LEVYRAIL_API_DEV_URL); in staging and production the static site rewrites them (render.yaml).
const api = process.env.LEVYRAIL_API_DEV_URL ?? "http://127.0.0.1:8787";

export default defineConfig({
  plugins: [react()],
  // Only VITE_* variables reach the bundle, and only public values may be VITE_* (ADR-002).
  envPrefix: "VITE_",
  server: { proxy: { "/v1": api, "/public": api, "/health": api } },
  build: {
    sourcemap: false,
    // Two entries: the dashboard, and the owner's page of totals (ops #5 8137919352), which nothing
    // in the dashboard imports, so the bundle every customer loads never names it.
    rolldownOptions: {
      input: {
        main: fileURLToPath(new URL("index.html", import.meta.url)),
        owner: fileURLToPath(new URL("owner.html", import.meta.url)),
      },
    },
  },
  test: {
    environment: "jsdom",
    include: ["test/**/*.test.{ts,tsx}"],
    // One async wait for the whole suite (findBy*/waitFor up to 5 s): see test/setup-async.ts.
    setupFiles: ["test/setup-async.ts"],
    // CI under coverage ran two tests past the 5000 ms default (keyboard-moved-on on #1070,
    // policy-preview "whole app over the fake" on #1174). A hung test still goes red; a flake at
    // 15 s is a slowness to find, not a reason to raise this again (C4, #278 7574651770).
    testTimeout: 15000,
    coverage: { provider: "v8", include: ["src/**/*.{ts,tsx}"] },
  },
});
