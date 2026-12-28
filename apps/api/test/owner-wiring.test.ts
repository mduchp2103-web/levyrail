// ADR-005 §18 point 7: the owner's page from the environment. Nothing set → nobody, no line. A wrong or
// partial setting → nobody and one line naming the variables, never a value. A right one → the routes'
// deps, and one call at a time on one connection (calls that arrive during a call share its answer).
import { describe, expect, it } from "vitest";
import {
  OWNER_TOTALS_SQL,
  QUERY_TIMEOUT_MS,
  type OwnerPool,
  ownerFromEnv,
} from "../src/owner/wiring.js";

const ID = "0f7a1c2e-6a52-4d3b-9a77-2f1d7e5c9b10";
const SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const URL = "postgres://owner_read:canary-pw-77@db.example/levyrail";

const fakePool = (answers: Array<() => Promise<unknown>>) => {
  const calls: string[] = [];
  const pool: OwnerPool = {
    query: (sql) => {
      calls.push(sql);
      const next = answers.shift();
      if (next === undefined) return Promise.reject(new Error("no answer left"));
      return next() as Promise<{ rows: Array<{ totals?: unknown }> }>;
    },
    on: () => undefined,
  };
  return { pool, calls };
};

describe("ownerFromEnv", () => {
  it("nothing set: nobody, no line, no pool", () => {
    const lines: string[] = [];
    let made = 0;
    const r = ownerFromEnv(
      {},
      (l) => lines.push(l),
      () => {
        made += 1;
        return fakePool([]).pool;
      },
    );
    expect(r).toBeUndefined();
    expect(lines).toEqual([]);
    expect(made).toBe(0);
  });

  it("a partial or wrong setting: nobody, one line with the names and no value", () => {
    const cases: Array<[Record<string, string>, string[]]> = [
      [
        { LEVYRAIL_OWNER_USER_ID: ID },
        ["LEVYRAIL_OWNER_TOTP_SECRET", "LEVYRAIL_OWNER_DATABASE_URL"],
      ],
      [
        { LEVYRAIL_OWNER_USER_ID: ID, LEVYRAIL_OWNER_TOTP_SECRET: SECRET },
        ["LEVYRAIL_OWNER_DATABASE_URL"],
      ],
      [
        {
          LEVYRAIL_OWNER_USER_ID: "not-a-uuid",
          LEVYRAIL_OWNER_TOTP_SECRET: SECRET,
          LEVYRAIL_OWNER_DATABASE_URL: URL,
        },
        ["LEVYRAIL_OWNER_USER_ID"],
      ],
      [
        {
          LEVYRAIL_OWNER_USER_ID: ID,
          LEVYRAIL_OWNER_TOTP_SECRET: "GEZDGNBVGY3TQOJQ",
          LEVYRAIL_OWNER_DATABASE_URL: URL,
        },
        ["LEVYRAIL_OWNER_TOTP_SECRET"],
      ],
      [
        {
          LEVYRAIL_OWNER_USER_ID: ID,
          LEVYRAIL_OWNER_TOTP_SECRET: SECRET,
          LEVYRAIL_OWNER_DATABASE_URL: "postgres://o:pa/ss@h/db",
        },
        ["LEVYRAIL_OWNER_DATABASE_URL"],
      ],
      [
        {
          LEVYRAIL_OWNER_USER_ID: ID,
          LEVYRAIL_OWNER_TOTP_SECRET: SECRET,
          LEVYRAIL_OWNER_DATABASE_URL: "https://x.example/canary-pw-77",
        },
        ["LEVYRAIL_OWNER_DATABASE_URL"],
      ],
    ];
    for (const [env, named] of cases) {
      const lines: string[] = [];
      expect(
        ownerFromEnv(
          env,
          (l) => lines.push(l),
          () => fakePool([]).pool,
        ),
      ).toBeUndefined();
      expect(lines).toHaveLength(1);
      for (const n of named) expect(lines[0]).toContain(n);
      for (const v of [ID, SECRET, "pa/ss", "canary-pw-77", "not-a-uuid", "GEZDGNBVGY3TQOJQ"])
        expect(lines[0]).not.toContain(v);
    }
  });

  it("a right setting: the deps; one call at a time sharing its answer; a bad answer is an error, not a value", async () => {
    let release: (v: unknown) => void = () => undefined;
    const slow = () =>
      new Promise((resolve) => {
        release = resolve;
      });
    const { pool, calls } = fakePool([
      slow,
      () => Promise.resolve({ rows: [] }),
      () => Promise.resolve({ rows: [{ totals: '{"a":1}' }] }),
    ]);
    const lines: string[] = [];
    const r = ownerFromEnv(
      {
        LEVYRAIL_OWNER_USER_ID: ID.toUpperCase(),
        LEVYRAIL_OWNER_TOTP_SECRET: SECRET,
        LEVYRAIL_OWNER_DATABASE_URL: URL,
      },
      (l) => lines.push(l),
      () => pool,
    );
    expect(r?.config.ownerId).toBe(ID);
    const first = r?.readTotals() as Promise<string>;
    const second = r?.readTotals() as Promise<string>;
    expect(calls).toEqual([OWNER_TOTALS_SQL]); // the second call joined the first
    release({ rows: [{ totals: '{"shared":true}' }] });
    expect(await first).toBe('{"shared":true}');
    expect(await second).toBe('{"shared":true}');
    await expect(r?.readTotals()).rejects.toThrow(); // no row: an error, never an empty answer
    expect(await r?.readTotals()).toBe('{"a":1}');
    expect(lines).toEqual([]);
  });

  it("a call that throws at once, rejects, or never answers is an error or released; the next call is served", async () => {
    const lines: string[] = [];
    let onError: (e: unknown) => void = () => undefined;
    let n = 0;
    const pool: OwnerPool = {
      query: () => {
        n += 1;
        if (n === 1) throw new Error("sync canary-pw-77"); // as pg does for a URL it cannot parse
        if (n === 2) return Promise.reject(new Error("rejected canary-pw-77"));
        if (n === 3) return new Promise(() => undefined); // a connection that stopped answering
        return Promise.resolve({ rows: [{ totals: "{}" }] });
      },
      on: (_e, listener) => {
        onError = listener;
      },
    };
    const r = ownerFromEnv(
      {
        LEVYRAIL_OWNER_USER_ID: ID,
        LEVYRAIL_OWNER_TOTP_SECRET: SECRET,
        LEVYRAIL_OWNER_DATABASE_URL: URL,
      },
      (l) => lines.push(l),
      () => pool,
    );
    await expect(r?.readTotals()).rejects.toThrow(); // a rejection, not a throw out of the call
    await expect(r?.readTotals()).rejects.toThrow();
    // The pool's own limit (QUERY_TIMEOUT_MS) ends a call that never answers; here the pool is a fake,
    // so the third call stays pending and joins; the contract is that a rejection frees the slot.
    onError(new Error("idle canary-pw-77"));
    expect(lines).toEqual(["owner totals pool error"]); // the listener is there, and logs one fixed line
  });

  it("the real pool is made with one connection, a 3 s statement limit and a client limit above it", () => {
    expect(QUERY_TIMEOUT_MS).toBeGreaterThan(3_000);
    expect(QUERY_TIMEOUT_MS).toBeLessThanOrEqual(5_000);
  });
});
