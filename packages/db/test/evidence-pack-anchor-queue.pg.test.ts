// REAL POSTGRES: a day's anchor batch asks for the evidence-pack lists of every receipt with a leaf in it
// (ADR-034 §4.2). Leaves and events are written here as the tables' owner; the batch function's own path is
// in confirmation-anchor.pg.test.ts. Tenants A and B, a site each (anchor-leaf-fixtures).
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { type AnchorLeafWorld, anchorLeafWorld } from "./anchor-leaf-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres } from "./pg.js";

const BASE = "eip155:8453";

describePg("the evidence packs of an anchored day (real Postgres)", () => {
  let pgx: FreshPostgres;
  let x: AnchorLeafWorld;
  let seq = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    x = await anchorLeafWorld(pgx, "PackDay");
    // the events are written with the triggers off: the ones under test still run
    for (const t of ["receipt_anchor_events", "receipt_anchor_timestamp_events"])
      await x.q(`alter table ${t} enable always trigger evidence_packs_anchored`);
  });
  afterAll(async () => {
    await pgx.close();
  });
  beforeEach(() => x.raw((c) => c.query("delete from evidence_pack_sign_jobs")));

  const event = (batch: string, chain: string | null, state: string) =>
    x.raw((c) =>
      c.query(
        `insert into receipt_anchor_events (id, batch_id, chain, seq, state, evidence, attempt_id, made_by)
         values (gen_random_uuid(), $1, $2, $3, $4, $5, $6, 'worker')`,
        [batch, chain, ++seq, state, ["anchored", "expired", "failed"].includes(state) ? {} : null, ["built", "pending"].includes(state) ? null : randomUUID()], // prettier-ignore
      ),
    );
  /** The queued lists, as org, receipt and audience, in the order they were taken. */
  const queued = async () =>
    (await x.q<{ j: string }>("select concat_ws(' ', org_id, coalesce(action_id, verification_id), audience) as j from evidence_pack_sign_jobs where status = 'queued' order by created_at")).rows.map((r) => r.j); // prettier-ignore
  /** The receipts of the fixtures are open: this ends them, or opens them again. */
  const ended = (id: string, yes = true) =>
    x.raw(async (c) => {
      await c.query("update actions set sandbox = false, execution_status = $2 where id = $1", [id, yes ? "SUCCEEDED" : "NOT_STARTED"]); // prettier-ignore
      await c.query("update verifications set state = $2, verdict = $3, decided_at = $4 where id = $1", [id, yes ? "done" : "reading", yes ? "VERIFIED" : null, yes ? new Date() : null]); // prettier-ignore
    });
  const receipt = async (k: "A" | "B", batch: string, index: number) => {
    await ended(x.ten[k].action);
    const signature = await x.signReceipt(k, 2);
    await x.receiptLeaf({ org: x.ten[k].org, signature, action: x.ten[k].action, batch }, index);
  };
  const verification = async (k: "A" | "B", batch: string, index: number) => {
    const s = await x.signVerification(k, 2);
    await ended(s.verification);
    await x.verificationLeaf({ org: x.ten[k].org, signature: s.id, verification: s.verification, batch }, { leafIndex: index }); // prettier-ignore
    return s.verification;
  };
  const lists = (k: "A" | "B", id: string, ...more: string[]) =>
    ["private", "private_withheld", ...more].map((a) => `${x.ten[k].org} ${id} ${a}`);

  it("a built day queues the lists of each of its receipts once, in one order, in their own orgs", async () => {
    const [batch, other] = [await x.ownerBatch(), await x.ownerBatch()];
    await receipt("A", batch, 0);
    await receipt("A", batch, 1); // two versions of one receipt
    const mine = await verification("B", batch, 2);
    await receipt("B", other, 0); // another day's
    await event(batch, null, "built");
    const action = x.ten.A.action;
    const both = [{ id: action, l: lists("A", action) }, { id: mine, l: lists("B", mine) }].sort((a, b) => (a.id < b.id ? -1 : 1)); // prettier-ignore
    expect(await queued()).toEqual(both.flatMap((r) => r.l));
    // a change that finds them queued joins them
    await event(batch, BASE, "anchored");
    expect(await queued()).toHaveLength(4);
  });

  it("a leaf of a receipt that is not signed (open, a sandbox's) queues no list", async () => {
    const batch = await x.ownerBatch();
    await receipt("A", batch, 0);
    await receipt("B", batch, 1);
    const [mine, theirs] = [await verification("A", batch, 2), await verification("B", batch, 3)];
    await ended(x.ten.A.action, false);
    await ended(theirs, false);
    await event(batch, null, "built");
    const all = [...lists("A", mine), ...lists("B", x.ten.B.action)];
    expect((await queued()).sort()).toEqual(all.sort());
    await x.raw((c) => c.query("update actions set sandbox = true where id = $1", [x.ten.B.action])); // prettier-ignore
    await x.raw((c) => c.query("delete from evidence_pack_sign_jobs"));
    await event(batch, BASE, "anchored");
    expect(await queued()).toEqual(lists("A", mine));
  });

  it("a list that waits is not taken while the day's change is open, and then goes at once", async () => {
    const batch = await x.ownerBatch();
    await receipt("A", batch, 0);
    await event(batch, null, "built");
    const claim = () => x.q("select receipt_id from claim_evidence_pack_sign_job(100, 60)");
    // one is due now; the other was given back for an hour
    await x.raw((r) => r.query("update evidence_pack_sign_jobs set run_after = now() + interval '1 hour' where audience = 'private_withheld'")); // prettier-ignore
    const c = await pgx.adminPool.connect();
    try {
      await c.query("begin");
      await c.query("set local session_replication_role = replica");
      await c.query(
        `insert into receipt_anchor_events (id, batch_id, chain, seq, state, evidence, attempt_id, made_by)
         values (gen_random_uuid(), $1, $2, $3, 'anchored', '{}', $4, 'worker')`,
        [batch, BASE, ++seq, randomUUID()],
      );
      // a worker that took one now would sign the list from before the change, with no job left for it
      expect((await claim()).rows).toEqual([]);
      await c.query("commit");
    } finally {
      await c.query("rollback");
      c.release();
    }
    expect((await claim()).rows).toHaveLength(2);
  });

  it("a day beside a writer that holds one of its receipts waits for it, and neither deadlocks", async () => {
    const action = x.ten.A.action;
    const c = await pgx.adminPool.connect();
    try {
      for (const [table, org, kind] of [
        ["actions", x.ten.A.org, "action"],
        ["verifications", x.ten.B.org, "verification"],
      ] as const) {
        const batch = await x.ownerBatch();
        await receipt("A", batch, 0);
        const mine = await verification("B", batch, 1);
        const id = kind === "action" ? action : mine;
        const of = (k: string) => (k === kind ? id : null);
        // otherwise neither queues anything, and there is nothing to deadlock on
        expect((await x.q("select evidence_pack_signable($1, $2) as s", [of("action"), of("verification")])).rows).toEqual([{ s: true }]); // prettier-ignore
        await x.raw((r) => r.query("delete from evidence_pack_sign_jobs"));
        // as record_receipt_signature: the receipt's row, then its lists
        await c.query("begin");
        await c.query(`select 1 from ${table} where id = $1 for update`, [id]);
        // with every trigger on, the reference checks among them
        const day = x.q(
          `insert into receipt_anchor_events (id, batch_id, chain, seq, state, evidence, attempt_id, made_by)
           values (gen_random_uuid(), $1, null, 1, 'built', null, null, 'worker')`,
          [batch],
        );
        day.catch(() => undefined);
        for (let i = 0; ; i++) {
          const n = await x.q("select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'"); // prettier-ignore
          if (n.rows.length === 1) break;
          if (i > 200) throw new Error("the day does not wait");
          await new Promise((r) => setTimeout(r, 10));
        }
        await c.query("select queue_evidence_packs($1, $2, $3)", [org, of("action"), of("verification")]); // prettier-ignore
        await c.query("commit");
        await day;
        expect(await queued()).toHaveLength(4);
      }
    } finally {
      await c.query("rollback");
      c.release();
    }
  });

  it("a confirmation's leaf queues the receipt it confirms, though that has no leaf that day", async () => {
    const batch = await x.ownerBatch();
    const s = await x.signVerification("B", 2);
    const [id, signature] = [randomUUID(), randomUUID()];
    await x.raw(async (c) => {
      await c.query(
        `insert into receipt_confirmations (id, org_id, verification_id, receipt_version, receipt_payload_sha256, party, user_id, confirmed_at)
         select $1, $2, $3, 1, sha256('r'), 'agency', u.id, now() from users u where u.org_id = $2 and u.person_id = $4`,
        [id, x.ten.B.org, s.verification, x.ten.B.person],
      );
      await c.query(
        `insert into confirmation_signatures (id, org_id, confirmation_id, kid, payload, payload_sha256, signature, signed_at)
         values ($1, $2, $3, $4, '{}', sha256('{}'), $5, now())`,
        [signature, x.ten.B.org, id, x.kid, randomBytes(64)],
      );
      await c.query(
        `insert into confirmation_anchor_leaves (id, org_id, confirmation_signature_id, confirmation_id, batch_id, leaf_index, leaf_hash, salt, path)
         values (gen_random_uuid(), $1, $2, $3, $4, 0, $5, $5, $6)`,
        [x.ten.B.org, signature, id, batch, randomBytes(32), randomBytes(128)],
      );
    });
    await ended(s.verification);
    await event(batch, null, "built");
    expect(await queued()).toEqual(lists("B", s.verification));
  });

  it("the public list too while the receipt is public; the states a reader is not told of queue nothing", async () => {
    const batch = await x.ownerBatch();
    await receipt("A", batch, 0);
    await receipt("B", batch, 1);
    const publish = (shown: boolean) =>
      x.raw((c) =>
        c.query(
          `insert into receipt_publications (id, org_id, action_id, public, public_id, actor_user_id)
           select gen_random_uuid(), $1, $2, $3, $4, u.id from users u where u.org_id = $1 and u.person_id = $5`,
          [x.ten.A.org, x.ten.A.action, shown, shown ? randomBytes(16).toString("base64url") : null, x.ten.A.person], // prettier-ignore
        ),
      );
    await publish(true);
    for (const state of ["pending", "sent", "expired", "failed"]) await event(batch, BASE, state);
    expect(await queued()).toEqual([]);
    await event(batch, BASE, "unknown");
    const all = await queued();
    expect(all.filter((l) => l.startsWith(x.ten.A.org))).toEqual(lists("A", x.ten.A.action, "public")); // prettier-ignore
    expect(all.filter((l) => l.startsWith(x.ten.B.org))).toEqual(lists("B", x.ten.B.action));
    await x.raw((c) => c.query("delete from evidence_pack_sign_jobs"));
    await publish(false);
    await event(batch, BASE, "anchored");
    expect(await queued()).toHaveLength(4);
  });

  it("only a change of what a reader is told queues them: out of unknown too, and nothing twice", async () => {
    const batch = await x.ownerBatch();
    await receipt("A", batch, 0);
    const mine = lists("A", x.ten.A.action);
    for (const [state, l] of [
      ["pending", []],
      ["sent", []],
      ["unknown", mine],
      ["unknown", []],
      ["sent", mine], // sent again by hand: pending once more
      ["failed", []],
      ["unknown", mine],
      ["failed", mine],
      ["anchored", mine],
    ] as const) {
      await event(batch, BASE, state);
      expect([state, await queued()]).toEqual([state, l]);
      await x.raw((c) => c.query("delete from evidence_pack_sign_jobs"));
    }
    // a chain's own past decides, not the other chain's or another day's
    await event(batch, "eip155:84532", "pending");
    await event(await x.ownerBatch(), BASE, "unknown");
    await event(batch, "eip155:84532", "sent");
    expect(await queued()).toEqual([]);
  });

  it("a day's timestamp queues them when its state changes, not at each attempt; nobody calls the function", async () => {
    const batch = await x.ownerBatch();
    await receipt("A", batch, 0);
    const mine = lists("A", x.ten.A.action);
    // another day's stamp says nothing of this one
    await x.raw(async (c) => c.query("insert into receipt_anchor_timestamp_events (id, batch_id, seq, state, attempt, made_by) values (gen_random_uuid(), $1, 1, 'failed', 1, 'worker')", [await x.ownerBatch()])); // prettier-ignore
    // pending is what the job itself reads as, from the build on
    for (const [n, [state, l]] of (
      [
        ["pending", []],
        ["pending", []],
        ["failed", mine],
        ["pending", mine],
        ["pending", []],
        ["stamped", mine],
      ] as const
    ).entries()) {
      await x.raw((c) => c.query("insert into receipt_anchor_timestamp_events (id, batch_id, seq, state, attempt, made_by) values (gen_random_uuid(), $1, $2, $3, 1, 'worker')", [batch, n + 2, state])); // prettier-ignore
      expect([n, await queued()]).toEqual([n, l]);
      await x.raw((c) => c.query("delete from evidence_pack_sign_jobs"));
    }
    const { rows } = await x.q("select r from unnest(array['levyrail_app', 'levyrail_auth', 'levyrail_ops', 'levyrail_worker', 'public']) r where has_function_privilege(r, 'evidence_packs_anchored()', 'EXECUTE')"); // prettier-ignore
    expect(rows).toEqual([]);
    await expectDbError(x.q("select evidence_packs_anchored()"), /trigger/);
  });
});
