// REAL POSTGRES group: quotes under role levyrail_app (brief 11, PR D1).
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  bindQuote,
  quoteBindings,
  recordQuote,
  taxQuotes,
  withOrg,
} from "../src/index.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "./pg.js";
import { IN_TIME, PAY_TO, storedQuoteInput, usdcPayment } from "./quote-fixtures.js";

describePg("quotes (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ids = { A: "", B: "" };

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    ids.A = await createOrg(pgx.admin, "A");
    ids.B = await createOrg(pgx.admin, "B");
  });

  afterAll(async () => {
    await pgx.close();
  });

  it("the same single_use quote used by two connections at once binds once", async () => {
    const q = await withOrg(app, ids.A, async (tx) => {
      const input = await storedQuoteInput(tx, ids.A);
      await recordQuote(tx, ids.A, { quote: input, jws: "h.p.s", kid: "k1" });
      return input;
    });
    const [p1, p2] = await withOrg(app, ids.A, async (tx) => [
      await usdcPayment(tx, ids.A, "c1"),
      await usdcPayment(tx, ids.A, "c2"),
    ]);
    const results = await Promise.all(
      [p1, p2].map((p) =>
        withOrg(app, ids.A, (tx) =>
          bindQuote(tx, {
            orgId: ids.A,
            quoteId: q.quote_id,
            optionIndex: 0,
            transactionId: p,
            payTo: PAY_TO,
            now: IN_TIME,
          }),
        ),
      ),
    );
    expect(results.sort()).toEqual(["already_bound", "bound"]);
  });

  it("another org sees none of these quotes or bindings", async () => {
    const seen = await withOrg(app, ids.B, async (tx) => [
      (await tx.select().from(taxQuotes)).length,
      (await tx.select().from(quoteBindings)).length,
    ]);
    expect(seen).toEqual([0, 0]);
  });
});
