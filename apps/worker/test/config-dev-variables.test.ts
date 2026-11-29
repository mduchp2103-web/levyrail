// Issue #192 §2: the worker entry point refuses a development-only variable outside development,
// with a value or empty (the API uses the same check).
import { DEV_ONLY_VARIABLES } from "@levyrail/contracts";
import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../src/config.js";

describe("worker loadConfig and development-only variables", () => {
  it("each variable × {value, empty} × {production, staging, unset} refuses", () => {
    for (const env of [undefined, "staging", "production"])
      for (const name of DEV_ONLY_VARIABLES)
        for (const value of ["x", ""]) {
          const vars = { ...(env === undefined ? {} : { LEVYRAIL_ENV: env }), [name]: value };
          expect(() => loadConfig(vars), `${String(env)} ${name}=${JSON.stringify(value)}`).toThrow(
            ConfigError,
          );
          expect(() => loadConfig(vars)).toThrow(name);
        }
  });

  it("development accepts them", () => {
    for (const name of DEV_ONLY_VARIABLES)
      expect(loadConfig({ LEVYRAIL_ENV: "development", [name]: "" }).env).toBe("development");
  });
});
