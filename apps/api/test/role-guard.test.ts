// Issue #514 / spec LEV-005 §1.3: the start-up refusal on a privileged database login, without a
// database (the catalog answer is faked). The real roles are in role-guard.pg.test.ts.
import { describe, expect, it } from "vitest";
import {
  ROLE_REFUSED,
  ROLE_UNCHECKED,
  RoleGuardError,
  WORKER_ROLE_REFUSED,
  assertNotWorkerRole,
  assertRuntimeLogin,
  startRoleGate,
} from "../src/role-guard.js";
import { startupDiagnostic } from "../src/main.js";

// One row answers both catalog questions of the gate: the runtime login's (first four) and the
// worker's (ADR-015 §2.4: `effective`, `either`).
const plain = {
  super: false,
  bypass: false,
  owner_member: false,
  privileged_member: false,
  effective: false,
  either: false,
};
const pool = (rows: unknown[]) => {
  const seen: string[] = [];
  return {
    seen,
    query: (q: string) => {
      seen.push(q);
      return Promise.resolve({ rows });
    },
  } as never;
};

describe("assertRuntimeLogin", () => {
  it("a plain login and a plain current role pass, with one query", async () => {
    const p = pool([plain, plain]);
    await expect(assertRuntimeLogin(p)).resolves.toBeUndefined();
    expect((p as unknown as { seen: string[] }).seen).toHaveLength(1);
  });

  it.each([
    ["a superuser", { ...plain, super: true }],
    ["a BYPASSRLS role", { ...plain, bypass: true }],
    ["the owner of a table or a member of it", { ...plain, owner_member: true }],
    [
      "a member of a role that is a superuser or has BYPASSRLS (it could SET ROLE into it)",
      { ...plain, privileged_member: true },
    ],
  ])("%s is refused with the fixed message", async (_name, row) => {
    const err = await assertRuntimeLogin(pool([row])).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RoleGuardError);
    expect((err as Error).message).toBe(ROLE_REFUSED);
  });

  it("the current role counts as well as the login: a plain login that switched to a privileged role is refused", async () => {
    await expect(assertRuntimeLogin(pool([plain, { ...plain, bypass: true }]))).rejects.toThrow(
      ROLE_REFUSED,
    );
  });

  it("an answer that is not a plain false (null, missing) is refused, not passed", async () => {
    await expect(assertRuntimeLogin(pool([{ ...plain, bypass: null }]))).rejects.toThrow(
      ROLE_REFUSED,
    );
    await expect(
      assertRuntimeLogin(pool([{ super: false, bypass: false, owner_member: false }])),
    ).rejects.toThrow(ROLE_REFUSED); // the column of a newer test is missing: not a pass
  });

  it("a failing catalog query refuses (fail closed) and the message and error hold nothing of the cause", async () => {
    const secret = "postgres://owner:s3cr3t@db.internal:5432/levyrail";
    const broken = {
      query: () => Promise.reject(new Error(`connect ECONNREFUSED ${secret}`)),
    } as never;
    const err = (await assertRuntimeLogin(broken).catch((e: unknown) => e)) as RoleGuardError;
    expect(err).toBeInstanceOf(RoleGuardError);
    expect(err.message).toBe(ROLE_UNCHECKED);
    expect(JSON.stringify(err)).not.toContain("s3cr3t");
    expect(err.message).not.toContain("db.internal");
    expect(err.stack?.split("\n")[0] ?? "").not.toContain("db.internal");
    expect(err.cause).toBeUndefined();
  });

  it("a query that never answers refuses when the time is up", async () => {
    const hung = { query: () => new Promise(() => undefined) } as never;
    await expect(assertRuntimeLogin(hung, 20)).rejects.toThrow(ROLE_UNCHECKED);
  });

  it("an empty answer means nothing was checked: refused", async () => {
    await expect(assertRuntimeLogin(pool([]))).rejects.toThrow(ROLE_UNCHECKED);
  });

  it("the two messages carry no host, user or password and are fixed", () => {
    for (const m of [ROLE_REFUSED, ROLE_UNCHECKED]) expect(m).not.toMatch(/postgres:|@|:\/\//);
  });
});

