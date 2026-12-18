// REAL POSTGRES: what the weekly report e-mail counts (ADR-027 §2.5, AC-W8, AC-W9), as the runtime
// role. AC-W8: an action created at Sunday 23:59:59.999 belongs to the week that ends, one at
// Monday 00:00:00.000 to the next, and a week across a year end is counted whole. AC-W9: one address
// that is a destination of two client orgs of one agency gets two e-mails, each with its own
// client's counts, and the agency org's own destination hears nothing about its clients.
import { withOrg } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Tenant,
  action,
  tenant,
  workflow,
} from "../../../packages/db/test/action-fixtures.js";
import { createOrg } from "../../../packages/db/test/fixtures.js";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import type { DeliveryAttempt } from "@levyrail/notify";
import { type MailMessage, sendChatDeliveries } from "../src/index.js";

// A Tuesday: the closed week is Monday 28 December 2026 to Monday 4 January 2027, across a year end.
const TUESDAY = new Date("2027-01-05T10:00:00Z");

describePg("what the weekly report e-mail counts (real Postgres)", () => {
  let pgx: FreshPostgres;
  let n = 0;
  const orgs: Record<"agency" | "c1" | "c2", Tenant> = {} as never;
  const shared = "owner@agency-clients.example";
  const own = "desk@agency.example";

  const makeOrg = async (name: string, parent: string | null) => {
    const id = await createOrg(pgx.admin, name, "seller", parent);
    return withOrg(pgx.app, id, (tx) => tenant(tx, name, 8, id));
  };
  const at = async (t: Tenant, when: string) => {
    const w = await withOrg(pgx.app, t.org, (tx) => workflow(tx, t, `w-${String(++n)}`));
    const a = await withOrg(pgx.app, t.org, (tx) => action(tx, t, w, `k-${String(n)}`));
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(
        sql`update actions set created_at = ${when}::timestamptz where id = ${a.id}::uuid`,
      );
    });
  };
  const listen = (t: Tenant, address: string) =>
    pgx.admin.execute(
      sql`insert into notification_destinations (id, org_id, channel, destination, events, enabled, created_at)
           values (gen_random_uuid(), ${t.org}::uuid, 'email', ${address}, array['weekly_report']::text[], true, now())`,
    );

  beforeAll(async () => {
    pgx = await freshPostgres();
    orgs.agency = await makeOrg("The Agency", null);
    orgs.c1 = await makeOrg("Client One", orgs.agency.org);
    orgs.c2 = await makeOrg("Client Two", orgs.agency.org);
    // Client One: two in the week (the first and the last millisecond of it), one at the Sunday
    // before and one at the Monday after (out), one across the year end (in).
    await at(orgs.c1, "2026-12-27T23:59:59.999Z"); // the week before: out
    await at(orgs.c1, "2026-12-28T00:00:00.000Z"); // the first instant of the week: in
    await at(orgs.c1, "2027-01-01T12:00:00.000Z"); // after the year end: in
    await at(orgs.c1, "2027-01-03T23:59:59.999Z"); // the last millisecond of the week: in
    await at(orgs.c1, "2027-01-04T00:00:00.000Z"); // the next week: out
    // Client Two: one in the week. The agency itself: two, which no client's mail may hold.
    await at(orgs.c2, "2026-12-30T09:00:00Z");
    await at(orgs.agency, "2026-12-29T09:00:00Z");
    await at(orgs.agency, "2026-12-31T09:00:00Z");
    await listen(orgs.c1, shared);
    await listen(orgs.c2, shared);
    await listen(orgs.agency, own);
  });
  afterAll(async () => {
    await pgx.close();
  });

  const ok = (id: string): DeliveryAttempt => ({
    provider: "email",
    outcome: "response",
    status: 200,
    body: { id },
  });

  it("AC-W8 and AC-W9: the week is whole across a year end, and each org's mail holds its own counts", async () => {
    await pgx.admin.execute(
      sql`insert into chat_deliveries
            (id, org_id, kind, channel, destination, source_id, prompt_id, status, attempt,
             created_at, expires_at, next_attempt_at)
          select gen_random_uuid(), o.org_id, 'weekly_report', 'email', o.destination,
                 gen_random_uuid(), null, 'pending', 0, now(), now() + interval '1 day', now() - interval '1 minute'
            from notification_destinations o where o.channel = 'email'`,
    );
    const sent: MailMessage[] = [];
    const report = await sendChatDeliveries({
      db: pgx.worker,
      email: (m) => {
        sent.push(m);
        return Promise.resolve(ok(`msg-${String(sent.length)}`));
      },
      dashboardOrigin: "https://app.example.com",
      now: () => TUESDAY,
    });
    expect(report).toMatchObject({ sent: 3, unknown: 0, failed: 0, retry: 0 });
    const mail = (name: string) => sent.filter((m) => m.text.includes(`Workspace: ${name}`));
    // Three of Client One's five actions are in the week; Client Two has one; the agency two.
    const [one, two, agency] = [mail("Client One"), mail("Client Two"), mail("The Agency")];
    expect([one.length, two.length, agency.length]).toEqual([1, 1, 1]);
    expect(one[0]?.text).toContain("Proposed: 3");
    expect(two[0]?.text).toContain("Proposed: 1");
    expect(agency[0]?.text).toContain("Proposed: 2");
    // One address, two e-mails, two keys; the agency's own address hears nothing of its clients.
    expect([one[0]?.to, two[0]?.to, agency[0]?.to]).toEqual([shared, shared, own]);
    expect(one[0]?.idempotencyKey).not.toBe(two[0]?.idempotencyKey);
    expect(one[0]?.text).not.toContain("Client Two");
    expect(two[0]?.text).not.toContain("Client One");
    expect(agency[0]?.text).not.toContain("Client");
    // The week named in the mail is the one across the year end.
    expect(one[0]?.text).toContain("2026-12-28");
    const states = await queryRows<{ status: string }>(
      pgx.admin,
      sql`select status from chat_deliveries where kind = 'weekly_report'`,
    );
    expect(states.map((s) => s.status)).toEqual(["sent", "sent", "sent"]);
  });
});
