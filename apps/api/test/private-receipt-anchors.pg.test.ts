// REAL POSTGRES, ADR-023 §4.1, spec §6.6e: `anchors` on `GET /v1/actions/{id}/receipt`. Two
// organizations, each with its own verified and signed action and a key that reads receipts.
import { ActionReceiptV1 } from "@levyrail/contracts/api";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { receiptAnchorsWorld } from "./receipt-anchors-world.js";

describePg("the anchors of a private receipt (real Postgres)", () => {
  let pgx: FreshPostgres;
  let x: Awaited<ReturnType<typeof receiptAnchorsWorld>>;
  let n = 0;
  const pair = async () => {
    n += 1;
    return [await x.world(`PrA${String(n)}`), await x.world(`PrB${String(n)}`)] as const;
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

  const get = async (action: string, key: string) =>
    x.app.request(`/v1/actions/${action}/receipt`, { headers: { authorization: `Bearer ${key}` } });
  const read = async (w: { action: string; key: string }) => {
    const r = await get(w.action, w.key);
    expect(r.status).toBe(200);
    return ActionReceiptV1.parse(await r.json());
  };

  it("is [] before the day's batch, then the signature's place, then the chain's record, of the own organization only", async () => {
    const [a, b] = await pair();
    const before = await read(a);
    expect(before.signatures).toHaveLength(1);
    expect(before.anchors).toEqual([]);
    const ofB = await x.batch(b);
    expect(await read(a)).toEqual(before);

    const ofA = await x.batch(a);
    expect(await read(a)).toEqual({ ...before, anchors: [ofA.entry] });
    await x.anchored(ofA.id);
    expect((await read(a)).anchors).toEqual([{ ...ofA.entry, chains: x.ON_CHAIN }]);
    expect((await read(b)).anchors).toEqual([ofB.entry]);
    const cross = await get(a.action, b.key);
    expect(cross.status).toBe(404);
    expect(await cross.text()).not.toContain(ofA.entry.salt);
    expect(x.logged).toEqual([]);
  });

  it("follows the order of the signatures, and a signature that waits has no entry", async () => {
    const [a] = await pair();
    await x.signAgain(a, 2);
    await x.signAgain(a, 3);
    const first = await x.batch(a, 1);
    const third = await x.batch(a, 3);
    const r = await read(a);
    expect(r.signatures?.map((s) => s.receipt_version)).toEqual([3, 2, 1]);
    expect(r.anchors).toEqual([third.entry, first.entry]);
  });

  it("an anchor read that fails leaves the field out and is logged, and the receipt is served", async () => {
    const [a, b] = await pair();
    await x.batch(a);
    const { anchors, ...rest } = await read(a);
    expect(anchors).toHaveLength(1);
    await pgx.adminPool.query(
      "revoke execute on function anchor_records(uuid[]) from levyrail_app",
    );
    try {
      const r = await read(a);
      expect(r).toEqual(rest);
      expect("anchors" in r).toBe(false);
      expect(x.logged).toEqual([["receipt: the anchors could not be read"]]);
      expect((await read(b)).anchors).toEqual([]);
    } finally {
      await pgx.adminPool.query("grant execute on function anchor_records(uuid[]) to levyrail_app");
    }
  });

  it("the owner of a receipt whose public view may hold no signature still reads its anchors", async () => {
    const [a, b] = await pair();
    const [ofA, ofB] = [await x.batch(a), await x.batch(b)];
    // the rule of the public view (`receipt_signatures_public`) is not asked here
    await pgx.adminPool.query(
      "revoke execute on function receipt_signatures_public(uuid) from levyrail_app",
    );
    try {
      expect((await read(a)).anchors).toEqual([ofA.entry]);
      expect((await read(b)).anchors).toEqual([ofB.entry]);
      expect(x.logged).toEqual([]);
    } finally {
      await pgx.adminPool.query(
        "grant execute on function receipt_signatures_public(uuid) to levyrail_app",
      );
    }
  });
});
