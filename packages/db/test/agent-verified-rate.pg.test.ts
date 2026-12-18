// REAL POSTGRES: the verified rate of an org's agents (ADR-016; docs/api-spec-v1.md §4.18), read
// under the tenant role. Actions are copies of one real action of each org with the status columns,
// times and agent set by the test (set-up under a replica session, as other tests move a time), so
// every combination of the three status columns can be checked against ADR-016 §2.1's table.
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  AUTHORIZATION_STATUSES,
  type AgentVerifiedRate,
  EXECUTION_STATUSES,
  VERIFICATION_STATUSES,
  VerifiedRateWindowError,
  agentVerifiedRates,
  withOrg,
} from "../src/index.js";
import { type Tenant, action, tenant, workflow } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

const UNTIL = new Date("2026-12-16T10:00:00Z");
const SINCE = new Date(UNTIL.getTime() - 30 * 86_400_000);
const HOUR = 3_600_000;
const at = (ms: number) => new Date(UNTIL.getTime() + ms);

type Job = {
  kind: "verify" | "reconcile";
  status: "queued" | "claimed" | "done";
  at: Date;
  /** Another org's job on this action (a row only the explicit org filter keeps out). */
  org?: string;
};

/** ADR-016 §2.1, written again from the table: the class of one action. */
function expected(auth: string, exec: string, ver: string, jobs: readonly Job[] = []): string {
  const recent = (kind: Job["kind"]) =>
    jobs.some(
      (j) =>
        j.kind === kind &&
        j.status !== "done" &&
        j.at.getTime() > UNTIL.getTime() - 24 * HOUR &&
        j.at.getTime() <= UNTIL.getTime(),
    );
  if (auth === "DENIED") return "deniedByPolicy";
  if (auth === "REJECTED") return "rejected";
  if (auth === "INVALIDATED") return "invalidated";
  if (exec === "FAILED") return "executionFailed";
  if (ver === "UNKNOWN" || (exec === "UNKNOWN" && !recent("reconcile"))) return "unknown";
  if (ver === "FAILED") return "verificationFailed";
  if (ver === "VERIFIED") return "verified";
  if (exec === "UNKNOWN" && recent("reconcile")) return "pending";
  if (exec === "SUCCEEDED" && ver === "NOT_CHECKED" && recent("verify")) return "pending";
  if (exec === "SUCCEEDED" && ver === "NOT_CHECKED") return "notChecked";
  if (auth === "EXPIRED" || auth === "CANCELLED") return "lapsed";
  return "pending";
}
const CLASSES = [
  "deniedByPolicy",
  "rejected",
  "invalidated",
  "lapsed",
  "pending",
  "executionFailed",
  "unknown",
  "verificationFailed",
  "verified",
  "notChecked",
] as const;
/** The one class an agent's single action is in, or what is wrong. */
const classOf = (r: AgentVerifiedRate | undefined): string => {
  if (r === undefined) return "missing";
  const hits = CLASSES.filter((c) => r[c] === 1);
  const total = CLASSES.reduce((n, c) => n + r[c], 0);
  return hits.length === 1 && total === 1 && r.proposed === 1 ? (hits[0] ?? "") : `bad:${total}`;
};

