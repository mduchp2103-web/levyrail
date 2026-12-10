// Issue #307, ADR-001c §4.2: the API refuses to start when `NODE_TLS_REJECT_UNAUTHORIZED` is
// present, in every environment and whatever its value, before any connection or port is opened.
import { RuntimeEnvError } from "@levyrail/contracts";
import { describe, expect, it } from "vitest";
import { listen } from "../src/server.js";
import { checkApiStartup } from "../src/startup.js";

const app = {
  fetch: () => {
    throw new Error("the app must not be reached");
  },
};

describe("API start-up refuses NODE_TLS_REJECT_UNAUTHORIZED", () => {
  for (const mode of ["development", "staging", "production", undefined])
    for (const value of ["0", "1", "", "canary-value"])
      it(`=${JSON.stringify(value)} with LEVYRAIL_ENV=${String(mode)} → refuse`, () => {
        const env: Record<string, string> = { NODE_TLS_REJECT_UNAUTHORIZED: value };
        if (mode !== undefined) env.LEVYRAIL_ENV = mode;
        let thrown: unknown;
        try {
          listen(app, 0, env);
        } catch (e) {
          thrown = e;
        }
        expect(thrown).toBeInstanceOf(RuntimeEnvError);
        expect((thrown as RuntimeEnvError).code).toBe("tls_verification_switch");
        expect((thrown as Error).message).toContain("NODE_TLS_REJECT_UNAUTHORIZED");
        expect((thrown as Error).message).not.toMatch(/canary/);
      });

  it("without the variable the same environments pass the check", () => {
    for (const mode of ["development", "staging", "production"])
      expect(checkApiStartup({ LEVYRAIL_ENV: mode }).env).toBe(mode);
  });
});
