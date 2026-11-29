// Issue #192 §2 (LEV-005 §1.4): a development-only variable that is PRESENT outside development
// refuses start-up, even when it is empty. One check for the API and the worker.
import { describe, expect, it } from "vitest";
import { DEV_ONLY_VARIABLES, RuntimeEnvError, checkRuntimeEnv } from "../src/index.js";

const code = (env: Record<string, string | undefined>) => {
  try {
    checkRuntimeEnv(env);
    return "ok";
  } catch (e) {
    return e instanceof RuntimeEnvError ? e.code : "other";
  }
};
const OUTSIDE = [undefined, "staging", "production"] as const;
const base = (v: string | undefined) => (v === undefined ? {} : { LEVYRAIL_ENV: v });

describe("development-only variables", () => {
  it("the list is the four variables of the spec", () => {
    expect([...DEV_ONLY_VARIABLES].sort()).toEqual([
      "ANTHROPIC_BASE_URL",
      "ANTHROPIC_CUSTOM_HEADERS",
      "LEVYRAIL_DEV_PRIVATE_HOSTS",
      "NODE_EXTRA_CA_CERTS",
    ]);
  });

  it("each variable, with a value or empty, refuses outside development", () => {
    for (const env of OUTSIDE)
      for (const name of DEV_ONLY_VARIABLES)
        for (const value of ["x", "", " "])
          expect(
            code({ ...base(env), [name]: value }),
            `${String(env)} ${name}=${JSON.stringify(value)}`,
          ).not.toBe("ok");
  });

  it("an empty value and the provider variables use the new code; the two older codes keep their cases", () => {
    for (const env of OUTSIDE) {
      for (const name of DEV_ONLY_VARIABLES)
        expect(code({ ...base(env), [name]: "" })).toBe("dev_variable_outside_development");
      for (const name of ["ANTHROPIC_BASE_URL", "ANTHROPIC_CUSTOM_HEADERS"])
        expect(code({ ...base(env), [name]: "https://proxy.example" })).toBe(
          "dev_variable_outside_development",
        );
      expect(code({ ...base(env), LEVYRAIL_DEV_PRIVATE_HOSTS: "wp-a.localhost" })).toBe(
        "dev_hosts_outside_development",
      );
      expect(code({ ...base(env), NODE_EXTRA_CA_CERTS: "/run/ca.crt" })).toBe(
        "dev_ca_outside_development",
      );
    }
  });

  it("a variable that is absent (undefined) is fine everywhere; all four are allowed in development", () => {
    for (const env of OUTSIDE)
      expect(
        code({ ...base(env), ANTHROPIC_BASE_URL: undefined, NODE_EXTRA_CA_CERTS: undefined }),
      ).toBe("ok");
    const all = Object.fromEntries(DEV_ONLY_VARIABLES.map((n) => [n, ""]));
    expect(code({ LEVYRAIL_ENV: "development", ...all })).toBe("ok");
    expect(
      code({
        LEVYRAIL_ENV: "development",
        ANTHROPIC_BASE_URL: "http://127.0.0.1:9",
        ANTHROPIC_CUSTOM_HEADERS: "x: y",
        NODE_EXTRA_CA_CERTS: "/run/ca.crt",
        LEVYRAIL_DEV_PRIVATE_HOSTS: "wp-a.localhost",
      }),
    ).toBe("ok");
  });

  it("the message names the variable and never its value", () => {
    for (const name of DEV_ONLY_VARIABLES) {
      let message = "";
      try {
        checkRuntimeEnv({ LEVYRAIL_ENV: "production", [name]: "s3cr3t-value" });
      } catch (e) {
        message = String(e);
      }
      expect(message).toContain(name);
      expect(message).not.toContain("s3cr3t-value");
    }
  });
});
