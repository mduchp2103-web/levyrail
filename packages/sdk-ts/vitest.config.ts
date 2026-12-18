import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // As every other package: the generated-types test runs openapi-typescript on the whole
    // openapi.json, which takes over 5 s on a loaded CI runner.
    testTimeout: 30_000,
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      exclude: ["src/generated/**"],
      thresholds: { statements: 95, branches: 90, functions: 95, lines: 95 },
    },
  },
});
