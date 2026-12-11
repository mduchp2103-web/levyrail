import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // The pg tests share one cluster, and the group role `levyrail_worker` is cluster-wide: one file
    // creates it (worker-role.pg.test.ts) and no other may run the job meanwhile (ADR-015).
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 60_000,
    coverage: { provider: "v8", include: ["src/**/*.ts"] },
  },
});
