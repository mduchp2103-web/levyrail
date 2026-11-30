import { defineConfig } from "vitest/config";

// One journey against a running stack: steps run in order inside one file.
export default defineConfig({
  test: { testTimeout: 30_000, hookTimeout: 60_000, fileParallelism: false },
});