// Spec LEV-005 §1.3: a refusal at start is final; a check that cannot run gates /v1 and retries.
describe("startRoleGate", () => {
  /** A pool whose answer the test changes: "ok", "refused" or "down". */
  const switchable = (state: { now: "ok" | "refused" | "down" }) =>
    ({
      query: () =>
        state.now === "down"
          ? Promise.reject(new Error("connect ECONNREFUSED"))
          : Promise.resolve({ rows: [state.now === "ok" ? plain : { ...plain, super: true }] }),
    }) as never;
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const options = (extra: { onRefused?: () => void } = {}) => {
    const lines: string[] = [];
    return {
      lines,
      opts: {
        retryMs: 10,
        timeoutMs: 50,
        log: (l: string) => lines.push(l),
        onRefused: extra.onRefused ?? (() => undefined),
      },
    };
  };

  it("a plain login opens the gate at once", async () => {
    const gate = await startRoleGate([switchable({ now: "ok" })], options().opts);
    expect(gate.open()).toBe(true);
    gate.stop();
  });

  it("a privileged login at start throws the fixed refusal, and every pool is asked", async () => {
    const err = await startRoleGate(
      [switchable({ now: "ok" }), switchable({ now: "refused" })],
      options().opts,
    ).catch((e: unknown) => e);
    expect((err as Error).message).toBe(ROLE_REFUSED);
  });

  it("a refusal beats an unchecked pool: one pool down and one privileged still refuses", async () => {
    await expect(
      startRoleGate([switchable({ now: "down" }), switchable({ now: "refused" })], options().opts),
    ).rejects.toThrow(ROLE_REFUSED);
  });

  it("a check that cannot run starts closed, then opens when a retry succeeds, and stops retrying", async () => {
    const state = { now: "down" as "ok" | "refused" | "down" };
    let asked = 0;
    const counted = {
      query: (...a: unknown[]) => {
        asked += 1;
        return (
          switchable(state) as unknown as { query: (...x: unknown[]) => Promise<unknown> }
        ).query(...a);
      },
    } as never;
    const { opts } = options();
    const gate = await startRoleGate([counted], opts);
    expect(gate.open()).toBe(false);
    await sleep(40);
    expect(gate.open()).toBe(false); // still down
    state.now = "ok";
    await sleep(60);
    expect(gate.open()).toBe(true);
    const after = asked;
    await sleep(50);
    expect(asked).toBe(after); // the timer is gone
    gate.stop();
  });

  it("a retry that finds a privileged login logs the fixed line and calls onRefused once; the gate stays closed", async () => {
    const state = { now: "down" as "ok" | "refused" | "down" };
    let refused = 0;
    const { opts, lines } = options({ onRefused: () => (refused += 1) });
    const gate = await startRoleGate([switchable(state)], opts);
    state.now = "refused";
    await sleep(80);
    expect(refused).toBe(1);
    expect(lines).toEqual([
      `${ROLE_UNCHECKED}: /v1 and /public stay closed until it can`,
      ROLE_REFUSED,
    ]);
    expect(gate.open()).toBe(false);
    gate.stop();
  });

  it("stop() ends the retries", async () => {
    let asked = 0;
    const down = {
      query: () => {
        asked += 1;
        return Promise.reject(new Error("down"));
      },
    } as never;
    const gate = await startRoleGate([down], options().opts);
    gate.stop();
    const after = asked;
    await sleep(50);
    expect(asked).toBe(after);
  });
});

// Independent review (opus): the refusal must be readable by the operator, not "details withheld".
describe("startupDiagnostic and the gate's lifecycle", () => {
  it("the fixed refusal of a privileged login is printed by the entry point (both messages)", () => {
    expect(startupDiagnostic(new RoleGuardError(ROLE_REFUSED))).toBe(
      `RoleGuardError: ${ROLE_REFUSED}`,
    );
    expect(startupDiagnostic(new RoleGuardError(ROLE_UNCHECKED))).toBe(
      `RoleGuardError: ${ROLE_UNCHECKED}`,
    );
    expect(startupDiagnostic(new Error("postgres://u:pw@h/db"))).toBe(
      "api stopped: unexpected error (details withheld)",
    );
  });

  it("a check that cannot run is logged once, by a fixed line, not at every retry", async () => {
    const lines: string[] = [];
    const down = { query: () => Promise.reject(new Error("down")) } as never;
    const gate = await startRoleGate([down], {
      retryMs: 5,
      timeoutMs: 20,
      log: (l) => lines.push(l),
      onRefused: () => undefined,
    });
    await new Promise((r) => setTimeout(r, 60));
    gate.stop();
    expect(lines).toEqual([`${ROLE_UNCHECKED}: /v1 and /public stay closed until it can`]);
  });

  it("stop() while a retry is in flight: the late answer changes nothing (no open gate, no onRefused)", async () => {
    let answer: (v: unknown) => void = () => undefined;
    let calls = 0;
    const pool = {
      query: () => {
        calls += 1;
        return calls === 1
          ? Promise.reject(new Error("down")) // the first check cannot run
          : new Promise((resolve) => (answer = resolve)); // the retry waits for the test
      },
    } as never;
    let refused = 0;
    const gate = await startRoleGate([pool], {
      retryMs: 5,
      timeoutMs: 1_000,
      log: () => undefined,
      onRefused: () => (refused += 1),
    });
    await new Promise((r) => setTimeout(r, 30)); // the retry is in flight
    gate.stop();
    answer({ rows: [{ ...plain, super: true }] });
    await new Promise((r) => setTimeout(r, 30));
    expect(refused).toBe(0);
    expect(gate.open()).toBe(false);
  });
});

