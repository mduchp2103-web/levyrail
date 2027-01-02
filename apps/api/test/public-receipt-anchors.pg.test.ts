// REAL POSTGRES, ADR-023 §4.1, spec §6.6e: `anchors` on `GET /public/receipts/{public_id}`. Two
// organizations, each with its own verified, signed and published action.
import { PublicReceiptV1 } from "@levyrail/contracts/api";
import { withOrgSnapshot } from "@levyrail/db";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { receiptAnchors } from "../src/receipt-anchors.js";
import { KID, receiptAnchorsWorld } from "./receipt-anchors-world.js";

describePg("the anchors of a public receipt (real Postgres)", () => {
  let pgx: FreshPostgres;
  let x: Awaited<ReturnType<typeof receiptAnchorsWorld>>;
  let n = 0;
  const pair = async () => {
    n += 1;
    return [await x.world(`PaA${String(n)}`), await x.world(`PaB${String(n)}`)] as const;
  };

  beforeAll(async () => {
    pgx = await freshPostgres();
    x = await receiptAnchorsWorld(pgx);
  });
  beforeEach(() => {
    x.logged.length = 0;
  });
  afterAll(async () => {
    await pgx.close();
  });

  const read = async (w: { publicId: string }) => {
    const r = await x.app.request(`/public/receipts/${w.publicId}`);
    expect(r.status).toBe(200);
    expect(r.headers.get("Cache-Control")).toBe("no-store");
    const text = await r.text();
    return { text, body: PublicReceiptV1.parse(JSON.parse(text)) };
  };

  it("is [] before the day's batch, then the signature's place, then the chain's record; the other organization's stays", async () => {
    const [a, b] = await pair();
    const before = await read(a);
    expect(before.body.signatures).toHaveLength(1);
    expect(before.body.anchors).toEqual([]);
    const ofB = await x.batch(b);
    expect((await read(a)).text).toBe(before.text);

    const ofA = await x.batch(a);
    const placed = await read(a);
    expect(placed.body).toEqual({ ...before.body, anchors: [ofA.entry] });
    await x.anchored(ofA.id);
    const after = await read(a);
    expect(after.body.anchors).toEqual([{ ...ofA.entry, chains: x.ON_CHAIN }]);
    // Nothing of the batch itself, nor of the other organization's leaf in another batch.
    for (const s of [ofA.id, a.org, ofB.entry.salt, ofB.entry.root, b.org])
      expect(after.text).not.toContain(s);
    expect((await read(b)).body.anchors).toEqual([ofB.entry]);
    expect(x.logged).toEqual([]);
  });

  it("follows the order of the signatures, and a signature that waits has no entry", async () => {
    const [a] = await pair();
    await x.signAgain(a, 2);
    await x.signAgain(a, 3);
    const first = await x.batch(a, 1);
    const third = await x.batch(a, 3);
    const { body } = await read(a);
    expect(body.signatures?.map((s) => s.receipt_version)).toEqual([3, 2, 1]);
    expect(body.anchors).toEqual([third.entry, first.entry]);
  });

  it("an anchor read that fails leaves the field out and is logged, and the receipt is served", async () => {
    const [a, b] = await pair();
    await x.batch(a);
    const { anchors, ...rest } = (await read(a)).body;
    expect(anchors).toHaveLength(1);
    await pgx.adminPool.query(
      "revoke execute on function anchor_records(uuid[]) from levyrail_app",
    );
    try {
      const { text, body } = await read(a);
      expect(body).toEqual(rest);
      expect(text).not.toContain("anchors");
      expect(x.logged).toEqual([["public receipt: the anchors could not be read"]]);
      // no batch to ask about: B's own answer does not depend on it
      expect((await read(b)).body.anchors).toEqual([]);
    } finally {
      await pgx.adminPool.query("grant execute on function anchor_records(uuid[]) to levyrail_app");
    }
  });

  it("an entry that does not fit its contract is a failed read, never served", async () => {
    const [a] = await pair();
    const { id } = await x.batch(a);
    // a main network and a test network in one batch: no deployment anchors on both
    await x.raw(async (q) => {
      await q(
        `insert into receipt_anchor_events (id, batch_id, chain, seq, state, made_by)
         values (gen_random_uuid(), $1, 'eip155:84532', 3, 'pending', 'worker')`,
        [id],
      );
    });
    expect("anchors" in (await read(a)).body).toBe(false);
    expect(x.logged).toEqual([["public receipt: the anchors could not be read"]]);
  });

  it("without an issuer neither signatures nor anchors are served", async () => {
    const [a] = await pair();
    await x.batch(a);
    const { createApp } = await import("../src/index.js");
    const r = await createApp({ db: pgx.app }).request(`/public/receipts/${a.publicId}`);
    const body = (await r.json()) as Record<string, unknown>;
    expect([r.status, "signatures" in body, "anchors" in body]).toEqual([200, false, false]);
  });

  it("gives no anchors where the public view may hold no signature, and [] never stands for that", async () => {
    const [a, b] = await pair();
    await x.batch(a);
    await x.batch(b);
    // A's receipt rests on a connector read, and its signed host is no provider's (ADR-037 §4). The route
    // never shows such a receipt today, so the rule is asked of the function that the route calls.
    await x.raw(async (q) => {
      await q(`update verification_results set "check" = 'connector_read' where action_id = $1`, [a.action]); // prettier-ignore
    });
    const errors: string[] = [];
    const of = (w: typeof a, signatures: { receipt_version: number; kid: string }[]) =>
      withOrgSnapshot(pgx.app, w.org, (tx) =>
        receiptAnchors(tx, w.action, signatures, "public", () => errors.push("error")),
      );
    const signatures = [{ receipt_version: 1, kid: KID }];
    expect(await of(a, signatures)).toEqual({});
    expect(await of(a, [])).toEqual({});
    expect((await of(b, signatures)).anchors).toHaveLength(1);
    expect(errors).toEqual([]);
  });
});
