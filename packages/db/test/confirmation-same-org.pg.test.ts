// REAL POSTGRES: the tenant check of two tables of ADR-034 §3 (migrations 0170 and 0174). Their only
// writers take the org from a row they have checked, so the trigger is the second line: these rows are
// written by the owner role. Each refusal names its column: without the signature's own trigger the
// queue of the evidence packs would refuse the row too, over another column.
import { type SQL, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { confirmReceiptAsAgency, withOrg } from "../src/index.js";
import { type Client, confirmationWorld } from "./confirmation-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

describePg("a confirmation's rows hold references of their own org only (real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: Awaited<ReturnType<typeof confirmationWorld>>;
  let tenants: { own: Client; other: Client; user: string; otherUser: string }[];

  beforeAll(async () => {
    pgx = await freshPostgres();
    w = await confirmationWorld(pgx, "Cs");
    const [A, B] = await w.clients();
    const [a, b] = [await w.agent(A), await w.agent(B)];
    tenants = [
      { own: A, other: B, user: a, otherUser: b },
      { own: B, other: A, user: b, otherUser: a },
    ];
  });
  afterAll(async () => {
    await pgx.close();
  });

  const owner = (q: SQL) => queryRows<{ org_id: string }>(pgx.admin, q);

  it("a client's address is set by a user of that org, on insert and on update", async () => {
    const no = /set_by_user_id belongs to another organization/;
    const insert = (org: string, user: string) =>
      owner(sql`insert into client_confirmation_emails (org_id, email, set_by_user_id, set_at, code_hmac, code_expires_at)
                values (${org}::uuid, 'client@example.test', ${user}::uuid, now(), repeat('c', 64), now() + interval '10 minutes')
                returning org_id`);
    for (const { own, user, otherUser } of tenants) {
      await expectDbError(insert(own.org, otherUser), no);
      expect(await insert(own.org, user)).toEqual([{ org_id: own.org }]);
      await expectDbError(
        owner(
          sql`update client_confirmation_emails set set_by_user_id = ${otherUser}::uuid where org_id = ${own.org}::uuid`,
        ),
        no,
      );
    }
  });

  it("a signature is stored under the org of its confirmation", async () => {
    for (const { own, other, user } of tenants) {
      const receiptId = await w.verification(own);
      const r = await withOrg(pgx.app, own.org, (tx) =>
        confirmReceiptAsAgency(tx, {
          userId: user,
          kind: "verification",
          receiptId,
          withdraws: null,
        }),
      );
      if (r.outcome !== "recorded") throw new Error(r.outcome);
      const insert = (org: string) =>
        owner(sql`insert into confirmation_signatures (id, org_id, confirmation_id, kid, payload, payload_sha256, signature)
                  values (gen_random_uuid(), ${org}::uuid, ${r.confirmationId}::uuid, ${w.kid}, '\\x7b7d',
                          sha256('\\x7b7d'), decode(repeat('22', 64), 'hex')) returning org_id`);
      await expectDbError(insert(other.org), /confirmation_id belongs to another organization/);
      expect(await insert(own.org)).toEqual([{ org_id: own.org }]);
    }
  });
});
