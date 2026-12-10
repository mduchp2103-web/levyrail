// Issue #862: when the start-up fails on an error that `startupDiagnostic` withholds, a second
// fixed line names the step that failed and the error's class and code, never the message or a URL.
import net from "node:net";
import { describe, expect, it } from "vitest";
import { main, startupDiagnostic, startupStepLine } from "../src/main.js";

const CANARY = "pw-canary-4242";
const env = {
  LEVYRAIL_ENV: "development",
  DATABASE_URL: `postgres://runtime:${CANARY}@127.0.0.1:1/none`,
  LEVYRAIL_API_KEY_PEPPER: Buffer.alloc(32, 0x5a).toString("base64"),
  LEVYRAIL_SESSION_SECRET: "session-canary-".padEnd(40, "s"),
  LEVYRAIL_IP_HASH_KEY: "iphash-canary-".padEnd(40, "i"),
  LEVYRAIL_TRUSTED_PROXY_HOPS: "1",
  LEVYRAIL_SIGNUPS_ENABLED: "false",
};

async function failure(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (e) {
    return e;
  }
  throw new Error("expected the start-up to fail");
}

describe("the failing step of the start-up (#862)", () => {
  it("a port that is taken prints the listener step, the class and the Node code", async () => {
    const taken = net.createServer();
    await new Promise<void>((resolve) => taken.listen(0, "127.0.0.1", resolve));
    try {
      const port = (taken.address() as net.AddressInfo).port;
      const e = await failure(() => main({ ...env, PORT: String(port) }));
      expect(startupDiagnostic(e)).toBe("api stopped: unexpected error (details withheld)");
      expect(startupStepLine(e)).toBe('api stopped at step "listener": Error EADDRINUSE');
    } finally {
      await new Promise((resolve) => taken.close(resolve));
    }
  });

  it("never prints a message, a URL or a value: odd class names and codes are cut", () => {
    const odd = Object.assign(new Error(`connect failed ${env.DATABASE_URL}`), {
      name: `Bad ${CANARY}://x`,
      code: `postgres://u:${CANARY}@h`,
    });
    expect(startupStepLine(odd, "pools")).toBe('api stopped at step "pools": error');
    const pg = Object.assign(new Error(`password ${CANARY}`), { code: "28P01" });
    expect(startupStepLine(pg, "role gate")).toBe('api stopped at step "role gate": Error 28P01');
    for (const step of ["config", "pools", "role gate", "app", "listener"] as const)
      expect(startupStepLine(new RangeError("x"), step)).toBe(
        `api stopped at step "${step}": RangeError`,
      );
    // no step recorded (never went through main) and no object: nothing to say
    expect(startupStepLine(new Error("x"))).toBeNull();
    expect(startupStepLine("boom", "app")).toBeNull();
    expect(startupStepLine(null, "app")).toBeNull();
  });

  it("an error the process already explains gets no second line", async () => {
    const e = await failure(() => main({ ...env, DATABASE_URL: undefined }));
    expect(startupDiagnostic(e)).toContain("DATABASE_URL");
    expect(startupStepLine(e)).toBeNull();
  });
});
