// REAL POSTGRES: when an evidence pack's lists are queued to be built (ADR-034 §4.2). Two agencies with a
// client org each. Every covered change queues in its own transaction; a change never slips between a
// claim and a build; one live claim per receipt and audience; a request reaches its own org only.
import { randomUUID } from "node:crypto";
import { type SQL, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { withOrg } from "../src/index.js";
import { type Client, confirmationWorld } from "./confirmation-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

describePg("the queue of the evidence packs (real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: Awaited<ReturnType<typeof confirmationWorld>>;
  const TABLES = ["receipt_signatures", "verification_signatures", "receipt_confirmations", "confirmation_signatures", "receipt_publications"]; // prettier-ignore
  beforeAll(async () => {
    pgx = await freshPostgres();
    w = await confirmationWorld(pgx, "Eq");
    // the fixtures write some rows with the triggers off: the ones under test still run
    for (const t of TABLES)
      await pgx.admin.execute(
        sql.raw(`alter table ${t} enable always trigger evidence_pack_changed`),
      );
  });
  afterAll(async () => {
    await pgx.close();
  });

  const jobs = async (receipt: string) =>
    (
      await queryRows<{ j: string }>(
        pgx.admin,
        sql`select audience || ' ' || status as j from evidence_pack_sign_jobs
             where ${receipt}::uuid in (action_id, verification_id) order by created_at, id`,
      )
    ).map((r) => r.j);
  type Job = { job: string; token: string; audience: string; kind: string; receipt: string; org: string }; // prettier-ignore
  /** `n` workers claim what is due at once; the jobs of `receipt`, by worker: the others are put off meanwhile. */
  const claimAtOnce = async (receipt: string, n: number, lease = 60): Promise<Job[][]> => {
    const others = (by: SQL) =>
      w.raw(sql`update evidence_pack_sign_jobs set run_after = run_after + ${by}
                 where ${receipt}::uuid is distinct from coalesce(action_id, verification_id)`);
    const one = async () =>
      queryRows<Job>(
        pgx.worker,
        sql`select job_id as job, claim_token as token, audience, receipt_kind as kind, receipt_id as receipt, org_id as org
              from claim_evidence_pack_sign_job(100, ${lease})`,
      );
    // once for all of them: side by side, these updates of the same rows can deadlock
    await others(sql`interval '7 days'`);
    const got = await Promise.all(Array.from({ length: n }, one));
    await others(sql`interval '-7 days'`);
    return got.map((g) => g.sort((a, b) => (a.audience < b.audience ? -1 : 1)));
  };
  const claim = async (receipt: string, lease = 60): Promise<Job[]> =>
    (await claimAtOnce(receipt, 1, lease)).flat();
  const release = async (j: Job, s = 60) =>
    (
      await queryRows<{ r: boolean }>(
        pgx.worker,
        sql`select release_evidence_pack_sign_job(${j.job}::uuid, ${j.token}::uuid, ${s}::integer) as r`,
      )
    )[0]?.r;
  const request = async (org: string, kind: string, receipt: string) =>
    (
      await withOrg(pgx.app, org, (tx) =>
        queryRows<{ r: boolean }>(
          tx,
          sql`select request_evidence_pack(${kind}, ${receipt}::uuid) as r`,
        ),
      )
    )[0]?.r;
  const publish = async (c: Client, action: string, on: boolean) =>
    w.raw(sql`insert into receipt_publications (id, org_id, action_id, public, public_id, actor_user_id)
              values (gen_random_uuid(), ${c.org}::uuid, ${action}::uuid, ${on},
                      ${on ? "A".repeat(4) + randomUUID().replaceAll("-", "").slice(0, 17) + "A" : null},
                      ${await w.person(c, "owner")}::uuid)`);
  const clear = (receipt: string) =>
    w.raw(
      sql`delete from evidence_pack_sign_jobs where ${receipt}::uuid in (action_id, verification_id)`,
    );
  const two = ["private queued", "private_withheld queued"];
  const three = [...two, "public queued"];

  it("each covered change queues the lists of its receipt, in its transaction and its org", async () => {
    const [A, B] = await w.clients();
    for (const t of [A, B]) {
      const x = await w.action(t);
      const v = await w.verification(t);
      for (const [receipt, kind] of [
        [x, "action"],
        [v, "verification"],
      ] as const) {
        expect(await jobs(receipt)).toEqual(two);
        expect(await claim(receipt)).toMatchObject(
          ["private", "private_withheld"].map((audience) => ({ audience, kind, receipt, org: t.org })), // prettier-ignore
        );
        await clear(receipt);
        // a signed confirmation of it
        await w.raw(sql`with c as (
            insert into receipt_confirmations (id, org_id, action_id, verification_id, receipt_version,
              receipt_payload_sha256, party, user_id, confirmed_at)
            values (gen_random_uuid(), ${t.org}::uuid, ${kind === "action" ? x : null}::uuid, ${kind === "action" ? null : v}::uuid,
              1, sha256('x'), 'agency', ${await w.agent(t)}::uuid, now()) returning id)
          select 1 from c`);
        // at once, before it is signed: the PDF shows its state
        expect(await jobs(receipt)).toEqual(two);
        await clear(receipt);
        await w.raw(sql`insert into confirmation_signatures (id, org_id, confirmation_id, kid, payload, payload_sha256, signature)
          select gen_random_uuid(), c.org_id, c.id, ${w.kid}, '{}', sha256('{}'), decode(repeat('22', 64), 'hex')
            from receipt_confirmations c where ${receipt}::uuid in (c.action_id, c.verification_id)`);
        expect(await jobs(receipt)).toEqual(two);
      }
    }
    const x = await w.action(A);
    await clear(x);
    await expect(
      pgx.admin.transaction(async (tx) => {
        await tx.execute(sql`select queue_evidence_packs(${A.org}::uuid, ${x}::uuid, null)`);
        throw new Error("rolled back");
      }),
    ).rejects.toThrow("rolled back");
    expect(await jobs(x)).toEqual([]);
  });

  it("the public list is built while the receipt is public; a withdrawal rebuilds the private ones", async () => {
    const [A] = await w.clients();
    const x = await w.action(A);
    await clear(x);
    await publish(A, x, true);
    expect(await jobs(x)).toEqual(three);
    await clear(x);
    await w.signAction(A, x, 2);
    expect(await jobs(x)).toEqual(three);
    await clear(x);
    await publish(A, x, false);
    expect(await jobs(x)).toEqual(two);
    await clear(x);
    await publish(A, x, true);
    expect(await jobs(x)).toEqual(three);
  });

  it("a request beside a writer that holds the receipt waits for it, and neither deadlocks", async () => {
    const [A] = await w.clients();
    for (const [kind, table] of [
      ["action", sql`actions`],
      ["verification", sql`verifications`],
    ] as const) {
      const x = await w[kind](A);
      await clear(x);
      const id = (k: string) => (k === kind ? x : null);
      let asked: Promise<boolean | undefined> | undefined;
      // as record_receipt_signature and set_receipt_publication: the receipt's row, then the queue
      await pgx.admin.transaction(async (tx) => {
        await tx.execute(sql`select 1 from ${table} where id = ${x}::uuid for update`);
        asked = request(A.org, kind, x);
        asked.catch(() => undefined);
        for (let i = 0; ; i++) {
          const [n] = await queryRows<{ n: number }>(
            pgx.admin,
            sql`select count(*)::int as n from pg_stat_activity
                 where datname = current_database() and wait_event_type = 'Lock'`,
          );
          if (n?.n === 1) break;
          if (i > 200) throw new Error("the request does not wait");
          await new Promise((r) => setTimeout(r, 10));
        }
        await tx.execute(
          sql`select queue_evidence_packs(${A.org}::uuid, ${id("action")}::uuid, ${id("verification")}::uuid)`,
        );
      });
      expect(await asked).toBe(true);
      expect(await jobs(x)).toEqual(two);
    }
  });

  it("a job that a change has joined is not claimed until the change commits", async () => {
    const [A] = await w.clients();
    const x = await w.action(A);
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`select queue_evidence_packs(${A.org}::uuid, ${x}::uuid, null)`);
      expect(await claim(x)).toEqual([]);
    });
    expect(await jobs(x)).toEqual(two);
    expect(await claim(x)).toHaveLength(2);
  });

  it("a change during a build waits its turn: one live claim per receipt and audience", async () => {
    const [A] = await w.clients();
    const x = await w.action(A);
    const [first] = await claim(x);
    if (first === undefined) throw new Error("nothing claimed");
    await w.signAction(A, x, 2);
    expect((await jobs(x)).sort()).toEqual(
      [...two, "private claimed", "private_withheld claimed"].sort(),
    );
    expect(await claim(x)).toEqual([]);
    // the claim that ran out is taken again, and the queued one still waits
    await w.raw(
      sql`update evidence_pack_sign_jobs set lease_until = now() - interval '1 second' where id = ${first.job}::uuid`,
    );
    const [again, ...rest] = await claim(x);
    expect([again?.job, rest]).toEqual([first.job, []]);
    expect(again?.token).not.toBe(first.token);
    // given back while another waits: that one covers it
    expect(await release(first)).toBe(false);
    if (again === undefined) throw new Error("nothing claimed");
    await expectDbError(release(again, 0), /retry 1-3600/);
    expect(await release(again)).toBe(true);
    expect((await jobs(x)).filter((j) => j.startsWith("private "))).toEqual([
      "private cancelled",
      "private queued",
    ]);
    // given back with none waiting: it waits itself
    const [next] = await claim(x);
    expect(next?.audience).toBe("private");
    if (next === undefined) throw new Error("nothing claimed");
    const lease = (by: SQL) =>
      w.raw(
        sql`update evidence_pack_sign_jobs set lease_until = now() + ${by} where id = ${next.job}::uuid`,
      );
    await lease(sql`interval '-1 second'`);
    expect(await release(next)).toBe(false); // a lease that ran out gives nothing back
    await lease(sql`interval '1 minute'`);
    expect(await release(next)).toBe(true);
    expect(await claim(x)).toEqual([]);
    expect(await jobs(x)).toContain("private queued");
  });

  it("a job that waits for a build does not take the place of another in a small claim", async () => {
    const [A, B] = await w.clients();
    const [x, y] = [await w.action(A), await w.action(B)];
    expect(await claim(x)).toHaveLength(2);
    await w.signAction(A, x, 2);
    await w.raw(sql`update evidence_pack_sign_jobs set run_after = now() + interval '7 days'
                     where coalesce(action_id, verification_id) not in (${x}::uuid, ${y}::uuid)`);
    await w.raw(sql`update evidence_pack_sign_jobs set run_after = now() - interval '1 hour' where action_id = ${x}::uuid`); // prettier-ignore
    const got = await queryRows<{ receipt: string }>(
      pgx.worker,
      sql`select receipt_id as receipt from claim_evidence_pack_sign_job(1, 60)`,
    );
    expect(got).toEqual([{ receipt: y }]);
  });

  it("two workers at once never both hold a receipt and audience", async () => {
    const [A] = await w.clients();
    const x = await w.action(A);
    const [held] = await claim(x);
    await w.signAction(A, x, 2);
    await w.raw(
      sql`update evidence_pack_sign_jobs set lease_until = now() - interval '1 second' where id = ${held?.job ?? ""}::uuid`,
    );
    // one takes the lapsed claim and has not committed; the other sees the queued job
    const got = await claimAtOnce(x, 3);
    const live = got.flat().filter((j) => j.audience === "private");
    expect(live).toHaveLength(1);
  });

  it("a request reaches a receipt of exactly the session's org, once a minute after a signed list", async () => {
    const [A, B] = await w.clients();
    const [x, v] = [await w.action(A), await w.verification(A)];
    await clear(x);
    await clear(v);
    for (const org of [B.org, B.agency, A.agency])
      for (const [kind, id] of [
        ["action", x],
        ["verification", v],
      ] as const)
        // prettier-ignore
        expect(await request(org, kind, id)).toBe(false);
    expect(await request(A.org, "verification", x)).toBe(false);
    expect(await request(A.org, "action", v)).toBe(false);
    await expectDbError(request(A.org, "other", x), /an action's or a verification's/);
    expect([...(await jobs(x)), ...(await jobs(v))]).toEqual([]);
    expect(await request(A.org, "action", x)).toBe(true);
    expect(await request(A.org, "action", x)).toBe(true);
    expect(await request(A.org, "verification", v)).toBe(true);
    expect([await jobs(x), await jobs(v)]).toEqual([two, two]);
    const pack = (at: SQL) =>
      w.raw(sql`insert into evidence_packs (id, org_id, action_id, audience, manifest, kid, payload, payload_sha256, signature, signed_at)
                values (gen_random_uuid(), ${A.org}::uuid, ${x}::uuid, 'private', '{}', ${w.kid}, '{}', sha256('{}'),
                        decode(repeat('22', 64), 'hex'), ${at})`);
    await pack(sql`now() - interval '2 minutes'`);
    expect(await request(A.org, "action", x)).toBe(true);
    await pack(sql`now()`);
    expect(await request(A.org, "action", x)).toBe(false);
    expect(await request(A.org, "verification", v)).toBe(true);
  });

  it("the lists of a sandbox action, an open one or an undecided verification are never queued: not by a change, not by a download (ADR-018a §2.5)", async () => {
    const states = [
      ["SUCCEEDED", false, true],
      ["FAILED", false, true],
      ["UNKNOWN", false, true],
      ["SUCCEEDED", true, false],
      ["NOT_STARTED", false, false],
      ["DISPATCHING", false, false],
    ] as const;
    for (const t of await w.clients())
      for (const [status, sandbox, queued] of states) {
        const x = await w.action(t);
        await clear(x);
        await w.raw(sql`update actions set sandbox = ${sandbox}, execution_status = ${status}, verification_status = 'NOT_CHECKED',
                          closed_at = ${queued || sandbox ? sql`closed_at` : null} where id = ${x}::uuid`);
        await w.raw(sql`insert into receipt_confirmations (id, org_id, action_id, receipt_version,
            receipt_payload_sha256, party, user_id, confirmed_at)
          values (gen_random_uuid(), ${t.org}::uuid, ${x}::uuid, 1, sha256('x'), 'agency', ${await w.agent(t)}::uuid, now())`);
        const want = queued ? two : [];
        expect([status, await jobs(x), await request(t.org, "action", x), await jobs(x)]).toEqual([status, want, queued, want]); // prettier-ignore
      }
    for (const t of await w.clients()) {
      const { id: reading } = await w.create(t);
      expect([await request(t.org, "verification", reading), await jobs(reading)]).toEqual([
        false,
        [],
      ]);
      const done = await w.verification(t, "VERIFIED", false);
      expect([await request(t.org, "verification", done), await jobs(done)]).toEqual([true, two]);
    }
  });

  const pending = async (org: string, kind: string, receipt: string, audience = "private") =>
    (
      await withOrg(pgx.app, org, (tx) =>
        queryRows<{ r: boolean }>(
          tx,
          sql`select evidence_pack_pending(${kind}, ${receipt}::uuid, ${audience}) as r`,
        ),
      )
    )[0]?.r;
  const waits = async (receipt: string) =>
    (
      await queryRows<{ s: number }>(
        pgx.admin,
        sql`select extract(epoch from run_after - now())::int as s from evidence_pack_sign_jobs
             where ${receipt}::uuid in (action_id, verification_id) and status = 'queued'`,
      )
    ).map((r) => r.s);

  it("a list reads pending from the change to the end of its job, for its own org and audience only", async () => {
    const [A, B] = await w.clients();
    const x = await w.action(A);
    expect([await pending(A.org, "action", x), await pending(A.org, "action", x, "public")]).toEqual([true, false]); // prettier-ignore
    expect([await pending(B.org, "action", x), await pending(A.agency, "action", x)]).toEqual([false, false]); // prettier-ignore
    expect(await pending(A.org, "verification", x)).toBe(false);
    const got = await claim(x);
    expect(await pending(A.org, "action", x)).toBe(true); // claimed
    for (const j of got)
      await w.raw(sql`update evidence_pack_sign_jobs set status = 'done', lease_until = null, claim_token = null where id = ${j.job}::uuid`); // prettier-ignore
    expect(await pending(A.org, "action", x)).toBe(false);
    await publish(A, x, true);
    await clear(x);
    await publish(A, x, false); // only the PDF's QR changes
    expect(await pending(A.org, "action", x)).toBe(true);
  });

  it("a download never shortens a job's wait; a change does", async () => {
    const [A] = await w.clients();
    const x = await w.action(A);
    for (const j of await claim(x)) expect(await release(j, 3600)).toBe(true);
    expect(await request(A.org, "action", x)).toBe(true);
    for (const s of await waits(x)) expect(s).toBeGreaterThan(3500);
    await w.signAction(A, x, 2);
    for (const s of await waits(x)) expect(s).toBeLessThanOrEqual(0);
    expect(await waits(x)).toHaveLength(2);
  });

  it("a list whose build was given up reads pending until a later job ends, for its org, kind and audience only", async () => {
    const [A, B] = await w.clients();
    const end = async (js: Job[], status: "done" | "cancelled" = "done") => {
      for (const j of js)
        await w.raw(sql`update evidence_pack_sign_jobs set status = ${status}, lease_until = null, claim_token = null
                         where id = ${j.job}::uuid`);
    };
    const mine = (js: Job[]) => js.find((j) => j.audience === "private")?.job ?? "";
    for (const [t, other] of [
      [A, B],
      [B, A],
    ] as const)
      for (const kind of ["action", "verification"] as const) {
        const make = (c: Client) => (kind === "action" ? w.action(c) : w.verification(c));
        const [x, y] = [await make(t), await make(other)];
        for (const r of [x, y]) {
          await clear(r);
          expect(await request(r === x ? t.org : other.org, kind, r)).toBe(true);
          await end(await claim(r));
        }
        expect(await pending(t.org, kind, x)).toBe(false);
        const again = (r: string) =>
          kind === "action"
            ? w.raw(sql`select queue_evidence_packs(${t.org}::uuid, ${r}::uuid, null)`)
            : w.raw(sql`select queue_evidence_packs(${t.org}::uuid, null, ${r}::uuid)`);
        await again(x);
        const got = await claim(x);
        await end(got.filter((j) => j.audience !== "private"));
        await w.raw(sql`update evidence_pack_sign_jobs set lease_until = now() - interval '1 second', lapses = 9, claims = 12
                         where id = ${mine(got)}::uuid`);
        expect(await claim(x)).toEqual([]);
        // given up: the list from before the change is not current
        expect(await pending(t.org, kind, x)).toBe(true);
        expect(await pending(t.org, kind, x, "private_withheld")).toBe(false);
        expect(await pending(t.org, kind === "action" ? "verification" : "action", x)).toBe(false);
        expect(await pending(other.org, kind, x)).toBe(false);
        expect(await pending(other.org, kind, y)).toBe(false);
        // the download's request queues the next job; once that one is done, the list is current again
        expect(await request(t.org, kind, x)).toBe(true);
        const next = await claim(x);
        expect(await pending(t.org, kind, x)).toBe(true);
        await end(next);
        expect(await pending(t.org, kind, x)).toBe(false);
        // given up once more; then a job that ends without a list, after nine lapses, leaves nothing pending
        await again(x);
        const lapsed = await claim(x);
        await w.raw(
          sql`update evidence_pack_sign_jobs set lapses = 10, claims = 10 where id = ${mine(lapsed)}::uuid`,
        );
        await end(lapsed, "cancelled");
        expect(await pending(t.org, kind, x)).toBe(true);
        await again(x);
        const nine = await claim(x);
        await w.raw(
          sql`update evidence_pack_sign_jobs set lapses = 9, claims = 9 where id = ${mine(nine)}::uuid`,
        );
        await end(nine, "cancelled");
        expect(await pending(t.org, kind, x)).toBe(false);
      }
  });

  it("a job of an erased org, or one that lapsed ten times, ends and is not handed out", async () => {
    const [A, B] = await w.clients();
    const [x, y] = [await w.action(A), await w.action(B)];
    await w.markErased(A.org);
    expect(await request(A.org, "action", x)).toBe(false);
    expect(await claim(x)).toEqual([]);
    expect(await jobs(x)).toEqual(["private cancelled", "private_withheld cancelled"]);
    const [j] = await claim(y);
    await w.raw(sql`update evidence_pack_sign_jobs set lease_until = now() - interval '1 second', lapses = 9, claims = 12
                     where id = ${j?.job ?? ""}::uuid`);
    expect(await claim(y)).toEqual([]);
    expect((await jobs(y)).sort()).toEqual(["private cancelled", "private_withheld claimed"]);
    for (const [limit, lease] of [
      [0, 60],
      [101, 60],
      [1, 0],
      [1, 601],
    ] as const)
      // prettier-ignore
      await expectDbError(
        queryRows(pgx.worker, sql`select claim_evidence_pack_sign_job(${limit}::integer, ${lease}::integer)`), // prettier-ignore
        /limit 1-100, lease 1-600/,
      );
  });
});
