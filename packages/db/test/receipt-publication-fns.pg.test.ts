// REAL POSTGRES: `setReceiptPublication` and `findPublicReceiptAction` (migration 0097; ADR-005
// §2.11, api-spec §6.6) under role levyrail_app. Two tenants (A, B) per case, each with its own
// site, agent, user, budget and keys. The rules of the database itself are tested in
// receipt-publications.pg.test.ts; here: what the two functions return and throw.
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  ReceiptPublicationError,
  actionEvents,
  actions,
  findPublicReceiptAction,
  jobs,
  newPublicReceiptId,
  receiptPublications,
  setReceiptPublication,
  verificationResults,
  withOrg,
} from "../src/index.js";
import { T0 } from "./action-fixtures.js";
import {
  type DelegatedTenant,
  delegatedTenant,
  reportDelegated,
  startDelegated,
} from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "./pg.js";

const ID = /^[A-Za-z0-9_-]{21}[AQgw]$/;

describePg("setReceiptPublication, findPublicReceiptAction (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
  });
  afterAll(async () => {
    await pgx.close();
  });

  const pair = async (): Promise<[DelegatedTenant, DelegatedTenant]> => {
    const k = String(++n);
    return [
      await delegatedTenant(pgx, `RfA${k}`, 1_000_000n),
      await delegatedTenant(pgx, `RfB${k}`, 1_000_000n),
    ];
  };
  /** A delegated action reported `succeeded`; with `verified`, also one public page check. */
  const made = async (t: DelegatedTenant, verified: boolean) => {
    const s = await startDelegated(app, t, t.keys[0], { plan: ["http_check"] });
    await reportDelegated(app, s, "succeeded");
    if (verified)
      await withOrg(pgx.admin, t.org, async (tx) => {
        const [job] = await tx
          .insert(jobs)
          .values({ orgId: t.org, kind: "verify", actionId: s.action, runAfter: T0 })
          .returning();
        const [row] = await tx
          .insert(verificationResults)
          .values({
            orgId: t.org,
            actionId: s.action,
            jobId: job?.id ?? "",
            check: "http_check",
            result: "pass",
            addressClass: "public",
            evidence: {},
            checkedAt: T0,
          })
          .returning();
        const [a] = await tx.select().from(actions).where(eq(actions.id, s.action));
        await tx.insert(actionEvents).values({
          orgId: t.org,
          actionId: s.action,
          axis: "verification",
          fromStatus: a?.verificationStatus ?? "",
          toStatus: "VERIFIED",
          actorKind: "system",
          source: "verifier",
          data: { results: [row?.id ?? ""] },
          occurredAt: T0,
        });
        await tx.execute(sql`select finish_job(${job?.id ?? ""}::uuid, 'cancelled', null)`);
      });
    return s.action;
  };
  const set = (t: DelegatedTenant, actionId: string, isPublic: boolean, publicId?: string) =>
    withOrg(app, t.org, (tx) =>
      setReceiptPublication(tx, {
        actionId,
        userId: t.user,
        public: isPublic,
        ...(publicId === undefined ? {} : { publicId }),
      }),
    );
  const refusal = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (e) {
      return e instanceof ReceiptPublicationError ? e.code : e;
    }
    return "no error";
  };
  const count = async (actionId: string) =>
    (
      await pgx.admin
        .select({ id: receiptPublications.id })
        .from(receiptPublications)
        .where(eq(receiptPublications.actionId, actionId))
    ).length;

  it("mints an id of the right form, returns the standing state, and the lookup finds exactly that id", async () => {
    const [a, b] = await pair();
    const seen: string[] = [];
    for (const t of [a, b]) {
      const id = await made(t, true);
      const before = Date.now();
      const on = await set(t, id, true);
      expect(on.public).toBe(true);
      expect(on.publicId).toMatch(ID);
      expect(on.occurredAt.getTime()).toBeGreaterThanOrEqual(before - 60_000);
      expect(on.occurredAt.getTime()).toBeLessThanOrEqual(Date.now() + 60_000);
      const pid = on.publicId ?? "";
      seen.push(pid);
      expect(await findPublicReceiptAction(app, pid)).toEqual({ orgId: t.org, actionId: id });
      // The same call again: the same id and time, nothing written; a given id is not used.
      expect(await set(t, id, true)).toEqual(on);
      expect(await set(t, id, true, newPublicReceiptId())).toEqual(on);
      expect(await count(id)).toBe(1);
      const off = await set(t, id, false);
      expect(off).toMatchObject({ public: false, publicId: null });
      expect(off.occurredAt.getTime()).toBeGreaterThanOrEqual(on.occurredAt.getTime());
      expect(await set(t, id, false)).toEqual(off);
      expect(await findPublicReceiptAction(app, pid)).toBeNull();
      // Published again with an id the caller chose.
      const chosen = newPublicReceiptId();
      expect(await set(t, id, true, chosen)).toMatchObject({ public: true, publicId: chosen });
      expect(await findPublicReceiptAction(app, chosen)).toEqual({ orgId: t.org, actionId: id });
      expect(await findPublicReceiptAction(app, pid)).toBeNull();
    }
    expect(new Set(seen).size).toBe(2);
  });

  it("every refusal of the database is a ReceiptPublicationError with its code, and writes nothing", async () => {
    const [a, b] = await pair();
    for (const [t, other] of [
      [a, b],
      [b, a],
    ] as const) {
      const good = await made(t, true);
      const plain = await made(t, false);
      const theirs = await made(other, true);
      expect(await refusal(set(t, plain, true))).toBe("not_publishable");
      expect(await refusal(set(t, theirs, true))).toBe("action_not_found");
      expect(await refusal(set(t, theirs, false))).toBe("action_not_found");
      expect(await refusal(set(t, crypto.randomUUID(), true))).toBe("action_not_found");
      for (const bad of ["", "x", `${newPublicReceiptId()}A`, "!".repeat(22)])
        expect(await refusal(set(t, good, true, bad))).toBe("public_id_invalid");
      for (const id of [good, plain, theirs]) expect(await count(id)).toBe(0);
      // Not one of the codes: the session's user is not of this org. The error stays what it was.
      const stranger = await refusal(
        withOrg(app, t.org, (tx) =>
          setReceiptPublication(tx, { actionId: good, userId: other.user, public: true }),
        ),
      );
      expect(stranger).toBeInstanceOf(Error);
      expect(stranger).not.toBeInstanceOf(ReceiptPublicationError);
    }
  });

  it("the lookup answers null for anything that is not a live public id, without an error", async () => {
    const [a, b] = await pair();
    const id = await made(a, true);
    const other = await made(b, true);
    const pa = (await set(a, id, true)).publicId ?? "";
    const pb = (await set(b, other, true)).publicId ?? "";
    for (const bad of [
      "",
      "x",
      pa.slice(0, 21),
      `${pa}A`,
      `${pa.slice(0, 21)}\0`,
      "\0".repeat(22),
      "'; select 1; --       ",
      newPublicReceiptId(),
    ])
      expect(await findPublicReceiptAction(app, bad), JSON.stringify(bad)).toBeNull();
    // Inside a tenant's session too: the lookup does not depend on the org of the session.
    expect(await withOrg(app, b.org, (tx) => findPublicReceiptAction(tx, pa))).toEqual({
      orgId: a.org,
      actionId: id,
    });
    expect(await findPublicReceiptAction(app, pb)).toEqual({ orgId: b.org, actionId: other });
  });
});
