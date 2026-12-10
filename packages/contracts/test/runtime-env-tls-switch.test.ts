// Issue #307, ADR-001c §4.2: there is no switch for certificate verification. A present
// `NODE_TLS_REJECT_UNAUTHORIZED` refuses start-up in every environment, whatever its value.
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
const ENVS = [undefined, "development", "staging", "production"] as const;
const base = (v: string | undefined) => (v === undefined ? {} : { LEVYRAIL_ENV: v });

describe("NODE_TLS_REJECT_UNAUTHORIZED", () => {
  it("present with any value refuses in every environment, development included", () => {
    for (const env of ENVS)
      for (const value of ["0", "1", "", " ", "false"])
        expect(
          code({ ...base(env), NODE_TLS_REJECT_UNAUTHORIZED: value }),
          `${String(env)} ${JSON.stringify(value)}`,
        ).toBe("tls_verification_switch");
  });

  it("absent (undefined) is fine everywhere", () => {
    for (const env of ENVS)
      expect(code({ ...base(env), NODE_TLS_REJECT_UNAUTHORIZED: undefined })).toBe("ok");
  });

  it("it is not a development-only variable: development does not allow it either", () => {
    expect(DEV_ONLY_VARIABLES as readonly string[]).not.toContain("NODE_TLS_REJECT_UNAUTHORIZED");
    const allowedInDev = Object.fromEntries(DEV_ONLY_VARIABLES.map((n) => [n, ""]));
    expect(
      code({ LEVYRAIL_ENV: "development", ...allowedInDev, NODE_TLS_REJECT_UNAUTHORIZED: "0" }),
    ).toBe("tls_verification_switch");
  });

  it("an unknown LEVYRAIL_ENV keeps its own code; the message names the variable, never its value", () => {
    expect(code({ LEVYRAIL_ENV: "prod", NODE_TLS_REJECT_UNAUTHORIZED: "0" })).toBe(
      "unknown_levyrail_env",
    );
    let message = "";
    try {
      checkRuntimeEnv({ LEVYRAIL_ENV: "staging", NODE_TLS_REJECT_UNAUTHORIZED: "s3cr3t-value" });
    } catch (e) {
      message = String(e);
    }
    expect(message).toContain("NODE_TLS_REJECT_UNAUTHORIZED");
    expect(message).not.toContain("s3cr3t-value");
  });
});
