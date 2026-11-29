// Spec LEV-005 §1.4: outside development the API refuses to start when a development variable is
// set, even to an empty string, before any connection or port is opened.
import { RuntimeEnvError } from "@levyrail/contracts";
import { describe, expect, it } from "vitest";
import { listen } from "../src/server.js";
import { DEV_ONLY_VARIABLES, StartupError, checkApiStartup } from "../src/startup.js";

const app = {
  fetch: () => {
    throw new Error("the app must not be reached");
  },
};

describe("API start-up refuses development variables outside development", () => {
  for (const name of DEV_ONLY_VARIABLES)
    for (const mode of ["production", "staging", undefined])
      for (const value of ["x", ""])
        it(`${name}=${JSON.stringify(value)} with LEVYRAIL_ENV=${String(mode)} → refuse`, () => {
          const env: Record<string, string> = { [name]: value };
          if (mode !== undefined) env.LEVYRAIL_ENV = mode;
          let thrown: unknown;
          try {
            listen(app, 0, env);
          } catch (e) {
            thrown = e;
          }
          // The shared check may refuse first (dev hosts, dev CA with a value); either way the
          // process does not start, and the message never carries the value.
          expect(thrown instanceof StartupError || thrown instanceof RuntimeEnvError).toBe(true);
          expect((thrown as Error).message).toContain(name);
          if (value !== "") expect((thrown as Error).message).not.toContain(`=${value}`);
        });

  it("development accepts every development variable", () => {
    const env = Object.fromEntries(DEV_ONLY_VARIABLES.map((n) => [n, "x"]));
    expect(checkApiStartup({ ...env, LEVYRAIL_ENV: "development" }).env).toBe("development");
  });

  it("production without any development variable starts", () => {
    expect(checkApiStartup({ LEVYRAIL_ENV: "production", PORT: "8080" }).env).toBe("production");
  });

  it("an explicitly undefined entry is absent, not set", () => {
    expect(checkApiStartup({ LEVYRAIL_ENV: "production", ANTHROPIC_BASE_URL: undefined }).env).toBe(
      "production",
    );
  });
});
