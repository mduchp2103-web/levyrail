// REAL POSTGRES group: two workers never send the same delivery (brief 15, PR B).
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  claimDueDeliveriesAt,
  enqueueEvent,
  kekFromBytes,
  outboxDeliveries,
  registerWebhookEndpoint,
  recordInbox,
  uuidv7,
  withOrg,
} from "../src/index.js";
import { createOrg, createUser } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres } from "./pg.js";
import { sha } from "./pglite.js";

const kek = kekFromBytes(randomBytes(32));
const now = new Date("2026-11-19T10:00:00Z");

describePg("outbox under concurrency and RLS (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ids = { A: "", B: "" };

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    ids.A = await createOrg(pgx.admin, "A");
    ids.B = await createOrg(pgx.admin, "B");
    const user = await createUser(pgx.admin, ids.A);
    await withOrg(app, ids.A, async (tx) => {
      await registerWebhookEndpoint(
        tx,
        kek,
        ids.A,
        "https://a.example/h",
        ["com.levyrail.tax.determined"],
        user,
      );
      for (let i = 0; i < 20; i++) {
        await enqueueEvent(tx, ids.A, { id: uuidv7(), type: "com.levyrail.tax.determined" }, now);
      }
    });
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("many workers claiming at once take every delivery exactly once", async () => {
    const batches = await Promise.all(
      Array.from({ length: 6 }, () => claimDueDeliveriesAt(pgx.admin, 10, now)),
    );
    const claimed = batches.flat();
    expect(claimed).toHaveLength(20);
    expect(new Set(claimed.map((c) => c.outboxEventId)).size).toBe(20);
    expect(await claimDueDeliveriesAt(pgx.admin, 10, now)).toEqual([]);
  });

  it("orgs are isolated and the logs cannot be changed", async () => {
    expect(await withOrg(app, ids.B, (tx) => tx.select().from(outboxDeliveries))).toEqual([]);
    await expectDbError(
      withOrg(app, ids.A, (tx) => tx.delete(outboxDeliveries)),
      /permission denied/,
    );
    const e = { source: "x402", eventId: "e1", type: "t", payloadHash: sha("a") };
    await withOrg(app, ids.A, (tx) => recordInbox(tx, ids.A, e));
    expect((await withOrg(app, ids.B, (tx) => recordInbox(tx, ids.B, e))).status).toBe("new");
    expect((await withOrg(app, ids.A, (tx) => recordInbox(tx, ids.A, e))).status).toBe("duplicate");
  });
});
