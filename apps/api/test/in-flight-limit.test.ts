// ADR-005 §16 (L2-1, round 5, ops #2 8127903366): one API process handles at most
// `LEVYRAIL_MAX_IN_FLIGHT` requests at once; the next one is refused at once with a 503 and
// `Retry-After: 1`, before any database call; `/health` and `/ready` are never refused for load; a
// refusal for load is not an error on `/ready`. No database, no tenant data (two tenants: not
// applicable; the check reads no credential).
import { describe, expect, it } from "vitest";
import { ErrorCounter } from "../src/error-counter.js";
import { SECURITY_HEADERS } from "../src/security-headers.js";
import { createApp } from "../src/index.js";
import { ApiConfigError, loadApiConfig } from "../src/main.js";
import type { ApiDeps } from "../src/deps.js";

let dbCalls = 0;
// A database that never answers: a request that reaches it waits until its time budget ends.
const hanging: unknown = new Proxy(function hang() {}, {
  get: (_t, prop) => {
    if (prop === "then") return () => undefined;
    dbCalls += 1;
    return hanging;
  },
  apply: () => {
    dbCalls += 1;
    return hanging;
  },
});
const KEY = `Bearer lr_test_aaaaaaaa_${"a".repeat(43)}`;
const app = (maxInFlight: number | undefined, timeoutMs: number, errorCounter?: ErrorCounter) =>
  createApp({
    db: hanging,
    apiKey: { pepper: "p".repeat(32) },
    logger: { error: () => undefined },
    now: () => new Date(),
    timeoutMs,
    ...(maxInFlight === undefined ? {} : { maxInFlight }),
    ...(errorCounter === undefined ? {} : { errorCounter }),
  } as unknown as ApiDeps);
const usage = (a: ReturnType<typeof app>) =>
  a.request("/v1/usage", { headers: { Authorization: KEY } });
const busy = async (res: Response) => {
  const body = (await res.clone().json()) as { code?: string; detail?: string };
  return res.status === 503 && body.detail === "the service is busy, try again";
};
const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("the ceiling on requests in flight (ADR-005 §16)", () => {
  it("refuses the request over the ceiling at once, with Retry-After, before any database call", async () => {
    const a = app(2, 400);
    const first = usage(a);
    const second = usage(a);
    await tick(30);
    const before = dbCalls;
    const third = await usage(a);
    expect(await busy(third)).toBe(true);
    expect(third.headers.get("Retry-After")).toBe("1");
    expect(third.headers.get("Content-Type")).toContain("application/problem+json");
    for (const [name, value] of Object.entries(SECURITY_HEADERS))
      expect([name, third.headers.get(name)]).toEqual([name, value]);
    expect(dbCalls).toBe(before); // refused before any database call
    // The two that were let in end by the time budget, not by the ceiling.
    for (const r of await Promise.all([first, second])) expect(await busy(r)).toBe(false);
  });

  it("never refuses /health or /ready for load", async () => {
    const a = app(1, 1500);
    const held = usage(a);
    await tick(30);
    expect((await a.request("/health")).status).toBe(200);
    const ready = a.request("/ready"); // may wait on the database: it is not refused for load
    expect(await busy(await usage(a))).toBe(true);
    expect(await busy(await ready)).toBe(false);
    await held;
  });

  it("frees the slot when a request ends, by its answer or by the time budget", async () => {
    const a = app(1, 400);
    const held = usage(a);
    await tick(20);
    expect(await busy(await usage(a))).toBe(true);
    expect(await busy(await held)).toBe(false); // ended by the budget
    expect(await busy(await usage(a))).toBe(false); // the slot is free again (it waits for its own budget)
  });

  it("a refusal for load is not an error on /ready", async () => {
    const errors = new ErrorCounter();
    const a = app(1, 200, errors);
    const held = usage(a);
    await tick(20);
    for (let i = 0; i < 5; i++) expect(await busy(await usage(a))).toBe(true);
    expect(errors.count()).toBe(0);
    await held;
  });

  it("without a ceiling in the deps nothing is refused for load", async () => {
    const a = app(undefined, 200);
    const all = await Promise.all([usage(a), usage(a), usage(a)]);
    for (const r of all) expect(await busy(r)).toBe(false);
  });
});

describe("LEVYRAIL_MAX_IN_FLIGHT (ADR-005 §16 point 1)", () => {
  const base = {
    DATABASE_URL: "postgres://runtime:pw-canary-77@127.0.0.1:1/none",
    LEVYRAIL_API_KEY_PEPPER: Buffer.alloc(32, 0x5a).toString("base64"),
    LEVYRAIL_ENV: "production",
  };
  it("is 200 when unset and takes 10 to 5000", () => {
    expect(loadApiConfig(base).maxInFlight).toBe(200);
    expect(loadApiConfig({ ...base, LEVYRAIL_MAX_IN_FLIGHT: "10" }).maxInFlight).toBe(10);
    expect(loadApiConfig({ ...base, LEVYRAIL_MAX_IN_FLIGHT: "5000" }).maxInFlight).toBe(5000);
  });
  it("stops the start with the variable's name for anything else", () => {
    for (const bad of ["9", "5001", "abc", "", "1.5", "-1"]) {
      expect(() => loadApiConfig({ ...base, LEVYRAIL_MAX_IN_FLIGHT: bad })).toThrow(ApiConfigError);
      expect(() => loadApiConfig({ ...base, LEVYRAIL_MAX_IN_FLIGHT: bad })).toThrow(
        /LEVYRAIL_MAX_IN_FLIGHT/,
      );
    }
  });
});

describe("the log line of the ceiling (ADR-005 §16 point 4)", () => {
  it("is one line a minute at most, with counts only", async () => {
    const { inFlightLimit } = await import("../src/in-flight-limit.js");
    const { Hono } = await import("hono");
    let t = 1_000_000;
    const lines: string[] = [];
    const a = new Hono();
    a.use("*", inFlightLimit({ max: 1, now: () => t, log: (m) => lines.push(m) }));
    let release: () => void = () => undefined;
    a.get("/x/:secret", async (c) => {
      await new Promise<void>((r) => {
        release = r;
      });
      return c.text("ok");
    });
    const held = a.request("/x/secret-canary-1");
    await tick(10);
    for (let i = 0; i < 3; i++) expect((await a.request("/x/secret-canary-2")).status).toBe(503);
    expect(lines).toHaveLength(1); // the first refusal writes, the next two within the minute do not
    t += 61_000;
    expect((await a.request("/x/secret-canary-3")).status).toBe(503);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain("ceiling 1");
    expect(lines[1]).toMatch(/\b3 refused\b/); // the two since the first line plus this one
    for (const l of lines) expect(l).not.toMatch(/secret-canary|\/x\//);
    release();
    expect((await held).status).toBe(200);
  });
});
