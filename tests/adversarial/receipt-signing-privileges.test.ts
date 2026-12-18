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
    // The routine's direct EXECUTE grants, its owner aside: a role that only inherits the right
    // (a member of levyrail_worker, such as another test file's temporary role) is not a grant.
    const { rows } = await pg.adminPool.query<{ role: string }>(
      `select r.rolname as role
         from pg_catalog.pg_proc p
         cross join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
         join pg_catalog.pg_roles r on r.oid = a.grantee
        where p.oid = $1::regprocedure and a.privilege_type = 'EXECUTE'
          and a.grantee <> p.proowner
        order by r.rolname`,
      [routine],
    );
    expect(rows).toEqual([{ role: "levyrail_worker" }]);

    const { rows: publicGrants } = await pg.adminPool.query(
      `select 1
         from pg_catalog.pg_proc p
         cross join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
        where p.oid = $1::regprocedure and a.grantee = 0 and a.privilege_type = 'EXECUTE'`,
      [routine],
    );
    expect(publicGrants).toEqual([]);
  });
});
