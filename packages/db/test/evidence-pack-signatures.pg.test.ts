// REAL POSTGRES: the signed parts a pack holds (ADR-034 §4.2, ADR-037 §4), read as the app and as the
// worker. Two agencies with a client org each; another org's receipt has none.
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type EvidencePackOf, evidencePackSignatures, withOrg } from "../src/index.js";
import { type Client, confirmationWorld } from "./confirmation-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

const part = (jws: string | undefined, i: number): Record<string, unknown> =>
  JSON.parse(Buffer.from((jws ?? "").split(".")[i] ?? "", "base64url").toString("utf8")) as Record<string, unknown>; // prettier-ignore

describePg("the signed parts of an evidence pack (real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: Awaited<ReturnType<typeof confirmationWorld>>;
  let older = "";
  beforeAll(async () => {
    pgx = await freshPostgres();
    w = await confirmationWorld(pgx, "Es");
    const [k] = await queryRows<{ kid: string }>(
      pgx.admin,
      sql`select (add_receipt_signing_key('lr-202611-' || left(encode(sha256(decode(repeat('12', 32), 'hex')), 'hex'), 8),
                  decode(repeat('12', 32), 'hex'), 'https://levyrail.test', now() + interval '25 hours')).kid`,
    );
    older = k?.kid ?? "";
  });
  afterAll(async () => {
    await pgx.close();
  });

  const read = (t: Client, q: EvidencePackOf, db = pgx.app) =>
    withOrg(db, t.org, (tx) => evidencePackSignatures(tx, q));
  /** A confirmation signed at each of `at`, each time by another key; none: not signed yet. */
  const confirm = async (t: Client, q: EvidencePackOf, at: string[]) => {
    const id = randomUUID();
    const [action, verification] = q.kind === "action" ? [q.receiptId, null] : [null, q.receiptId];
    await w.raw(sql`insert into receipt_confirmations (id, org_id, action_id, verification_id, receipt_version,
                      receipt_payload_sha256, party, user_id, confirmed_at)
      values (${id}::uuid, ${t.org}::uuid, ${action}::uuid, ${verification}::uuid, 1, sha256('x'), 'agency', ${await w.agent(t)}::uuid, now())`);
    for (const [i, when] of at.entries())
      await w.raw(sql`insert into confirmation_signatures (id, org_id, confirmation_id, kid, payload, payload_sha256, signature, signed_at)
        select gen_random_uuid(), ${t.org}::uuid, ${id}::uuid, ${i === 0 ? w.kid : older}, p, sha256(p), decode(repeat('22', 64), 'hex'), ${when}::timestamptz
          from (select convert_to(json_build_object('of', ${id}::text, 'at', ${when}::text)::text, 'UTF8') as p) x`);
    return id;
  };

  it("holds each JWS of the receipt and of its confirmations, in order, and each key once, for its own org only", async () => {
    const [A, B] = await w.clients();
    for (const [t, other, kind] of [
      [A, B, "action"],
      [B, A, "verification"],
    ] as const) {
      const receiptId = kind === "action" ? await w.action(t) : await w.verification(t);
      if (kind === "action") await w.signAction(t, receiptId, 2);
      const q = { kind, receiptId, audience: "private" } as const;
      const later = "2099-01-02T00:00:00Z";
      const agency = await confirm(t, q, [later, "2099-01-01T00:00:00Z"]);
      await confirm(t, q, []);
      // a second receipt of the same org never mixes in
      const o = {
        ...q,
        receiptId: kind === "action" ? await w.action(t) : await w.verification(t),
      };
      await confirm(t, o, [later]);

      const got = await read(t, q);
      expect(await read(t, q, pgx.worker)).toEqual(got);
      expect(await read(t, { ...q, audience: "private_withheld" })).toEqual(got);
      expect(got).toMatchObject({ withheld: false, kids: [older, w.kid], newest: new Date(later) });
      expect(got.receipt.map((j) => part(j, 0))).toEqual(
        (kind === "action" ? [2, 1] : [1]).map(() => ({ alg: "EdDSA", kid: w.kid, typ: `levyrail-${kind === "action" ? "receipt" : "verification"}+jws` })), // prettier-ignore
      );
      if (kind === "action")
        expect(got.receipt.map((j) => part(j, 1)["receipt_version"])).toEqual([2, 1]);
      const sig = Buffer.alloc(64, 0x22).toString("base64url");
      expect(got.receipt.every((j) => j.split(".")[2] === sig)).toBe(true);
      // the unsigned one has no file; a re-signing adds a line, oldest first
      expect(got.confirmations.map((c) => c.id)).toEqual([agency]);
      const jws = got.confirmations[0]?.signatures ?? [];
      expect(jws.map((j) => part(j, 1)["at"])).toEqual(["2099-01-01T00:00:00Z", later]);
      expect(part(jws[0], 0)["typ"]).toBe("levyrail-confirmation+jws");

      const none = { withheld: false, receipt: [], confirmations: [], kids: [], newest: null };
      expect(await read(other, q)).toEqual(none);
      // The agency's own session sees its client's rows by the policies, and still gets none of them.
      const agencySession = { ...t, org: t.agency };
      for (const table of [
        `${kind === "action" ? "receipt" : "verification"}_signatures`,
        "receipt_confirmations",
        "confirmation_signatures",
      ]) {
        // prettier-ignore
        const seen = await withOrg(pgx.app, t.agency, (tx) => queryRows<{ org: string }>(tx, sql.raw(`select org_id as org from ${table}`))); // prettier-ignore
        expect([table, seen.some((s) => s.org === t.org)]).toEqual([table, true]);
      }
      expect(await read(agencySession, q)).toEqual(none);
    }
  });

  it("holds nothing in public when a signature names the owner's host, and the same in private", async () => {
    const [A] = await w.clients();
    const receiptId = await w.action(A);
    const q = { kind: "action", receiptId, audience: "public" } as const;
    await confirm(A, q, ["2099-01-01T00:00:00Z"]);
    expect(await read(A, q)).toMatchObject({ withheld: false, newest: new Date("2099-01-01T00:00:00Z") }); // prettier-ignore
    expect((await read(A, q)).receipt).toHaveLength(1);
    // the receipt now rests on a connector read, and its signature names no provider's host
    await w.raw(sql`insert into verification_results (id, org_id, action_id, job_id, "check", result, evidence, checked_at, recorded_at)
      values (gen_random_uuid(), ${A.org}::uuid, ${receiptId}::uuid, gen_random_uuid(), 'connector_read', 'pass', '{}', now(), now())`);
    expect(await read(A, q)).toEqual({ withheld: true, receipt: [], confirmations: [], kids: [], newest: null }); // prettier-ignore
    expect((await read(A, { ...q, audience: "private" })).confirmations).toHaveLength(1);
  });

  it("holds nothing of a verification in public, as the writer asks (0178), and all of it in private", async () => {
    for (const t of await w.clients()) {
      const q = { kind: "verification", receiptId: await w.verification(t) } as const;
      await confirm(t, { ...q, audience: "private" }, ["2099-01-01T00:00:00Z"]);
      expect(await read(t, { ...q, audience: "public" })).toEqual({ withheld: true, receipt: [], confirmations: [], kids: [], newest: null }); // prettier-ignore
      for (const audience of ["private", "private_withheld"] as const) {
        const got = await read(t, { ...q, audience });
        expect([got.withheld, got.receipt.length, got.confirmations.length]).toEqual([false, 1, 1]);
      }
    }
  });
});
