// REAL POSTGRES: the anchors[] of a receipt, a verification and its confirmations (ADR-023 §4.1, ADR-035
// §3.4), read as the API role. Batches, events and timestamps are written here as the tables' owner. Tenants
// A and B, a site each (anchor-leaf-fixtures).
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { ReceiptAnchors } from "@levyrail/contracts/api";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { anchorEntries, type AnchorsOf, verificationSignature, withOrg } from "../src/index.js";
import { type AnchorLeafWorld, anchorLeafWorld } from "./anchor-leaf-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

const BASE = "eip155:8453";
const SOLANA = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const evidence = (block: number) => ({ block, block_time: "2026-12-17T00:16:04Z", read_at: "2026-12-17T00:20:00Z" }); // prettier-ignore
type K = "A" | "B";

describePg("the anchor entries of a receipt (real Postgres)", () => {
  let pgx: FreshPostgres;
  let x: AnchorLeafWorld;
  let seq = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    x = await anchorLeafWorld(pgx, "Entries");
    expect(x.ten.A.site).not.toBe(x.ten.B.site);
  });
  afterAll(async () => {
    await pgx.close();
  });
  beforeEach(async () => {
    await x.raw(async (c) => {
      for (const t of [
        "receipt_anchor_timestamp_events",
        "receipt_anchor_timestamps",
        "confirmation_anchor_leaves",
        "confirmation_signatures",
        "receipt_confirmations",
      ])
        // prettier-ignore
        await c.query(`delete from ${t}`);
    });
    await x.clear();
    seq = 0;
  });

  const read = (k: K, of: AnchorsOf) => withOrg(pgx.app, x.ten[k].org, (tx) => anchorEntries(tx, of)); // prettier-ignore
  const action = (k: K): AnchorsOf => ({ kind: "action", receiptId: x.ten[k].action });
  /** An event of `chain`; one that names an attempt gets one, whose tx id is returned. */
  const event = async (
    batch: string,
    chain: string,
    state: string,
    reason: string | null = null,
  ) => {
    // prettier-ignore
    seq++;
    const [attempt, tx] = [randomUUID(), `0x${randomBytes(32).toString("hex")}`];
    await x.raw(async (c) => {
      if (state !== "pending")
        await c.query(
          `insert into receipt_anchor_attempts (id, batch_id, chain, attempt, from_address, raw_tx, tx_id, nonce, made_by)
         values ($1, $2, $3, $4::integer, $5, '\\x01', $6, $4::integer, 'worker')`,
          [attempt, batch, chain, seq, `0x${"a".repeat(40)}`, tx],
        );
      await c.query(
        `insert into receipt_anchor_events (id, batch_id, chain, seq, state, reason, attempt_id, evidence, made_by)
         values (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7, 'worker')`,
        [batch, chain, seq, state, reason, state === "pending" ? null : attempt, ["anchored", "expired"].includes(state) || (state === "failed" && reason === null) ? evidence(46_000_000) : null], // prettier-ignore
      );
    });
    return tx;
  };
  /** `k`'s confirmation of its action or of `verification`, signed and in `batch`. */
  const confirm = async (
    k: K,
    batch: string,
    index: number,
    verification: string | null = null,
  ) => {
    // prettier-ignore
    const [id, signature] = [randomUUID(), randomUUID()];
    const t = x.ten[k];
    await x.raw(async (c) => {
      await c.query(
        `insert into receipt_confirmations (id, org_id, action_id, verification_id, receipt_version, receipt_payload_sha256, party, user_id, confirmed_at)
         select $1, $2, $3, $4, 1, sha256('r'), 'agency', u.id, now() from users u where u.org_id = $2 and u.person_id = $5`,
        [id, t.org, verification === null ? t.action : null, verification, t.person],
      );
      await c.query(
        `insert into confirmation_signatures (id, org_id, confirmation_id, kid, payload, payload_sha256, signature, signed_at)
         values ($1, $2, $3, $4, '{}', sha256('{}'), $5, $6)`,
        [signature, t.org, id, x.kid, randomBytes(64), new Date(x.midnight.getTime() - 86_400_000)],
      );
    });
    await x.q(
      `insert into confirmation_anchor_leaves (id, org_id, confirmation_signature_id, confirmation_id, batch_id, leaf_index, leaf_hash, salt, path)
       values (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7, $8)`,
      [t.org, signature, id, batch, index, randomBytes(32), randomBytes(32), randomBytes(128)],
    );
    return id;
  };
  const receipt = async (k: K, batch: string, index: number) => {
    const signature = await x.signReceipt(k, 2);
    await x.receiptLeaf({ org: x.ten[k].org, signature, action: x.ten[k].action, batch }, index);
    return signature;
  };

  it("gives a receipt's own signatures, newest version first, and its confirmations, of its org only", async () => {
    const [one, two] = [await x.ownerBatch(), await x.ownerBatch()];
    for (const b of [one, two]) await event(b, BASE, "pending");
    await receipt("A", one, 4);
    await receipt("A", two, 5);
    await receipt("B", one, 6);
    const c = await confirm("A", two, 7);
    await confirm("B", two, 8);
    const got = await read("A", action("A"));
    expect(ReceiptAnchors.parse(got.receipt)).toEqual(got.receipt);
    const [newer, older] = got.receipt;
    expect(got.receipt.map((e) => e.leaf_index)).toEqual([5, 4]);
    expect(newer).toMatchObject({
      schema: "levyrail.receipt_anchor.v1",
      kid: x.kid,
      tree_size: 16,
    });
    const { rows } = await x.q<{ v: number; salt: Buffer; path: Buffer; root: Buffer; period: string }>(
      `select s.receipt_version as v, l.salt, l.path, b.root, b.period::text as period from receipt_anchor_leaves l
         join receipt_signatures s on s.id = l.signature_id join receipt_anchor_batches b on b.id = l.batch_id
        where l.org_id = $1 order by s.receipt_version`,
      [x.ten.A.org],
    ); // prettier-ignore
    const [row] = rows;
    expect(row).toBeDefined();
    expect([older?.schema === "levyrail.receipt_anchor.v1" && older.receipt_version, older?.salt, older?.path.join(""), older?.root, older?.period]) // prettier-ignore
      .toEqual([row?.v, row?.salt.toString("hex"), row?.path.toString("hex"), row?.root.toString("hex"), row?.period]); // prettier-ignore
    expect(got.confirmations.map((e) => [e.schema, e.confirmation_id, e.leaf_index])).toEqual([["levyrail.confirmation_anchor.v1", c, 7]]); // prettier-ignore
    expect(got.confirmations[0]).not.toHaveProperty("receipt_version");
    // each day once, oldest first, with the root as bytes
    expect(got.days.map((d) => [d.period, Buffer.from(d.root).toString("hex"), d.token])).toEqual([[older?.period, older?.root, null], [newer?.period, newer?.root, null]]); // prettier-ignore
    // the other org reads nothing of it, and neither does no org
    const none = { receipt: [], confirmations: [], days: [] };
    expect(await read("B", action("A"))).toEqual(none);
    expect(await anchorEntries(pgx.app, action("A"))).toEqual(none);
    expect((await read("B", action("B"))).receipt.map((e) => e.leaf_index)).toEqual([6]);
  });

  it("a verification's entry is labelled by its key alone; its confirmations are its own", async () => {
    const b = await x.ownerBatch();
    await event(b, BASE, "pending");
    const s = await x.signVerification("A", 2);
    await x.verificationLeaf({ org: x.ten.A.org, signature: s.id, verification: s.verification, batch: b }, { leafIndex: 2 }); // prettier-ignore
    const c = await confirm("A", b, 3, s.verification);
    await confirm("A", b, 4); // the action's
    const got = await read("A", { kind: "verification", receiptId: s.verification, forPack: true });
    expect(got.receipt.map((e) => Object.keys(e))).toEqual([["schema", "kid", "period", "tree_size", "leaf_index", "salt", "path", "root", "chains"]]); // prettier-ignore
    expect(got.receipt[0]?.schema).toBe("levyrail.verification_anchor.v1");
    expect(got.confirmations.map((e) => e.confirmation_id)).toEqual([c]);
    expect(await read("B", { kind: "verification", receiptId: s.verification, forPack: true })).toMatchObject({ receipt: [], confirmations: [] }); // prettier-ignore
  });

  it("a verification signed again under a second key: a pack gets both entries, the API that of the key it serves", async () => {
    const [one, two] = [await x.ownerBatch(), await x.ownerBatch()];
    for (const b of [one, two]) await event(b, BASE, "pending");
    const first = await x.signVerification("A", 3);
    const verification = first.verification;
    const pub = randomBytes(32);
    const kid = `lr-202612-${createHash("sha256").update(pub).digest("hex").slice(0, 8)}`;
    await x.raw((c) => c.query("insert into receipt_signing_keys select (jsonb_populate_record(k, jsonb_build_object('kid', $1::text, 'public_key', $2::bytea))).* from receipt_signing_keys k limit 1", [kid, pub])); // prettier-ignore
    const second = randomUUID();
    await x.raw((c) =>
      c.query(
        `insert into verification_signatures (id, org_id, verification_id, kid, payload, payload_sha256, signature, signed_at)
         select $2, org_id, verification_id, $3, payload, payload_sha256, signature, signed_at + interval '1 day' from verification_signatures where id = $1`,
        [first.id, second, kid],
      ),
    );
    const org = x.ten.A.org;
    await x.verificationLeaf({ org, signature: first.id, verification, batch: one }, { leafIndex: 2 }); // prettier-ignore
    await x.verificationLeaf({ org, signature: second, verification, batch: two }, { leafIndex: 3 }); // prettier-ignore
    const c = await confirm("A", one, 4, verification);
    const of = { kind: "verification", receiptId: verification } as const;
    expect((await read("A", { ...of, forPack: true })).receipt.map((e) => e.kid)).toEqual([
      x.kid,
      kid,
    ]);
    const served = await withOrg(pgx.app, org, (tx) => verificationSignature(tx, verification));
    expect(served?.kid).toBe(kid);
    const got = await read("A", { ...of, servedKid: served?.kid ?? null });
    expect(got.receipt.map((e) => [e.kid, e.leaf_index])).toEqual([[kid, 3]]);
    expect(got.confirmations.map((e) => e.confirmation_id)).toEqual([c]);
    // @ts-expect-error a route that names no key does not compile
    const forgets: AnchorsOf = of;
    expect(forgets).not.toHaveProperty("servedKid");
    // not signed: nothing is served, so nothing of it is anchored
    expect((await read("A", { ...of, servedKid: null })).receipt).toEqual([]);
  });

  it("each chain has its latest state; a transaction is named only once it is final", async () => {
    const b = await x.ownerBatch();
    await receipt("A", b, 0);
    const chains = async () => (await read("A", action("A"))).receipt[0]?.chains;
    const pending = { chain: BASE, tx: null, status: "pending", block: null, block_time: null };
    await event(b, BASE, "pending");
    await event(await x.ownerBatch(), BASE, "anchored"); // another day's
    expect(await chains()).toEqual([pending]);
    for (const [state, reason] of [
      ["pending", "insufficient_funds"],
      ["sent", null],
      ["expired", null],
      ["failed", null],
    ] as const) {
      // prettier-ignore
      await event(b, BASE, state, reason);
      expect([state, await chains()]).toEqual([state, [pending]]);
    }
    await event(b, BASE, "unknown");
    expect(await chains()).toEqual([{ ...pending, status: "unknown" }]);
    // the chains are in order, whatever came first
    await event(b, SOLANA, "pending");
    const tx = await event(b, BASE, "anchored");
    expect(await chains()).toEqual([
      { chain: BASE, tx, status: "anchored", block: "46000000", block_time: "2026-12-17T00:16:04.000Z" }, // prettier-ignore
      { ...pending, chain: SOLANA },
    ]);
    ReceiptAnchors.parse((await read("A", action("A"))).receipt);
  });

  it("the day's timestamp: no key while the authority is off, then pending, failed or the stamp and its token", async () => {
    const b = await x.ownerBatch();
    await event(b, BASE, "pending");
    await receipt("A", b, 0);
    const stamp = async () => {
      const got = await read("A", action("A"));
      ReceiptAnchors.parse(got.receipt);
      return got.receipt[0]?.timestamp;
    };
    const none = { gen_time: null, tsa: null, token_sha256: null };
    expect((await read("A", action("A"))).receipt[0]).not.toHaveProperty("timestamp");
    const job = randomUUID();
    await x.raw((c) => c.query("insert into receipt_anchor_jobs (id, kind, batch_id, status, run_after) values ($1, 'anchor_timestamp', $2, 'done', now())", [job, b])); // prettier-ignore
    expect(await stamp()).toEqual({ status: "pending", ...none });
    const token = Buffer.from("the token's DER");
    const attempt = (n: number, outcome: string | null) =>
      x.raw((c) =>
        c.query(
          `insert into receipt_anchor_timestamps (id, batch_id, attempt, nonce, job_id, outcome, reason, token, token_sha256, gen_time, tsa, made_by)
           values (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7, sha256($7), $8, $9, 'worker')`,
          [b, n, randomBytes(8), job, outcome, outcome === "unknown" ? "timeout" : null, ...(outcome === "stamped" ? [token, "2026-12-17T00:16:31.123999Z", "CN=Test TSA"] : [null, null, null])], // prettier-ignore
        ),
      );
    const state = (n: number, s: string, attempt: number) =>
      x.raw((c) => c.query("insert into receipt_anchor_timestamp_events (id, batch_id, seq, state, attempt, made_by) values (gen_random_uuid(), $1, $2, $3, $4, 'worker')", [b, n, s, attempt])); // prettier-ignore
    await attempt(1, "unknown");
    await state(1, "failed", 1);
    expect(await stamp()).toEqual({ status: "failed", ...none });
    await state(2, "pending", 1); // a new series
    expect(await stamp()).toEqual({ status: "pending", ...none });
    await attempt(2, "stamped");
    await state(3, "stamped", 2);
    const token_sha256 = createHash("sha256").update(token).digest("hex");
    expect(await stamp()).toEqual({ status: "stamped", gen_time: "2026-12-17T00:16:31.123Z", tsa: "CN=Test TSA", token_sha256 }); // prettier-ignore
    const [day] = (await read("A", action("A"))).days;
    expect(Buffer.from(day?.token ?? []).equals(token)).toBe(true);
  });

  it("a salt is in the entry of its own signature only, though a batch holds every org's", async () => {
    const b = await x.ownerBatch();
    await event(b, BASE, "pending");
    await receipt("A", b, 0);
    await receipt("B", b, 1);
    const s = await x.signVerification("A", 2);
    await x.verificationLeaf({ org: x.ten.A.org, signature: s.id, verification: s.verification, batch: b }, { leafIndex: 2 }); // prettier-ignore
    await confirm("A", b, 3);
    await confirm("A", b, 4, s.verification);
    await confirm("B", b, 5);
    const { rows } = await x.q<{ i: number; salt: string }>(
      `select leaf_index as i, encode(salt, 'hex') as salt from receipt_anchor_leaves where batch_id = $1
       union all select leaf_index, encode(salt, 'hex') from verification_anchor_leaves where batch_id = $1
       union all select leaf_index, encode(salt, 'hex') from confirmation_anchor_leaves where batch_id = $1 order by 1`,
      [b],
    );
    expect(rows).toHaveLength(6);
    const saltsIn = async (k: K, of: AnchorsOf) => {
      const got = JSON.stringify(await read(k, of));
      return rows.filter((r) => got.includes(r.salt)).map((r) => r.i);
    };
    expect(await saltsIn("A", action("A"))).toEqual([0, 3]);
    expect(
      await saltsIn("A", { kind: "verification", receiptId: s.verification, forPack: true }),
    ).toEqual([2, 4]);
    expect(await saltsIn("B", action("B"))).toEqual([1, 5]);
    // what the function itself answers, for any batch, holds none
    const all = JSON.stringify((await x.q("select to_jsonb(r) as r from anchor_records(array[$1]::uuid[]) r", [b])).rows); // prettier-ignore
    expect(rows.filter((r) => all.includes(r.salt))).toEqual([]);
  });

  it("an agency's session gets no entry and no salt of its client: only the receipt's own org does", async () => {
    const b = await x.ownerBatch();
    await event(b, BASE, "pending");
    await receipt("B", b, 0);
    const s = await x.signVerification("B", 2);
    await x.verificationLeaf({ org: x.ten.B.org, signature: s.id, verification: s.verification, batch: b }, { leafIndex: 1 }); // prettier-ignore
    await confirm("B", b, 2);
    await confirm("B", b, 3, s.verification);
    const verification: AnchorsOf = {
      kind: "verification",
      receiptId: s.verification,
      forPack: true,
    };
    const parent = (of: string | null) =>
      x.raw((c) => c.query("update organizations set parent_org_id = $2 where id = $1", [x.ten.B.org, of])); // prettier-ignore
    await parent(x.ten.A.org);
    try {
      // the policies let it see all three tables of its client
      for (const t of ["receipt", "verification", "confirmation"]) {
        const seen = await withOrg(pgx.app, x.ten.A.org, (tx) => queryRows<{ org: string }>(tx, sql.raw(`select org_id as org from ${t}_anchor_leaves`))); // prettier-ignore
        expect([t, new Set(seen.map((r) => r.org))]).toEqual([t, new Set([x.ten.B.org])]);
      }
      const none = { receipt: [], confirmations: [], days: [] };
      expect(await read("A", action("B"))).toEqual(none);
      expect(await read("A", verification)).toEqual(none);
      for (const of of [action("B"), verification]) {
        const own = await read("B", of);
        expect([own.receipt.length, own.confirmations.length]).toEqual([1, 1]);
      }
    } finally {
      await parent(null);
    }
  });

  it("a batch without a chain's record gives no entry; a day says whether a main network holds it", async () => {
    const b = await x.ownerBatch();
    await receipt("A", b, 0);
    expect(await read("A", action("A"))).toEqual({ receipt: [], confirmations: [], days: [] });
    const day = async () => (await read("A", action("A"))).days.map((d) => d.mainnet);
    for (const [chain, state, mainnet] of [
      [BASE, "pending", false],
      [BASE, "unknown", false],
      [BASE, "anchored", true],
    ] as const) {
      await event(b, chain, state);
      expect([state, await day()]).toEqual([state, [mainnet]]);
    }
    await x.raw((c) => c.query("delete from receipt_anchor_events where batch_id = $1", [b]));
    await event(b, "eip155:84532", "anchored");
    expect(await day()).toEqual([false]);
  });

  it("only the app role calls anchor_records; the tables behind it stay closed", async () => {
    const { rows } = await x.q<{ may: string }>(
      `select r || ' ' || o as may from unnest(array['levyrail_app', 'levyrail_auth', 'levyrail_ops', 'levyrail_worker', 'public']) r,
              lateral (select 'calls' as o where has_function_privilege(r, 'anchor_records(uuid[])', 'EXECUTE')
                       union all select t from unnest(array['receipt_anchor_events', 'receipt_anchor_attempts', 'receipt_anchor_jobs', 'receipt_anchor_timestamps', 'receipt_anchor_timestamp_events']) t
                                  where has_table_privilege(r, t, 'SELECT')) y order by 1`,
    );
    // the worker is a member of levyrail_app (0107), and builds the packs
    expect(rows.map((r) => r.may)).toEqual(["levyrail_app calls", "levyrail_worker calls"]);
  });

  // Last: A is erased for good.
  it("an erased org's receipt has no entry; the other org's in the same batch is as it was", async () => {
    const b = await x.ownerBatch();
    await event(b, BASE, "pending");
    await receipt("A", b, 0);
    await confirm("A", b, 1);
    await receipt("B", b, 2);
    const before = await read("B", action("B"));
    expect(before.receipt).toHaveLength(1);
    expect((await read("A", action("A"))).confirmations).toHaveLength(1);
    await x.erase("A");
    expect(await read("A", action("A"))).toEqual({ receipt: [], confirmations: [], days: [] });
    expect(await read("B", action("B"))).toEqual(before);
  });
});
