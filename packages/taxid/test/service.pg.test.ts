// REAL POSTGRES group: the tax-id service as levyrail_app, under row-level security.
import { partyTaxIds, taxIdChecks, withOrg } from "@levyrail/db";
import { afterAll, beforeAll, expect, it } from "vitest";
import { TaxIdNotFoundError, createTaxIdService, getTaxIdStatusAt } from "../src/index.js";
import {
  FakeClock,
  FakeVies,
  REQUESTER,
  T0,
  errorReply,
  seedTaxId,
  validWithRef,
} from "./helpers.js";
import { type FreshPostgres, describePg, freshPostgres } from "./pg.js";

describePg("tax-id service under row-level security (real Postgres)", () => {
  let pgx: FreshPostgres;
  let A: Awaited<ReturnType<typeof seedTaxId>>;
  let B: Awaited<ReturnType<typeof seedTaxId>>;
  const clock = new FakeClock(T0);

  const service = (vies: FakeVies) =>
    createTaxIdService({
      db: pgx.app,
      vies,
      clock,
      config: { rateLimit: { maxConcurrent: 1, minIntervalMs: 0 } },
    });

  beforeAll(async () => {
    pgx = await freshPostgres();
    A = await seedTaxId(pgx.admin, "DE129274202", "DE", "A");
    B = await seedTaxId(pgx.admin, "FR12345678901", "FR", "B");
  });

  afterAll(async () => {
    await pgx.close();
  });

  it("customer A can check its own tax id: rows are written under RLS", async () => {
    const vies = new FakeVies([validWithRef("REF-A")]);
    expect(
      await service(vies).checkPartyTaxId({
        orgId: A.orgId,
        partyTaxIdId: A.partyTaxIdId,
        requesterTaxId: REQUESTER,
      }),
    ).toMatchObject({ status: "valid", consultationRef: "REF-A" });
    const checks = await withOrg(pgx.app, A.orgId, (tx) => tx.select().from(taxIdChecks));
    expect(checks.map((c) => c.consultationRef)).toEqual(["REF-A"]);
    const status = await withOrg(pgx.app, A.orgId, (tx) =>
      getTaxIdStatusAt(tx, A.partyTaxIdId, T0),
    );
    expect(status).toMatchObject({ status: "valid", consultationRef: "REF-A" });
  });

  it("customer A cannot see, check or read the status of customer B's tax id", async () => {
    const vies = new FakeVies([validWithRef()]);
    await expect(
      service(vies).checkPartyTaxId({
        orgId: A.orgId,
        partyTaxIdId: B.partyTaxIdId,
        requesterTaxId: REQUESTER,
      }),
    ).rejects.toBeInstanceOf(TaxIdNotFoundError);
    expect(vies.calls).toEqual([]);
    await expect(
      withOrg(pgx.app, A.orgId, (tx) => getTaxIdStatusAt(tx, B.partyTaxIdId, T0)),
    ).rejects.toBeInstanceOf(TaxIdNotFoundError);
    const seen = await withOrg(pgx.app, A.orgId, (tx) => tx.select().from(partyTaxIds));
    expect(seen.every((r) => r.taxId !== "FR12345678901")).toBe(true);
  });

  it("customer B does not see the check made for customer A", async () => {
    expect(await withOrg(pgx.app, B.orgId, (tx) => tx.select().from(taxIdChecks))).toEqual([]);
  });

  it("the retry queue works per customer under RLS", async () => {
    const vies = new FakeVies([errorReply("MS_UNAVAILABLE"), validWithRef("REF-B")]);
    const svc = service(vies);
    expect(
      await svc.checkPartyTaxId({
        orgId: B.orgId,
        partyTaxIdId: B.partyTaxIdId,
        requesterTaxId: REQUESTER,
      }),
    ).toMatchObject({ status: "unavailable" });
    clock.advance(5 * 60_000);
    // A's queue is empty; B's retry succeeds.
    expect(await svc.processRetries({ orgId: A.orgId })).toEqual({
      retried: [],
      expired: [],
      waiting: 0,
    });
    const run = await svc.processRetries({ orgId: B.orgId });
    expect(run.retried).toMatchObject([{ status: "valid", consultationRef: "REF-B" }]);
  });
});
