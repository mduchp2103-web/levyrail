// REAL POSTGRES + the real registry, a FAKE connector port: the verify-only pass (ADR-032 §3.4)
// claims due jobs and reads each for its own org; a stop ends it between jobs and leaves the rest
// to be claimed again once their lease ends; a job that fails does not stop the batch, and the log
// gets its class only. The port is a recorder, so no HTTP. Two tenants, A and B, in every case.
import { randomUUID } from "node:crypto";
import { type Adapter, createRegistry } from "@levyrail/actions-core";
import * as connectors from "@levyrail/connectors-verified";
import {
  type ConnectorRead,
  type ConnectorReadRequest,
  notionUpdatePageAdapter,
} from "@levyrail/connectors-verified";
import { createVerification, uuidv7, verificationOf, withOrg } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import { H, type Org, verificationWorld } from "../../../packages/db/test/verification-fixtures.js";
import {
  VERIFY_LEASE_SECONDS,
  type VerifyPassDeps,
  runVerifyPass,
  verifyLeaseSeconds,
} from "../src/verify/verify-pass.js";

const ALL = Object.entries(connectors)
  .filter(([name]) => name.endsWith("Adapter"))
  .map(([, a]) => a as Adapter);
const registry = createRegistry(ALL);

const PAGE = {
  a: "1c2d3e4f-0000-4000-8000-0000000000aa",
  b: "1c2d3e4f-0000-4000-8000-0000000000bb",
};
const notionPrepared = (page: string) =>
  notionUpdatePageAdapter.prepare({ page_id: page, properties: { Status: "Done" } });

type Read = ConnectorRead<unknown>;
interface Seen {
  readonly orgId: string;
  readonly verificationId: string;
}

