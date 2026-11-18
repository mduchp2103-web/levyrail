// REAL POSTGRES group: the personal data vault under role levyrail_app (brief 11, PR E).
import { randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  kekFromBytes,
  piiSubjectKeys,
  piiValues,
  readPii,
  shredSubject,
  storePii,
  withOrg,
} from "../src/index.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres } from "./pg.js";

const kek = kekFromBytes(randomBytes(32));

describePg("personal data vault (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ids = { A: "", B: "" };
  let valueA = "";

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    ids.A = await createOrg(pgx.admin, "A");
    ids.B = await createOrg(pgx.admin, "B");
    valueA = await withOrg(app, ids.A, (tx) =>
      storePii(tx, kek, ids.A, "party:1", "display_name", "fictional A"),
    );
    await withOrg(app, ids.B, (tx) =>
      storePii(tx, kek, ids.B, "party:1", "display_name", "fictional B"),
    );
  });

  afterAll(async () => {
    await pgx.close();
  });

  it("each org sees only its own keys and values", async () => {
    for (const k of ["A", "B"] as const) {
      const [keys, values] = await withOrg(app, ids[k], async (tx) => [
        await tx.select().from(piiSubjectKeys),
        await tx.select().from(piiValues),
      ]);
      expect(keys.map((r) => r.orgId)).toEqual([ids[k]]);
      expect(values.map((r) => r.orgId)).toEqual([ids[k]]);
    }
    await expect(withOrg(app, ids.B, (tx) => readPii(tx, kek, ids.B, valueA))).rejects.toThrow(
      /not found/,
    );
  });

  it("the app cannot change the key table directly, only shred through the function", async () => {
    await expectDbError(
      withOrg(app, ids.A, (tx) => tx.execute(sql`update pii_subject_keys set wrapped_dek = null`)),
      /permission denied/,
    );
    expect(
      await withOrg(app, ids.A, (tx) =>
        shredSubject(tx, ids.A, "party:1", {
          requestedBy: "dpo",
          reason: "erasure",
          at: new Date(),
        }),
      ),
    ).toBe("shredded");
    // B's subject with the same reference is untouched.
    expect(
      await withOrg(
        app,
        ids.B,
        async (tx) => (await tx.select().from(piiSubjectKeys))[0]?.shreddedAt ?? null,
      ),
    ).toBeNull();
  });

  it("an org cannot shred another org's subject key", async () => {
    const keyB = await withOrg(
      app,
      ids.B,
      async (tx) => (await tx.select().from(piiSubjectKeys))[0]?.id ?? "",
    );
    await expectDbError(
      withOrg(app, ids.A, (tx) =>
        tx.execute(sql`select shred_pii_subject(${keyB}::uuid, 'x', 'x', now())`),
      ),
      /not found/,
    );
  });
});
