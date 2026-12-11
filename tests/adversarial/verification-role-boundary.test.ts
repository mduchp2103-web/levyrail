import { afterAll, beforeAll, expect, it } from "vitest";
import { describePg, freshPostgres } from "../../packages/db/test/pg.js";

const roles = [
  { role: "levyrail_app", canRecord: false },
  { role: "levyrail_auth", canRecord: false },
  { role: "levyrail_worker", canRecord: true },
];

describePg("verification evidence privileges (ADR-015, #689)", () => {
  let pg: Awaited<ReturnType<typeof freshPostgres>>;
  beforeAll(async () => {
    pg = await freshPostgres();
  });
  afterAll(async () => {
    await pg?.close();
  });

  it.each(roles)("$role can record through the function: $canRecord", async ({ role, canRecord }) => {
    const { rows } = await pg.adminPool.query<{ can_record: boolean }>(
      `select has_function_privilege($1, 'public.record_verification(uuid,uuid,jsonb,timestamptz)',
                                     'EXECUTE') as can_record`,
      [role],
    );
    expect(rows).toEqual([{ can_record: canRecord }]);
  });

  it.each(roles)("$role has no direct evidence write privileges", async ({ role }) => {
    const { rows } = await pg.adminPool.query<{ privilege: string; allowed: boolean }>(
      `select privilege,
              case when privilege in ('INSERT', 'UPDATE')
                   then has_any_column_privilege($1, 'public.verification_results', privilege)
                   else has_table_privilege($1, 'public.verification_results', privilege)
              end as allowed
         from unnest(array['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) as p(privilege)
        order by privilege`,
      [role],
    );
    expect(rows).toEqual([
      { privilege: "DELETE", allowed: false },
      { privilege: "INSERT", allowed: false },
      { privilege: "TRUNCATE", allowed: false },
      { privilege: "UPDATE", allowed: false },
    ]);
  });
});