describePg("verify-only pass: claim and read due jobs (real Postgres, fake port)", () => {
  let pgx: FreshPostgres;
  let w: ReturnType<typeof verificationWorld>;
  const seen: Seen[] = [];
  /** What the fake provider answers, by the verification the request names. */
  const answers = new Map<string, Read>();
  /** A read waits for its gate, if any, then `slowMs`; `probe` runs at the start of each read. */
  const gate = new Map<string, Promise<void>>();
  let slowMs = 0;
  let probe: ((id: string) => Promise<void>) | undefined;
  /** Verifications whose read throws in the port. */
  const throwing = new Set<string>();
  const port =
    (orgId: string) =>
    (req: ConnectorReadRequest): Promise<Read> => {
      const id = (req as { verification_id?: string }).verification_id ?? "";
      seen.push({ orgId, verificationId: id });
      if (throwing.has(id)) return Promise.reject(new Error("Authorization: Bearer FAKE-SECRET"));
      const answer = answers.get(id) ?? { result: "unavailable", code: "read_failed" };
      return (async () => {
        await probe?.(id);
        await gate.get(id);
        if (slowMs > 0) await new Promise((r) => setTimeout(r, slowMs));
        return answer;
      })();
    };
  const deps = (over: Partial<VerifyPassDeps> = {}): VerifyPassDeps => ({
    registry,
    port: port as VerifyPassDeps["port"],
    batch: 100,
    leaseSeconds: 1,
    ...over,
  });
  const never = () => false;

  beforeAll(async () => {
    pgx = await freshPostgres();
    w = verificationWorld(pgx, "Vp");
  });
  afterAll(async () => {
    await pgx.close();
  });
  beforeEach(async () => {
    seen.length = 0;
    gate.clear();
    slowMs = 0;
    probe = undefined;
    answers.clear();
    throwing.clear();
    // Set-up only: no job of an earlier case is left for this case's pass to claim.
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(
        sql`update verification_jobs set status = 'cancelled', lease_until = null, claim_token = null
            where status in ('queued', 'claimed')`,
      );
    });
  });

  const stored = (p: object): Record<string, unknown> => {
    const rest: Record<string, unknown> = { ...p };
    delete rest.target;
    return rest;
  };
  /** A verification of `o` as its agent of its own page, still reading; its id. */
  const start = async (o: Org, page: string, s: Date) => {
    const id = uuidv7();
    await withOrg(pgx.app, o.org, (tx) =>
      createVerification(tx, {
        id,
        orgId: o.org,
        agentId: o.agent,
        apiKeyId: o.keys[0],
        userId: null,
        type: "notion.update_page",
        provider: "notion",
        accountId: o.notion,
        objectId: page,
        since: s,
        tier: "lite",
        wait: "async",
        external: null,
        idempotencyKey: `k-${randomUUID()}`,
        requestSha256: H,
        expectedSha256: H,
        payload: stored(notionPrepared(page)),
        maxPerDay: 1_000_000,
      }),
    );
    return id;
  };
  const ok = (s: Date, page: string): Read => ({
    result: "ok",
    context: { token_issued_at: s.toISOString(), reported_object_id: null },
    truncated: false,
    objects: [
      {
        id: page,
        last_edited_time: new Date().toISOString(),
        archived: false,
        properties: { Status: { kind: "string", value: "Done" } },
      },
    ],
  });
  /** Two verifications, one of A and one of B, each answered VERIFIED by the fake provider. */
  const twoDue = async () => {
    const [a, b] = await w.pair();
    const s = new Date(Date.now() - 120_000);
    const va = await start(a, PAGE.a, s);
    const vb = await start(b, PAGE.b, s);
    answers.set(va, ok(s, PAGE.a));
    answers.set(vb, ok(s, PAGE.b));
    return { a, b, va, vb };
  };
  const read = (o: Org, id: string) =>
    withOrg(pgx.app, o.org, (tx) => verificationOf(tx, id, { agentId: o.agent }));
  const jobsOf = (...ids: string[]) =>
    queryRows<{ verification_id: string; status: string; claims: number }>(
      pgx.admin,
      sql`select verification_id::text, status, claims from verification_jobs
          where verification_id in (${sql.join(
            ids.map((i) => sql`${i}::uuid`),
            sql`, `,
          )})
          order by verification_id`,
    );

  it("one pass reads each org's verification with its own org id; both VERIFIED, 2 returned", async () => {
    const { a, b, va, vb } = await twoDue();
    expect(await runVerifyPass(deps(), pgx.worker, never)).toBe(2);
    expect([...seen].sort((x, y) => x.orgId.localeCompare(y.orgId))).toEqual(
      [
        { orgId: a.org, verificationId: va },
        { orgId: b.org, verificationId: vb },
      ].sort((x, y) => x.orgId.localeCompare(y.orgId)),
    );
    expect(await read(a, va)).toMatchObject({ state: "done", verdict: "VERIFIED", code: null });
    expect(await read(b, vb)).toMatchObject({ state: "done", verdict: "VERIFIED", code: null });
    // nothing left: a second pass claims nothing
    expect(await runVerifyPass(deps(), pgx.worker, never)).toBe(0);
    expect(seen).toHaveLength(2);
  });

  it("stopped before the pass: nothing claimed or read, 0; the jobs are still claimable", async () => {
    const { a, b, va, vb } = await twoDue();
    expect(await runVerifyPass(deps(), pgx.worker, () => true)).toBe(0);
    expect(seen).toEqual([]);
    const jobs = await jobsOf(va, vb);
    expect(jobs.map((j) => [j.status, j.claims])).toEqual([
      ["queued", 0],
      ["queued", 0],
    ]);
    expect(await runVerifyPass(deps(), pgx.worker, never)).toBe(2);
    expect(await read(a, va)).toMatchObject({ verdict: "VERIFIED" });
    expect(await read(b, vb)).toMatchObject({ verdict: "VERIFIED" });
  });

  it("stopped after the first job (one lane): one read; the other is never claimed and a later pass reads it", async () => {
    const { a, b, va, vb } = await twoDue();
    expect(await runVerifyPass(deps({ lanes: 1 }), pgx.worker, () => seen.length >= 1)).toBe(1);
    expect(seen).toHaveLength(1);
    const first = seen[0]?.verificationId;
    const other = first === va ? vb : va;
    // Claimed only just before its read: the stop left it queued, with no claim spent.
    expect((await jobsOf(other)).map((j) => [j.status, j.claims])).toEqual([["queued", 0]]);
    expect(await runVerifyPass(deps({ lanes: 1 }), pgx.worker, never)).toBe(1);
    expect(seen.map((x) => x.verificationId)).toEqual([first, other]);
    expect(await read(a, va)).toMatchObject({ state: "done", verdict: "VERIFIED" });
    expect(await read(b, vb)).toMatchObject({ state: "done", verdict: "VERIFIED" });
  });

  it("every job has its whole lease at its read: two slow reads in one lane, each longer than half the lease, both recorded", async () => {
    const { a, b, va, vb } = await twoDue();
    slowMs = 700;
    const logged: string[] = [];
    const n = await runVerifyPass(
      deps({ lanes: 1, log: (l) => logged.push(l) }),
      pgx.worker,
      never,
    );
    expect(logged).toEqual([]);
    expect(n).toBe(2);
    expect(await read(a, va)).toMatchObject({ state: "done", verdict: "VERIFIED" });
    expect(await read(b, vb)).toMatchObject({ state: "done", verdict: "VERIFIED" });
  });

  it("lanes: B's job is read and recorded while A's provider still hangs", async () => {
    const { a, b, va, vb } = await twoDue();
    let release: () => void = () => undefined;
    gate.set(va, new Promise<void>((r) => (release = r)));
    const pass = runVerifyPass(deps({ leaseSeconds: 30 }), pgx.worker, never);
    const until = Date.now() + 5_000;
    while ((await read(b, vb))?.state !== "done" && Date.now() < until)
      await new Promise((r) => setTimeout(r, 20));
    expect(await read(b, vb)).toMatchObject({ state: "done", verdict: "VERIFIED" });
    expect(await read(a, va)).toMatchObject({ state: "reading" });
    release();
    expect(await pass).toBe(2);
    expect(await read(a, va)).toMatchObject({ state: "done", verdict: "VERIFIED" });
  });

  it("the defaults: a job is claimed with VERIFY_LEASE_SECONDS, which claim_verification_job accepts", async () => {
    const { a, va } = await twoDue();
    const leases: number[] = [];
    probe = async (id) => {
      const [row] = await queryRows<{ left: number }>(
        pgx.admin,
        sql`select extract(epoch from lease_until - now())::float8 as left from verification_jobs where verification_id = ${id}::uuid`,
      );
      leases.push(Number(row?.left));
    };
    const n = await runVerifyPass(
      { registry, port: port as VerifyPassDeps["port"] },
      pgx.worker,
      never,
    );
    expect(n).toBe(2);
    expect(leases).toHaveLength(2);
    for (const left of leases) {
      expect(left).toBeGreaterThan(VERIFY_LEASE_SECONDS - 10);
      expect(left).toBeLessThanOrEqual(VERIFY_LEASE_SECONDS);
    }
    expect(await read(a, va)).toMatchObject({ verdict: "VERIFIED" });
  });

  it("verifyLeaseSeconds: at least VERIFY_LEASE_SECONDS, the worker's own lease when longer, never past 600", () => {
    expect(verifyLeaseSeconds(60)).toBe(VERIFY_LEASE_SECONDS);
    expect(verifyLeaseSeconds(300)).toBe(300);
    expect(verifyLeaseSeconds(900)).toBe(600);
  });

  it("a port that throws for one job does not stop the other job of the same batch", async () => {
    const { a, b, va, vb } = await twoDue();
    throwing.add(va);
    const logged: string[] = [];
    const n = await runVerifyPass(deps({ log: (l) => logged.push(l) }), pgx.worker, never);
    expect(n).toBe(2);
    expect(seen.map((x) => x.verificationId).sort()).toEqual([va, vb].sort());
    const ra = await read(a, va);
    expect(ra).toMatchObject({ state: "done", verdict: "UNVERIFIABLE", code: "read_failed" });
    expect(JSON.stringify(ra)).not.toContain("FAKE-SECRET");
    expect(await read(b, vb)).toMatchObject({ state: "done", verdict: "VERIFIED" });
    expect(logged).toEqual([]);
  });

  it("a job that throws outside the port: the log gets its class only, the other job still runs", async () => {
    const { a, b, va, vb } = await twoDue();
    const logged: string[] = [];
    // The port of A cannot even be made: runVerificationJob throws before any read.
    const broken = ((orgId: string) => {
      if (orgId === a.org) throw new TypeError(`no reader for FAKE-SECRET-${orgId}`);
      return port(orgId);
    }) as VerifyPassDeps["port"];
    const n = await runVerifyPass(
      deps({ port: broken, log: (l) => logged.push(l) }),
      pgx.worker,
      never,
    );
    expect(n).toBe(1);
    expect(logged).toEqual(["verify-only: job failed class=TypeError"]);
    expect(logged.join("\n")).not.toContain("FAKE-SECRET");
    expect(logged.join("\n")).not.toContain(a.org);
    expect(seen).toEqual([{ orgId: b.org, verificationId: vb }]);
    expect(await read(b, vb)).toMatchObject({ state: "done", verdict: "VERIFIED" });
    // A's job is not recorded: still reading, its claim left to end with its lease.
    expect(await read(a, va)).toMatchObject({ state: "reading", verdict: null });
    expect((await jobsOf(va)).map((j) => j.status)).toEqual(["claimed"]);
  });
});
