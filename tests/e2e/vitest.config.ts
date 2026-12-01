import { defineConfig } from "vitest/config";

// One journey against a running stack: steps run in order inside one file. `--expose-gc` lets
// client.test.ts run garbage collection while a body stalls (issue #354).
export default defineConfig({
  test: {
    testTimeout: 30_000,
    hookTimeout: 60_000,
    fileParallelism: false,
    execArgv: ["--expose-gc"],
  },
});