// ADR-015 §2.4: only the worker may use a login that is a member of `levyrail_worker`. The API's
// gate asks it of every pool next to the runtime-login test; an unclear answer is not "ok".
describe("the API is not the worker (ADR-015 §2.4)", () => {
  const asWorker = { ...plain, either: true };
  /** A pool that answers the runtime-login question with `plain` and the worker question with `row`. */
  const poolWith = (row: Record<string, unknown>) => {
    const seen: string[] = [];
    return {
      seen,
      query: (q: string) => {
        seen.push(q);
        return Promise.resolve({ rows: [q.includes("levyrail_worker") ? row : plain] });
      },
    } as never;
  };
  const opts = (extra: { onRefused?: () => void } = {}) => {
    const lines: string[] = [];
    return {
      lines,
      opts: {
        retryMs: 10,
        timeoutMs: 50,
        log: (l: string) => lines.push(l),
        onRefused: extra.onRefused ?? (() => undefined),
      },
    };
  };

  it("a login that is or can become levyrail_worker is refused at start with the fixed worker message", async () => {
    const err = await startRoleGate([poolWith(asWorker)], opts().opts).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RoleGuardError);
    expect((err as Error).message).toBe(WORKER_ROLE_REFUSED);
  });

  it("the auth pool is asked too: a plain app pool and a worker auth pool still refuse", async () => {
    await expect(startRoleGate([poolWith(plain), poolWith(asWorker)], opts().opts)).rejects.toThrow(
      WORKER_ROLE_REFUSED,
    );
  });

  it("a refusal beats an unchecked pool", async () => {
    const down = { query: () => Promise.reject(new Error("down")) } as never;
    await expect(startRoleGate([down, poolWith(asWorker)], opts().opts)).rejects.toThrow(
      WORKER_ROLE_REFUSED,
    );
  });

  it.each([
    ["null", { ...plain, either: null }],
    ["missing", { super: false }],
  ])(
    "an answer that is not a plain false (%s) is not ok: the gate stays closed",
    async (_n, row) => {
      const gate = await startRoleGate(
        [poolWith(row as Record<string, unknown>)],
        opts().opts,
      ).catch((e: unknown) => e);
      // Fail closed and exact: a malformed answer is the worker refusal, never an open gate.
      expect(gate).toBeInstanceOf(RoleGuardError);
      expect((gate as Error).message).toBe(WORKER_ROLE_REFUSED);
    },
  );

  it("a plain login passes both questions and the gate opens", async () => {
    const p = poolWith({ ...plain });
    const gate = await startRoleGate([p], opts().opts);
    expect(gate.open()).toBe(true);
    expect((p as unknown as { seen: string[] }).seen).toHaveLength(2);
    gate.stop();
  });

  it("a retry that finds the worker's role logs the fixed worker line and calls onRefused once", async () => {
    const state = { down: true };
    const p = {
      query: (q: string) =>
        state.down
          ? Promise.reject(new Error("down"))
          : Promise.resolve({ rows: [q.includes("levyrail_worker") ? asWorker : plain] }),
    } as never;
    let refused = 0;
    const { opts: o, lines } = opts({ onRefused: () => (refused += 1) });
    const gate = await startRoleGate([p], o);
    state.down = false;
    // Polled, not a fixed sleep: a slow runner only takes longer.
    for (let i = 0; i < 200 && refused === 0; i += 1) await new Promise((r) => setTimeout(r, 10));
    expect(refused).toBe(1);
    expect(lines.at(-1)).toBe(WORKER_ROLE_REFUSED);
    expect(gate.open()).toBe(false);
    gate.stop();
  });

  it("the entry point prints the worker refusal, and the db function is the one the gate uses", async () => {
    expect(startupDiagnostic(new RoleGuardError(WORKER_ROLE_REFUSED))).toBe(
      `RoleGuardError: ${WORKER_ROLE_REFUSED}`,
    );
    await expect(assertNotWorkerRole(poolWith(asWorker))).rejects.toThrow(WORKER_ROLE_REFUSED);
  });
});
