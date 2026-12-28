// ADR-038, PC-1 (C10, levyrail-ops #2 8153263310): the public check reads the human check and the web
// origin from the same variables as the reservation route but with a switch of its own, read at
// start-up. Never a reason to refuse the start, except a secret that is set and not valid.
import { describe, expect, it } from "vitest";
import { loadAuthConfig, publicCheckStartupNote } from "../../src/auth/config.js";

const URL_ = "postgres://runtime:pw-canary-77@127.0.0.1:1/none";
const deployed = {
  LEVYRAIL_ENV: "production",
  DATABASE_URL: URL_,
  LEVYRAIL_SESSION_SECRET: "session-canary-".padEnd(40, "s"),
  LEVYRAIL_IP_HASH_KEY: "iphash-canary-".padEnd(40, "i"),
  LEVYRAIL_TRUSTED_PROXY_HOPS: "1",
  LEVYRAIL_SIGNUPS_ENABLED: "false",
};
const SECRET = "turnstile-canary-".padEnd(40, "t");
const ON = { LEVYRAIL_PLAN_RESERVATIONS: "on" };

// ADR-038, PC-1: the public check reads the same variables with a switch of its own.
describe("the public check's human check (ADR-038, PC-1)", () => {
  const full = {
    LEVYRAIL_APP_ORIGIN: "https://app.example.com",
    LEVYRAIL_TURNSTILE_SECRET: SECRET,
  };
  const cfg = (extra: Record<string, string>, mode: "production" | "staging" = "production") =>
    loadAuthConfig({ ...deployed, ...extra }, mode, URL_);

  it("is off unless the switch is exactly `on`, whatever the reservation switch says", () => {
    expect(cfg({ ...full }).publicCheck).toBeNull();
    expect(cfg({ ...full, ...ON }).publicCheck).toBeNull();
    for (const v of ["off", "ON", "true", "1", ""])
      expect(cfg({ ...full, LEVYRAIL_PUBLIC_CHECK: v }).publicCheck, v).toBeNull();
  });

  it("is on with the reservations off, and the reservation route keeps its own switch", () => {
    const c = cfg({ ...full, LEVYRAIL_PUBLIC_CHECK: "on" });
    expect(c.publicCheck).toEqual({
      humanCheck: { kind: "turnstile", secret: SECRET, hostname: "app.example.com" },
      appOrigin: "https://app.example.com",
    });
    expect(c.reservations).toBeNull();
  });

  it("on with no Turnstile secret is null (the routes answer 503) and the start-up note says why; configured or off says nothing", () => {
    const on = cfg({ LEVYRAIL_APP_ORIGIN: "https://app.example.com", LEVYRAIL_PUBLIC_CHECK: "on" });
    expect(on.publicCheck).toBeNull();
    const note = publicCheckStartupNote({ LEVYRAIL_PUBLIC_CHECK: "on" }, on);
    expect(note).toMatch(/LEVYRAIL_PUBLIC_CHECK is on but no human check is configured/);
    expect(note).not.toMatch(/canary/);
    const ok = cfg({ ...full, LEVYRAIL_PUBLIC_CHECK: "on" });
    expect(publicCheckStartupNote({ LEVYRAIL_PUBLIC_CHECK: "on" }, ok)).toBeNull();
    expect(publicCheckStartupNote({}, on)).toBeNull();
  });

  it("the origin of the answers is read apart from the switch and the human check", () => {
    expect(cfg({ ...full }).publicCheckOrigin).toBe("https://app.example.com");
    expect(cfg({ LEVYRAIL_APP_ORIGIN: "https://app.example.com" }).publicCheckOrigin).toBe(
      "https://app.example.com",
    );
    expect(cfg({}).publicCheckOrigin).toBeNull();
    expect(cfg({ LEVYRAIL_APP_ORIGIN: "app.example.com" }).publicCheckOrigin).toBeNull();
  });

  it("a secret that is set but too short stops the start when the switch is on, and is not read when off", () => {
    expect(() =>
      cfg({ ...full, LEVYRAIL_TURNSTILE_SECRET: "short", LEVYRAIL_PUBLIC_CHECK: "on" }),
    ).toThrow(/LEVYRAIL_TURNSTILE_SECRET/);
    expect(cfg({ ...full, LEVYRAIL_TURNSTILE_SECRET: "short" }).publicCheck).toBeNull();
  });

  it("the fake check is refused in production whatever the switches say, and allowed on staging with the check on", () => {
    expect(() =>
      cfg({ ...full, LEVYRAIL_HUMAN_CHECK: "fake", LEVYRAIL_PUBLIC_CHECK: "on" }),
    ).toThrow(/only in development and staging/);
    expect(
      cfg({ ...full, LEVYRAIL_HUMAN_CHECK: "fake", LEVYRAIL_PUBLIC_CHECK: "on" }, "staging")
        .publicCheck,
    ).toEqual({ humanCheck: { kind: "fake" }, appOrigin: "https://app.example.com" });
  });
});
