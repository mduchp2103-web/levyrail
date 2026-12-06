import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      // the entries run in their own process (test/stdio.test.ts, test/http-process.test.ts), out of reach of the coverage
      exclude: ["src/main.ts", "src/http-main.ts"],
      thresholds: { statements: 95, branches: 90, functions: 95, lines: 95 },
    },
  },
});
