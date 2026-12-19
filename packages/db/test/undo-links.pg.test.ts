// REAL POSTGRES: the live undo of an action as the action object reads it (ADR-020 §2.3, §3.6):
// `undo` is the id of the live undo (pending or authorized, and not FAILED), `undone_by` that id
// once its verification is VERIFIED. Read in the credential's org only. Tenants A and B, each with
// two sites. Undo states past PENDING are set with triggers off (as in agent-verified-rate): this
// tests the read, not the transitions, which undo-original and undo-dispatch cover.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { readUndoLinks, withOrg } from "../src/index.js";
import { type FreshPostgres, describePg, freshPostgres } from "./pg.js";
import { type Action, type UndoTenant, undoFixtures } from "./undo-fixtures.js";

describePg("the live undo of an action (ADR-020 §3.6, real Postgres)", () => {
  let pgx: FreshPostgres;
  const fx = undoFixtures(() => pgx);
  const ten = {} as Record<"A" | "B", UndoTenant>;

  beforeAll(async () => {
    pgx = await freshPostgres();
    ten.A = await fx.undoTenant("UlA");
    ten.B = await fx.undoTenant("UlB");
  });
  afterAll(async () => {
    await pgx.close();
  });

  /** Sets the undo's three axes as stored, the event triggers off. */
  const setAxes = (u: Action, auth: string, exec: string, ver: string) =>
    pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(
        sql`update actions set authorization_status = ${auth}, execution_status = ${exec},
              verification_status = ${ver} where id = ${u.id}::uuid`,
      );
    });
  const links = (t: UndoTenant, ids: string[]) =>
    withOrg(pgx.app, t.org, (tx) => readUndoLinks(tx, t.org, ids));

  it("pending, then VERIFIED: undo is set at once, undone_by only once VERIFIED; per org", async () => {
    const oA = await fx.cmsOriginal(ten.A, "SUCCEEDED");
    const oB = await fx.cmsOriginal(ten.B, "SUCCEEDED");
    const plain = await fx.cmsOriginal(ten.A, "SUCCEEDED");
    const uA = await fx.cmsUndo(ten.A, oA);
    const uB = await fx.cmsUndo(ten.B, oB);
    expect(await links(ten.A, [oA.id, plain.id, uA.id])).toEqual(
      new Map([[oA.id, { undo: uA.id, undoneBy: null }]]),
    );
    expect(await links(ten.B, [oB.id])).toEqual(
      new Map([[oB.id, { undo: uB.id, undoneBy: null }]]),
    );
    // Executed but not yet verified, or verified FAILED or UNKNOWN: live, not undone (§2.3).
    for (const ver of ["NOT_CHECKED", "FAILED", "UNKNOWN"]) {
      await setAxes(uA, "AUTHORIZED", "SUCCEEDED", ver);
      expect((await links(ten.A, [oA.id])).get(oA.id), ver).toEqual({
        undo: uA.id,
        undoneBy: null,
      });
    }
    await setAxes(uA, "AUTHORIZED", "SUCCEEDED", "VERIFIED");
    expect((await links(ten.A, [oA.id])).get(oA.id)).toEqual({ undo: uA.id, undoneBy: uA.id });
    // An execution whose outcome is unknown stays live (rule 5).
    await setAxes(uB, "AUTHORIZED", "UNKNOWN", "NOT_CHECKED");
    expect((await links(ten.B, [oB.id])).get(oB.id)).toEqual({ undo: uB.id, undoneBy: null });
  });

  it("not live: rejected, denied, expired, cancelled, invalidated, or FAILED execution", async () => {
    for (const [auth, exec] of <[string, string][]>[
      ["REJECTED", "NOT_STARTED"],
      ["DENIED", "NOT_STARTED"],
      ["EXPIRED", "NOT_STARTED"],
      ["CANCELLED", "NOT_STARTED"],
      ["INVALIDATED", "NOT_STARTED"],
      ["AUTHORIZED", "FAILED"],
    ]) {
      const o = await fx.cmsOriginal(ten.A, "SUCCEEDED");
      const u = await fx.cmsUndo(ten.A, o);
      await setAxes(u, auth, exec, "NOT_CHECKED");
      expect(await links(ten.A, [o.id]), `${auth}/${exec}`).toEqual(new Map());
    }
  });

  it("the credential's org only: another org's action reads nothing, also on a connection that sees every org", async () => {
    const oA = await fx.cmsOriginal(ten.A, "SUCCEEDED");
    const uA = await fx.cmsUndo(ten.A, oA);
    expect(await links(ten.B, [oA.id])).toEqual(new Map());
    expect(await readUndoLinks(pgx.admin, ten.B.org, [oA.id])).toEqual(new Map());
    expect((await readUndoLinks(pgx.admin, ten.A.org, [oA.id])).get(oA.id)?.undo).toBe(uA.id);
    expect(await links(ten.A, [])).toEqual(new Map());
  });
});
