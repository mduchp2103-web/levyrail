import { beforeAll, expect, it } from "vitest";
import { describePg, freshPostgres } from "../../packages/db/test/pg.js";

const routines = [
  "public.receipt_sign_input(uuid,uuid)",
  "public.record_receipt_signature(uuid,uuid,bytea,bytea,text,bytea,timestamptz)",
];

describePg("receipt signing permissions (ADR-018a)", () => {
  let pg: Awaited<ReturnType<typeof freshPostgres>>;

  beforeAll(async () => {
    pg = await freshPostgres();
    return () => pg.close();
  });

  it.each(routines)("grants %s to the worker runtime only", async (routine) => {
    const { rows } = await pg.adminPool.query<{ role: string; allowed: boolean }>(
      `select role, has_function_privilege(role, $1, 'EXECUTE') as allowed
         from unnest(array['levyrail_app', 'levyrail_auth', 'levyrail_worker']) as r(role)
         order by role`,
      [routine],
    );
    expect(rows).toEqual([
      { role: "levyrail_app", allowed: false },
      { role: "levyrail_auth", allowed: false },
      { role: "levyrail_worker", allowed: true },
    ]);
  });
});
