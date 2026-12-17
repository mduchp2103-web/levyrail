// REAL POSTGRES: the worker's weekly report e-mail (ADR-027 §2.3 and §2.5, AC-W3, AC-W4, AC-D4,
// AC-D10) as the runtime role. Two orgs, each with its own site, agent, actions and address. The
// provider is a function of the test: nothing leaves the machine. The clock of the week is the
// test's (a Tuesday), the claim and the queue's window are the database's.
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
import { withOrg } from "@levyrail/db";
import type { DeliveryAttempt } from "@levyrail/notify";
import { type MailMessage, closedWeek, sendChatDeliveries } from "../src/index.js";
import { chatSendSettings } from "../src/main.js";

const TUESDAY = new Date("2026-12-15T10:00:00Z");

describePg("the weekly report e-mail as the worker (real Postgres)", () => {
  let pgx: FreshPostgres;
  const orgs: Record<"A" | "B", Tenant> = {} as never;
  const address = { A: "owner@a.example", B: "owner@b.example" };
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    for (const k of ["A", "B"] as const) {
      const id = await createOrg(pgx.admin, `Org ${k}`);
      orgs[k] = await withOrg(pgx.app, id, (tx) => tenant(tx, `Org ${k}`, 8, id));
      await pgx.admin.execute(
        sql`insert into notification_destinations (id, org_id, channel, destination, events, enabled, created_at)
             values (gen_random_uuid(), ${id}::uuid, 'email', ${address[k]}, array['weekly_report']::text[], true, now())`,
      );
    }
    // Org A had three actions in the closed week (7 to 14 December), org B one, and one is after it.
    const at = async (k: "A" | "B", when: string) => {
      const t = orgs[k];
      const w = await withOrg(pgx.app, t.org, (tx) => workflow(tx, t, `w-${String(++n)}`));
      const a = await withOrg(pgx.app, t.org, (tx) => action(tx, t, w, `k-${String(n)}`));
      await pgx.admin.transaction(async (tx) => {
        await tx.execute(sql`set local session_replication_role = replica`);
        await tx.execute(
          sql`update actions set created_at = ${when}::timestamptz where id = ${a.id}::uuid`,
        );
      });
    };
    for (const d of ["2026-12-07T09:00:00Z", "2026-12-10T09:00:00Z", "2026-12-13T23:59:00Z"])
      await at("A", d);
    await at("B", "2026-12-08T09:00:00Z");
    await at("A", "2026-12-14T00:00:00Z"); // after the week: not in the mail
  });
  afterAll(async () => {
    await pgx.close();
  });

  /** One due `weekly_report` row per org, as the queue would have made it. */
  const queueBoth = () =>
    pgx.admin.execute(
      sql`insert into chat_deliveries
            (id, org_id, kind, channel, destination, source_id, prompt_id, status, attempt,
             created_at, expires_at, next_attempt_at)
          select gen_random_uuid(), o.org_id, 'weekly_report', 'email', o.destination,
                 gen_random_uuid(), null, 'pending', 0, now(), now() + interval '1 day', now() - interval '1 minute'
            from notification_destinations o where o.channel = 'email'`,
    );
  const rows = () =>
    queryRows<{ org_id: string; status: string; reason: string | null; ref: string | null }>(
      pgx.admin,
      sql`select org_id, status, failure_reason as reason, provider_message_id as ref
            from chat_deliveries where kind = 'weekly_report' order by destination`,
    );
  const ok = (id: string): DeliveryAttempt => ({
    provider: "email",
    outcome: "response",
    status: 200,
    body: { id },
  });

  it("the closed week is the one before the week of the claim, from Monday 00:00 to Monday 00:00 UTC", () => {
    for (const [now, from] of [
      ["2026-12-15T10:00:00Z", "2026-12-07"],
      ["2026-12-14T07:00:00Z", "2026-12-07"],
      ["2026-12-16T06:59:59Z", "2026-12-07"],
      ["2026-12-21T07:00:00Z", "2026-12-14"],
      ["2026-12-20T23:59:59Z", "2026-12-07"],
      ["2026-12-21T00:00:00.000Z", "2026-12-14"],
      ["2026-12-20T23:59:59.999Z", "2026-12-07"],
      ["2027-01-04T07:00:00Z", "2026-12-28"],
    ] as const) {
      const w = closedWeek(new Date(now));
      expect(w.start).toBe(from);
      expect(w.to.getTime() - w.from.getTime()).toBe(7 * 86_400_000);
      expect(w.to.getUTCDay()).toBe(1);
    }
  });

  it("each org gets its own week, no other org's name or number, with the delivery id as the key; an unknown is never sent again", async () => {
    await queueBoth();
    const sent: MailMessage[] = [];
    const email = (m: MailMessage): Promise<DeliveryAttempt> => {
      sent.push(m);
      // Org B's provider answers 500: the mail may exist, so it is unknown and never sent again.
      return Promise.resolve(
        m.to === address.A
          ? ok("msg-a-1")
          : { provider: "email", outcome: "response", status: 500, body: null },
      );
    };
    const report = await sendChatDeliveries({
      db: pgx.worker,
      email,
      dashboardOrigin: "https://app.example.com",
      now: () => TUESDAY,
    });
    expect(report).toMatchObject({ sent: 1, unknown: 1, failed: 0, retry: 0 });
    const a = sent.find((m) => m.to === address.A);
    const b = sent.find((m) => m.to === address.B);
    expect(a?.text).toContain("Org A");
    expect(a?.text).not.toContain("Org B");
    expect(b?.text).toContain("Org B");
    expect(b?.text).not.toContain("Org A");
    // Three actions of A in the week (the fourth is after it); one of B.
    expect(a?.text).toContain("Proposed: 3");
    expect(b?.text).toContain("Proposed: 1");
    expect(a?.text).toContain("2026-12-07");
    expect(a?.idempotencyKey).not.toBe(b?.idempotencyKey);
    expect(a?.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/);
    const got = await rows();
    expect(got.find((r) => r.org_id === orgs.A.org)).toMatchObject({
      status: "sent",
      ref: "msg-a-1",
    });
    expect(got.find((r) => r.org_id === orgs.B.org)).toMatchObject({ status: "unknown" });
    // Another pass sends nothing: a sent row is done, an unknown one is never claimed again.
    const again = await sendChatDeliveries({
      db: pgx.worker,
      email,
      dashboardOrigin: "https://app.example.com",
      now: () => TUESDAY,
    });
    expect(again).toMatchObject({ sent: 0, unknown: 0, retry: 0, failed: 0 });
    expect(sent).toHaveLength(2);
  });

  it("without a provider the row ends channel_not_available with no call, and a provider that throws leaves it unknown", async () => {
    await pgx.admin.execute(
      sql`update chat_deliveries set status = 'failed', failure_reason = 'test_reset',
                 finished_at = clock_timestamp() where status in ('pending','retry')`,
    );
    await queueBoth();
    const off = await sendChatDeliveries({
      db: pgx.worker,
      dashboardOrigin: "https://app.example.com",
      now: () => TUESDAY,
    });
    expect(off.failed).toBe(2);
    await queueBoth();
    let calls = 0;
    const boom = (): Promise<DeliveryAttempt> => {
      calls++;
      return Promise.reject(new Error("socket hang up"));
    };
    const r = await sendChatDeliveries({
      db: pgx.worker,
      email: boom,
      dashboardOrigin: "https://app.example.com",
      now: () => TUESDAY,
    });
    expect(calls).toBe(2);
    expect(r.unknown).toBe(2);
  });

  it("a text that cannot be built is a retry that called nothing (nothing left this process)", async () => {
    await pgx.admin.execute(
      sql`update chat_deliveries set status = 'failed', failure_reason = 'test_reset',
                 finished_at = clock_timestamp() where status in ('pending','retry')`,
    );
    await queueBoth();
    let calls = 0;
    const r = await sendChatDeliveries({
      db: pgx.worker,
      email: () => {
        calls++;
        return Promise.resolve(ok("never"));
      },
      dashboardOrigin: "https://app.example.com",
      now: () => {
        throw new Error("clock failed");
      },
    });
    expect(calls).toBe(0);
    expect(r).toMatchObject({ retry: 2, sent: 0, unknown: 0 });
  });

  it("each class of the provider's answer ends in its own state through the worker (AC-D10), and the claim is committed before the call (AC-D4)", async () => {
    const cases: [string, DeliveryAttempt, string][] = [
      ["connect", { provider: "email", outcome: "network_error", stage: "connect" }, "retry"],
      [
        "429 with a wait",
        { provider: "email", outcome: "response", status: 429, body: null, retryAfterSeconds: 120 },
        "retry",
      ],
      ["4xx", { provider: "email", outcome: "response", status: 422, body: {} }, "failed"],
      ["409", { provider: "email", outcome: "response", status: 409, body: {} }, "unknown"],
      ["a 65-character id", ok("x".repeat(65)), "unknown"],
      ["an id with a space", ok("a b"), "unknown"],
      [
        "a cut answer",
        { provider: "email", outcome: "network_error", stage: "after_connect" },
        "unknown",
      ],
    ];
    for (const [name, attempt, want] of cases) {
      await pgx.admin.transaction(async (tx) => {
        await tx.execute(sql`set local session_replication_role = replica`);
        await tx.execute(sql`delete from chat_deliveries where kind = 'weekly_report'`);
      });
      await queueBoth();
      const during: string[] = [];
      const email = async (): Promise<DeliveryAttempt> => {
        // The provider double reads the queue: the claim is committed, so the row already reads
        // `unknown` (rule 5) and not `pending`.
        during.push(...(await rows()).map((r) => r.status));
        return attempt;
      };
      await sendChatDeliveries({
        db: pgx.worker,
        email,
        dashboardOrigin: "https://app.example.com",
        now: () => TUESDAY,
      });
      expect(
        (await rows()).map((r) => r.status),
        name,
      ).toEqual([want, want]);
      expect(during, name).toContain("unknown");
      expect(during, name).not.toContain("pending");
    }
  });

  it("without a clock of the test, the week is the one closed by the database's clock", async () => {
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(sql`delete from chat_deliveries where kind = 'weekly_report'`);
    });
    await queueBoth();
    const [t] = await queryRows<{ t: Date }>(pgx.admin, sql`select clock_timestamp() as t`);
    const mails: string[] = [];
    await sendChatDeliveries({
      db: pgx.worker,
      email: (m) => {
        mails.push(m.text);
        return Promise.resolve(ok("db-clock"));
      },
      dashboardOrigin: "https://app.example.com",
    });
    expect(mails).toHaveLength(2);
    const w = closedWeek(new Date(t?.t ?? 0));
    for (const text of mails) expect(text).toContain(`Period: ${w.start} to `);
  });

  it("the process settings send through the Resend call with the configured sender, and without a provider the row ends channel_not_available", async () => {
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(sql`delete from chat_deliveries where kind = 'weekly_report'`);
    });
    await queueBoth();
    const bodies: { to: string[]; from: string }[] = [];
    const fake = ((_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(init.body as string) as { to: string[]; from: string });
      return Promise.resolve(new Response(JSON.stringify({ id: "r-1" }), { status: 200 }));
    }) as unknown as typeof fetch;
    const on = chatSendSettings(
      {
        chatSender: null,
        emailSender: {
          apiKey: "re_abcdefghijklmnop1234",
          from: "Levyrail <login@mail.example.com>",
          appOrigin: "https://app.example.com",
        },
      },
      fake,
    );
    const r = await on.run(pgx.worker);
    expect(r).toMatchObject({ sent: 2 });
    expect(bodies.map((b) => b.to[0]).sort()).toEqual([address.A, address.B]);
    expect(bodies.every((b) => b.from === "Levyrail <login@mail.example.com>")).toBe(true);
    // No provider: the row ends channel_not_available and nothing is called.
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(sql`delete from chat_deliveries where kind = 'weekly_report'`);
    });
    await queueBoth();
    bodies.length = 0;
    const off = await chatSendSettings({ chatSender: null, emailSender: null }, fake).run(
      pgx.worker,
    );
    expect(off.failed).toBe(2);
    expect(bodies).toHaveLength(0);
    expect((await rows()).map((r) => r.reason)).toEqual([
      "channel_not_available",
      "channel_not_available",
    ]);
  });
});