describePg("agent verified rate (ADR-016, real Postgres)", () => {
  let pgx: FreshPostgres;
  let a: Tenant;
  let b: Tenant;
  const template: Record<string, string> = {};
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    a = await tenant(pgx.admin, "RateA", 1);
    b = await tenant(pgx.admin, "RateB", 1);
    for (const t of [a, b]) {
      const w = await workflow(pgx.admin, t, `w-${t.org}`);
      template[t.org] = (await action(pgx.admin, t, w, `k-${t.org}`)).id;
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  /** As the tenant role, for the session's org. */
  const read = (org: string, w: { since?: Date; until?: Date; agentId?: string } = {}) =>
    withOrg(pgx.app, org, (tx) =>
      agentVerifiedRates(tx, { since: w.since ?? SINCE, until: w.until ?? UNTIL, ...w }),
    );
  const agent = async (t: Tenant, name = `agent-${String(++n)}`) =>
    (
      await queryRows<{ id: string }>(
        pgx.admin,
        sql`insert into action_agents (id, org_id, name) values (${randomUUID()}::uuid, ${t.org}::uuid, ${name}) returning id`,
      )
    )[0]?.id as string;
  /** One action of `agentId`, a copy of the org's real one with the given state. */
  const act = async (
    t: Tenant,
    agentId: string,
    s: { auth?: string; exec?: string; ver?: string; sandbox?: boolean; created?: Date } = {},
    jobs: readonly Job[] = [],
  ) => {
    const id = randomUUID();
    const k = String(++n);
    const set = {
      id,
      agent_id: agentId,
      idempotency_key: `copy-${k}`,
      post_id: `p-${k}`,
      authorization_status: s.auth ?? "AUTHORIZED",
      execution_status: s.exec ?? "SUCCEEDED",
      verification_status: s.ver ?? "VERIFIED",
      sandbox: s.sandbox ?? false,
      created_at: (s.created ?? at(-HOUR)).toISOString(),
    };
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(
        sql`insert into actions select (jsonb_populate_record(x, ${JSON.stringify(set)}::jsonb)).*
              from actions x where x.id = ${template[t.org]}::uuid`,
      );
      for (const j of jobs)
        await tx.execute(
          sql`insert into jobs (id, org_id, kind, action_id, status, run_after, lease_until, claim_token, created_at)
              values (${randomUUID()}::uuid, ${j.org ?? t.org}::uuid, ${j.kind}, ${id}::uuid, ${j.status}, ${j.at.toISOString()}::timestamptz,
                      ${j.status === "claimed" ? at(HOUR).toISOString() : null}::timestamptz,
                      ${j.status === "claimed" ? randomUUID() : null}::uuid, ${j.at.toISOString()}::timestamptz)`,
        );
    });
    return id;
  };

  it("every combination of the three status columns is in exactly one class, ADR-016 §2.1's", async () => {
    const want: Record<string, string> = {};
    for (const auth of AUTHORIZATION_STATUSES)
      for (const exec of EXECUTION_STATUSES)
        for (const ver of VERIFICATION_STATUSES) {
          // The database allows a verification only after a success (actions_verification_needs_execution).
          if (ver !== "NOT_CHECKED" && exec !== "SUCCEEDED") continue;
          const g = await agent(a, `combo ${auth} ${exec} ${ver}`);
          await act(a, g, { auth, exec, ver });
          want[g] = expected(auth, exec, ver);
        }
    const rows = await read(a.org);
    const got = Object.fromEntries(
      Object.keys(want).map((g) => [g, classOf(rows.find((r) => r.agentId === g))]),
    );
    // Every authorization (7) with every execution (6) not checked, and with a success the other three.
    expect(Object.keys(want)).toHaveLength(7 * 6 + 7 * 3);
    expect(got).toEqual(want);
  });

  it("an open job counts only when recent (created in the 24 hours up to `until`, not after) and of the right kind", async () => {
    const cases: [string, string, Job[]][] = [
      ["SUCCEEDED", "NOT_CHECKED", []],
      ["SUCCEEDED", "NOT_CHECKED", [{ kind: "verify", status: "queued", at: at(-HOUR) }]],
      ["SUCCEEDED", "NOT_CHECKED", [{ kind: "verify", status: "claimed", at: at(-23 * HOUR) }]],
      ["SUCCEEDED", "NOT_CHECKED", [{ kind: "verify", status: "queued", at: at(-24 * HOUR) }]],
      ["SUCCEEDED", "NOT_CHECKED", [{ kind: "verify", status: "queued", at: at(1) }]],
      ["SUCCEEDED", "NOT_CHECKED", [{ kind: "verify", status: "queued", at: at(0) }]],
      ["SUCCEEDED", "NOT_CHECKED", [{ kind: "verify", status: "done", at: at(-HOUR) }]],
      ["SUCCEEDED", "NOT_CHECKED", [{ kind: "reconcile", status: "queued", at: at(-HOUR) }]],
      ["UNKNOWN", "NOT_CHECKED", []],
      ["UNKNOWN", "NOT_CHECKED", [{ kind: "reconcile", status: "queued", at: at(-HOUR) }]],
      ["UNKNOWN", "NOT_CHECKED", [{ kind: "reconcile", status: "claimed", at: at(-25 * HOUR) }]],
      ["UNKNOWN", "NOT_CHECKED", [{ kind: "verify", status: "queued", at: at(-HOUR) }]],
    ];
    const want: Record<string, string> = {};
    for (const [exec, ver, jobs] of cases) {
      const g = await agent(a);
      await act(a, g, { auth: "AUTHORIZED", exec, ver }, jobs);
      want[g] = expected("AUTHORIZED", exec, ver, jobs);
    }
    const rows = await read(a.org);
    expect(
      Object.fromEntries(
        Object.keys(want).map((g) => [g, classOf(rows.find((r) => r.agentId === g))]),
      ),
    ).toEqual(want);
    // The table, read by hand: queued, claimed, -23 h and `until` itself are recent.
    expect(Object.values(want)).toEqual([
      "notChecked",
      "pending",
      "pending",
      "notChecked",
      "notChecked",
      "pending",
      "notChecked",
      "notChecked",
      "unknown",
      "pending",
      "unknown",
      "unknown",
    ]);
  });

  it("the window is since <= created_at < until; sandbox is counted apart and in no class", async () => {
    const g = await agent(a);
    await act(a, g, { created: SINCE });
    await act(a, g, { created: at(-1) });
    await act(a, g, { created: UNTIL });
    await act(a, g, { created: new Date(SINCE.getTime() - 1) });
    await act(a, g, { sandbox: true });
    await act(a, g, { sandbox: true, ver: "FAILED" });
    const [r] = await read(a.org, { agentId: g });
    expect(r).toMatchObject({ verified: 2, proposed: 2, finished: 2, sandbox: 2, scoreBp: null });
  });

  it("the rate: null below 5 finished, floor(10000 × verified / finished); only verified counts as good", async () => {
    const g = await agent(a);
    for (let i = 0; i < 4; i++) await act(a, g);
    expect((await read(a.org, { agentId: g }))[0]).toMatchObject({ finished: 4, scoreBp: null });
    await act(a, g);
    expect((await read(a.org, { agentId: g }))[0]).toMatchObject({ finished: 5, scoreBp: 10000 });
    // 7 of 9 finished verified: 7777.7… rounds down. not_checked and unknown count against;
    // denied, rejected, invalidated, lapsed and pending are outside.
    const h = await agent(a);
    for (let i = 0; i < 7; i++) await act(a, h);
    await act(a, h, { ver: "NOT_CHECKED" });
    await act(a, h, { exec: "UNKNOWN", ver: "NOT_CHECKED" });
    for (const auth of ["DENIED", "REJECTED", "INVALIDATED", "EXPIRED", "PENDING"])
      await act(a, h, { auth, exec: "NOT_STARTED", ver: "NOT_CHECKED" });
    expect((await read(a.org, { agentId: h }))[0]).toMatchObject({
      proposed: 14,
      finished: 9,
      verified: 7,
      notChecked: 1,
      unknown: 1,
      deniedByPolicy: 1,
      rejected: 1,
      invalidated: 1,
      lapsed: 1,
      pending: 1,
      scoreBp: 7777,
    });
  });

  it("every agent of the org is listed, by name then id, also with no action; agent_id filters inside the org only", async () => {
    const quiet = await agent(b, "aaa quiet");
    const busy = await agent(b, "bbb busy");
    await act(b, busy);
    const rows = await read(b.org);
    const names = rows.map((r) => r.agentName);
    expect(names).toEqual([...names].sort());
    expect(rows.find((r) => r.agentId === quiet)).toMatchObject({
      proposed: 0,
      finished: 0,
      sandbox: 0,
      scoreBp: null,
    });
    expect(rows.every((r) => r.agentId !== a.agent)).toBe(true);
    // B's agent through A's read, an unknown id, and a value that is not a UUID: empty, never an error.
    expect(await read(a.org, { agentId: busy })).toEqual([]);
    expect(await read(a.org, { agentId: randomUUID() })).toEqual([]);
    for (const bad of ["x", "1; select 1", `${busy}0`])
      expect(await read(b.org, { agentId: bad })).toEqual([]);
    expect(await read(b.org, { agentId: busy })).toMatchObject([{ agentId: busy, verified: 1 }]);
  });

  it("two orgs: neither sees the other's agents or actions; an agency never sees its client org's agents, which RLS shows it", async () => {
    const ga = await agent(a, "zz shared name");
    const gb = await agent(b, "zz shared name");
    await act(a, ga);
    await act(b, gb, { ver: "FAILED" });
    const ra = await read(a.org);
    const rb = await read(b.org);
    expect(ra.find((r) => r.agentName === "zz shared name")).toMatchObject({ agentId: ga, verified: 1, verificationFailed: 0 }); // prettier-ignore
    expect(rb.find((r) => r.agentName === "zz shared name")).toMatchObject({ agentId: gb, verified: 0, verificationFailed: 1 }); // prettier-ignore
    expect(ra.some((r) => r.agentId === gb)).toBe(false);
    expect(rb.some((r) => r.agentId === ga)).toBe(false);

    const agency = await createOrg(pgx.admin, "RateAgency", "platform");
    await pgx.admin.execute(
      sql`update organizations set parent_org_id = ${agency}::uuid where id = ${a.org}::uuid`,
    );
    const seen = await withOrg(pgx.app, agency, async (tx) => ({
      visible: Number((await queryRows<{ n: string }>(tx, sql`select count(*)::text as n from action_agents`))[0]?.n), // prettier-ignore
      rows: await agentVerifiedRates(tx, { since: SINCE, until: UNTIL }),
      client: await agentVerifiedRates(tx, { since: SINCE, until: UNTIL, agentId: ga }),
    }));
    expect(seen.visible).toBeGreaterThan(0);
    expect(seen.rows).toEqual([]);
    expect(seen.client).toEqual([]);
  });

  it("an agency's client rows, which RLS shows it, never count: a client action of the agency's agent, a client job on the agency's action", async () => {
    const agency = await tenant(pgx.admin, "RateAgency2", 1);
    const client = await tenant(pgx.admin, "RateClient2", 1);
    await pgx.admin.execute(
      sql`update organizations set parent_org_id = ${agency.org}::uuid where id = ${client.org}::uuid`,
    );
    for (const t of [agency, client]) {
      const w = await workflow(pgx.admin, t, `w-${t.org}`);
      template[t.org] = (await action(pgx.admin, t, w, `k-${t.org}`)).id;
    }
    const g = await agent(agency, "agency agent");
    // The agency's own action, done and not checked, with only the client's open verify job on it.
    await act(agency, g, { ver: "NOT_CHECKED" }, [
      { kind: "verify", status: "queued", at: at(-HOUR), org: client.org },
    ]);
    // A client action naming the agency's agent.
    await act(client, g, { ver: "VERIFIED" });
    const visible = await withOrg(pgx.app, agency.org, async (tx) => ({
      actions: Number((await queryRows<{ n: string }>(tx, sql`select count(*)::text as n from actions where agent_id = ${g}::uuid`))[0]?.n), // prettier-ignore
      jobs: Number((await queryRows<{ n: string }>(tx, sql`select count(*)::text as n from jobs where org_id = ${client.org}::uuid`))[0]?.n), // prettier-ignore
    }));
    expect(visible).toEqual({ actions: 2, jobs: 1 });
    expect((await read(agency.org, { agentId: g }))[0]).toMatchObject({
      proposed: 1,
      notChecked: 1,
      pending: 0,
      verified: 0,
    });
    // The client, for its part, never sees the agency's agents.
    expect((await read(client.org)).some((r) => r.agentId === g)).toBe(false);
  });

  it("a window that is reversed, empty, longer than 366 days or not a time is refused, never an empty answer", async () => {
    const day = 86_400_000;
    const bad: [Date, Date, string][] = [
      [UNTIL, UNTIL, "since"],
      [at(1), UNTIL, "since"],
      [new Date(UNTIL.getTime() - 366 * day - 1), UNTIL, "since"],
      [new Date(Number.NaN), UNTIL, "since"],
      [SINCE, new Date(Number.NaN), "until"],
    ];
    for (const [since, until, field] of bad) {
      const e = await read(a.org, { since, until }).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(VerifiedRateWindowError);
      expect((e as VerifiedRateWindowError).field).toBe(field);
    }
    await expect(read(a.org, { since: new Date(UNTIL.getTime() - 366 * day) })).resolves.toBeInstanceOf(Array); // prettier-ignore
  });
});
