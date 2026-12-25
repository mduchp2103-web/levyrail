// REAL POSTGRES: the slot backfill of migration 0179 (ADR-023 §2.1 amended; C13's design note v2
// §1). Receipt leaves stored before 0179 have no slot; the migration gives each one its
// (batch_id, leaf_index, 'receipt') slot. The test plays that state: receipt leaves of two orgs in
// two batches are written with the slot trigger disabled, any slot is removed, and the backfill
// statement is read from the migration file and run as written, so the test follows the file.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { MIGRATIONS_FOLDER } from "../src/index.js";
import { type AnchorLeafWorld, anchorLeafWorld } from "./anchor-leaf-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "./pg.js";

/** The one statement of 0179 that writes the slots of the receipt leaves already stored. */
const backfill = (): string => {
  const file = readFileSync(join(MIGRATIONS_FOLDER, "0179_verification_anchor_leaves.sql"), "utf8");
  const found = file
    .split("--> statement-breakpoint")
    .map((s) => s.trim())
    .filter(
      (s) => /^INSERT INTO anchor_leaf_slots\b/.test(s) && /FROM receipt_anchor_leaves/.test(s),
    );
  if (found.length !== 1) throw new Error("0179: expected exactly one slot backfill statement");
  return found[0] as string;
};

describePg("0179's slot backfill for the receipt leaves already stored (real Postgres)", () => {
  let pgx: FreshPostgres;
  let x: AnchorLeafWorld;

  beforeAll(async () => {
    pgx = await freshPostgres();
    x = await anchorLeafWorld(pgx, "Slots");
  });
  afterAll(async () => {
    await pgx.close();
  });

  const slots = async () =>
    (
      await x.q<{ batch_id: string; leaf_index: number; kind: string }>(
        "select batch_id::text as batch_id, leaf_index, kind from anchor_leaf_slots order by batch_id, leaf_index",
      )
    ).rows;

  it("every receipt leaf gets exactly its slot; a verification leaf cannot take an occupied index", async () => {
    await x.clear();
    const b1 = await x.ownerBatch();
    const b2 = await x.ownerBatch();
    const leaves: { org: "A" | "B"; batch: string; index: number }[] = [
      { org: "A", batch: b1, index: 0 },
      { org: "B", batch: b1, index: 3 },
      { org: "A", batch: b2, index: 1 },
      { org: "B", batch: b2, index: 5 },
    ];
    // The state before 0179: receipt leaves with no slot.
    await x.q("alter table receipt_anchor_leaves disable trigger receipt_anchor_leaves_slot");
    try {
      for (const l of leaves) {
        const k = l.org;
        const signature = await x.signReceipt(k, 1);
        await x.receiptLeaf(
          { org: x.ten[k].org, signature, action: x.ten[k].action, batch: l.batch },
          l.index,
        );
      }
    } finally {
      await x.q("alter table receipt_anchor_leaves enable trigger receipt_anchor_leaves_slot");
    }
    await x.raw((c) => c.query("delete from anchor_leaf_slots"));
    expect(await slots()).toEqual([]);

    await x.q(backfill());

    const want = leaves
      .map((l) => ({ batch_id: l.batch, leaf_index: l.index, kind: "receipt" }))
      .sort((a, b) => a.batch_id.localeCompare(b.batch_id) || a.leaf_index - b.leaf_index);
    expect(await slots()).toEqual(want);
    // Exactly one slot per stored receipt leaf, and no other.
    expect(
      await x.count(
        `select count(*) as n from receipt_anchor_leaves l
          where (select count(*) from anchor_leaf_slots s
                  where s.batch_id = l.batch_id and s.leaf_index = l.leaf_index
                    and s.kind = 'receipt') = 1`,
      ),
    ).toBe(4);

    // A verification leaf at an index a backfilled receipt leaf holds is refused; a free one is not.
    const v = await x.signVerification("A", 1);
    const at = (batch: string, leafIndex: number) =>
      x.verificationLeaf(
        { org: x.ten.A.org, signature: v.id, verification: v.verification, batch },
        { leafIndex },
      );
    const err = await at(b2, 5).catch((e: unknown) => e);
    expect((err as { code?: string }).code).toBe("23505");
    await at(b2, 6);
    expect((await slots()).filter((s) => s.kind === "verification")).toEqual([
      { batch_id: b2, leaf_index: 6, kind: "verification" },
    ]);
  });
});
