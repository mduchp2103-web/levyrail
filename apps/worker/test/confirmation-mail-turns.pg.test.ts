// REAL POSTGRES: e-mails that will never be sent (their request is closed) take their org's turns, so many of
// them do not hold back another org's e-mail (ADR-034 §3.2, R7-9). Two agencies with a client org each.
import { requestClientConfirmation, withOrg } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Client, confirmationWorld } from "../../../packages/db/test/confirmation-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { CONFIRMATION_MAIL_BATCH, sendConfirmationMails } from "../src/confirmation-mail.js";

describePg("closed requests of one org beside another org's e-mail (real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: Awaited<ReturnType<typeof confirmationWorld>>;
  beforeAll(async () => {
    pgx = await freshPostgres();
    w = await confirmationWorld(pgx, "Mt");
  });
  afterAll(async () => {
    await pgx.close();
  });
  const ask = async (t: Client, email: string) => {
    const userId = await w.agent(t, "admin");
    await w.address(t, userId, email);
    const receiptId = await w.verification(t);
    const r = await withOrg(pgx.app, t.org, (tx) =>
      requestClientConfirmation(tx, { userId, kind: "verification", receiptId }),
    );
    if (r.outcome !== "requested") throw new Error(r.outcome);
    return r.requestId;
  };

  it("the other org's goes out in the same pass", async () => {
    const [A, B] = await w.clients();
    const n = CONFIRMATION_MAIL_BATCH + 5;
    await w.raw(sql`with r as (insert into confirmation_requests (id, org_id, action_id, receipt_version,
          requested_by_user_id, email_checked_at, status, created_at, expires_at, closed_at)
        select gen_random_uuid(), ${A.org}::uuid, gen_random_uuid(), 1, gen_random_uuid(), now(), 'voided',
               now() - interval '1 hour', now() + interval '1 day', now() from generate_series(1, ${n})
        returning id, org_id, created_at)
      insert into confirmation_request_mails (request_id, org_id, next_attempt_at)
        select id, org_id, created_at from r`); // prettier-ignore
    await ask(B, "b@example.test");
    const to: string[] = [];
    const report = await sendConfirmationMails({
      db: pgx.worker,
      appOrigin: "https://app.example.com",
      email: (m) => {
        to.push(m.to);
        return Promise.resolve({
          provider: "email",
          outcome: "response",
          status: 200,
          body: { id: "msg-1" },
        });
      },
    });
    expect(to).toEqual(["b@example.test"]);
    expect(report).toEqual({
      sent: 1,
      retry: 0,
      unknown: 0,
      failed: CONFIRMATION_MAIL_BATCH - 1,
      unrecorded: 0,
    });
  });
});
