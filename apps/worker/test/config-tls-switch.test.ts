// Issue #307, ADR-001c §4.2: the worker entry point refuses to start when
// `NODE_TLS_REJECT_UNAUTHORIZED` is present, in every environment and whatever its value.
import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../src/config.js";

describe("worker loadConfig and NODE_TLS_REJECT_UNAUTHORIZED", () => {
  it("{0, 1, empty} × {development, staging, production, unset} refuses and names the variable", () => {
    for (const env of [undefined, "development", "staging", "production"])
      for (const value of ["0", "1", ""]) {
        const vars = {
          ...(env === undefined ? {} : { LEVYRAIL_ENV: env }),
          NODE_TLS_REJECT_UNAUTHORIZED: value,
        };
        expect(() => loadConfig(vars), `${String(env)} ${JSON.stringify(value)}`).toThrow(
          ConfigError,
        );
        expect(() => loadConfig(vars)).toThrow("NODE_TLS_REJECT_UNAUTHORIZED");
      }
  });

  it("without the variable the same environments load", () => {
    for (const env of ["development", "staging", "production"])
      expect(loadConfig({ LEVYRAIL_ENV: env }).env).toBe(env);
  });
});
