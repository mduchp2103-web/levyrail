// REAL POSTGRES, R7-4 (should-fix): `claim_due_deliveries` took due deliveries across orgs in due
// order, so one org's earlier backlog filled every batch (its in-flight cap is the batch size, 20)
// and another org's single event waited backlog/20 passes. The claim now takes each org's first due
// delivery, then each one's second, and so on; inside one org the due order is unchanged. Two orgs,
// each with its own endpoint.
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  type Db,
  claimDueDeliveriesAt,
  enqueueEvent,
  kekFromBytes,
  registerWebhookEndpoint,
  uuidv7,
  withOrg,
} from "../src/index.js";
import { createOrg, createUser } from "./fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "./pg.js";

const kek = kekFromBytes(randomBytes(32));
const t0 = new Date("2026-12-17T10:00:00Z");
const at = (ms: number) => new Date(t0.getTime() + ms);

describePg("R7-4: one org's webhook backlog does not fill every claim (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;

  beforeEach(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
  });
  afterEach(async () => {
    await pgx.close();
  });

  /** An org with one endpoint and `n` events queued at `when`. */
  async function org(name: string, n: number, when: Date) {
    const id = await createOrg(pgx.admin, name);
    const user = await createUser(pgx.admin, id);
    await withOrg(app, id, (tx) =>
      registerWebhookEndpoint(
        tx,
        kek,
        id,
        `https://${name.toLowerCase()}.example/h`,
        ["com.levyrail.tax.determined"],
        user,
      ),
    );
    const events: string[] = [];
    await withOrg(app, id, async (tx) => {
      for (let i = 0; i < n; i++) {
        const e = uuidv7();
        events.push(e);
        await enqueueEvent(tx, id, { id: e, type: "com.levyrail.tax.determined" }, when);
      }
    });
    return { id, events };
  }

  it("an org with 60 earlier events and one with 1 later event: the first claim of 20 has both", async () => {
    const big = await org("Big", 60, t0);
    const small = await org("Small", 1, at(1));
    const claims = await claimDueDeliveriesAt(pgx.admin, 20, at(10_000));
    expect(claims).toHaveLength(20);
    expect(claims.filter((c) => c.orgId === small.id)).toHaveLength(1);
    expect(claims.filter((c) => c.orgId === big.id)).toHaveLength(19);
  });

  it("with one org only, the claim is still its due order, up to its cap of 20", async () => {
    const one = await org("Alone", 30, t0);
    const claims = await claimDueDeliveriesAt(pgx.admin, 25, at(10_000));
    expect(claims).toHaveLength(20);
    expect(new Set(claims.map((c) => c.orgId))).toEqual(new Set([one.id]));
  });
});
