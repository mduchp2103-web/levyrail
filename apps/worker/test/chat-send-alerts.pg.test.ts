// REAL POSTGRES: the worker sends the alerts that migration 0100 queues (F2-c3; f2 spec §5; hard
// rules 2, 5 and 6; ADR-010 §2.4) as the runtime role. A fresh pair of tenants per case, each with
// its own Telegram chat, Slack channel and e-mail address listening to every alert. The provider
// is a function of the test: nothing leaves the machine.
import { randomUUID } from "node:crypto";
import {
  type Db,
  actionEvents,
  actions,
  apiKeys,
  jobs,
  recordVerificationMismatch,
  scanAnomalies,
  setKillSwitch,
  verificationResults,
  withOrg,
  writeNotificationSettings,
} from "@levyrail/db";
import type { DeliveryAttempt, TelegramMessage } from "@levyrail/notify";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { T0, hex } from "../../../packages/db/test/action-fixtures.js";
import {
  type DelegatedTenant,
  delegatedTenant,
  reportDelegated,
  startDelegated,
} from "../../../packages/db/test/delegated-fixtures.js";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import { type TelegramSend, sendChatDeliveries } from "../src/index.js";

type K = "A" | "B";
const KS = ["A", "B"] as const;
const ORIGIN = "https://app.example.test";
const EVENTS = ["anomaly_alert", "kill_switch_on", "verification_mismatch"];
const ok = (id: number): DeliveryAttempt => ({
  provider: "telegram",
  outcome: "response",
  status: 200,
  body: { ok: true, result: { message_id: id } },
});

describePg("the worker sends the chat alerts of 0100 (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  let admin: Db;
  const ten = {} as Record<K, DelegatedTenant>;
  const chat = {} as Record<K, string>;
  let n = 0;
  let calls: { chatId: string; message: TelegramMessage }[] = [];
  const provider =
    (answer: (i: number) => DeliveryAttempt): TelegramSend =>
    (chatId, message) => {
      calls.push({ chatId, message });
      return Promise.resolve(answer(calls.length));
    };
  const run = (telegram: TelegramSend | undefined, db: Db = app) =>
    sendChatDeliveries({ db, telegram, dashboardOrigin: ORIGIN });

  beforeAll(async () => {
    pgx = await freshPostgres();
    ({ app, admin } = pgx);
  });
  afterAll(async () => {
    await pgx.close();
  });
  const tenantWithDestinations = async (k: string) => {
    const t = await delegatedTenant(pgx, `Al${k}${String(n)}`, 1_000_000n);
    await withOrg(app, t.org, (tx) =>
      writeNotificationSettings(tx, {
        userId: t.user,
        chatEnabled: true,
        chatCeiling: null,
        destinations: [],
      }),
    );
    const id = `9${String(n)}0${k === "A" ? "1" : k === "B" ? "2" : "3"}`;
    for (const [channel, destination] of [
      ["telegram", id],
      ["slack", `C0${k}${String(n)}`],
      ["email", `ops-${k.toLowerCase()}${String(n)}@example.com`],
    ])
      await admin.execute(sql`
        insert into notification_destinations (id, org_id, channel, destination, events, enabled, created_at)
        values (gen_random_uuid(), ${t.org}::uuid, ${channel}, ${destination},
                ${sql.raw(`array[${EVENTS.map((e) => `'${e}'`).join(",")}]::text[]`)}, true, now())`);
    return { t, id };
  };
  beforeEach(async () => {
    calls = [];
    n += 1;
    // Whatever an earlier case left due is closed, so each case sees only its own deliveries.
    await admin.execute(
      sql`update chat_deliveries set status = 'failed', failure_reason = 'test_reset',
                 finished_at = clock_timestamp()
           where status in ('pending', 'retry')`,
    );
    for (const k of KS) {
      const { t, id } = await tenantWithDestinations(k);
      ten[k] = t;
      chat[k] = id;
    }
  });

  const rows = (org: string) =>
    queryRows<{
      kind: string;
      channel: string;
      source: string;
      status: string;
      attempt: number;
      reason: string | null;
      ref: string | null;
    }>(
      admin,
      sql`select kind, channel, source_id as source, status, attempt, failure_reason as reason,
                 provider_message_id as ref
            from chat_deliveries where org_id = ${org}::uuid order by kind, channel`,
    );
  const telegramRows = async (org: string) =>
    (await rows(org)).filter((r) => r.channel === "telegram");
  const links = (m: TelegramMessage) =>
    m.reply_markup.inline_keyboard.flat().flatMap((b) => b.url ?? []);
  const switchOn = (t: DelegatedTenant, apiKeyId: string | null = null) =>
    setKillSwitch(app, t.org, {
      userId: t.user,
      scope: apiKeyId === null ? "org" : "api_key",
      apiKeyId,
      state: "on",
      reason: `secret reason ${t.org}`,
    });
  const idOf = async (q: ReturnType<typeof sql>) =>
    (await queryRows<{ id: string }>(admin, q))[0]?.id ?? "";
  /** A delegated action of t reported done whose read-back then failed (as in 0100's test). */
  const mismatch = async (t: DelegatedTenant) => {
    const s = await startDelegated(app, t, t.keys[1], { plan: ["http_check"] });
    await reportDelegated(app, s, "succeeded");
    // The evidence is written by the owner (0107: the app's role cannot); the mismatch itself
    // is recorded by the app's role, as before.
    const seq = await withOrg(admin, t.org, async (tx) => {
      const [job] = await tx
        .select()
        .from(jobs)
        .where(
          sql`${jobs.actionId} = ${s.action} and ${jobs.kind} = 'verify' and ${jobs.status} = 'queued'`,
        );
      const jobId =
        job?.id ??
        (
          await tx
            .insert(jobs)
            .values({ orgId: t.org, kind: "verify", actionId: s.action, runAfter: T0 })
            .returning()
        )[0]?.id ??
        "";
      const [res] = await tx
        .insert(verificationResults)
        .values({
          orgId: t.org,
          actionId: s.action,
          jobId,
          check: "http_check",
          result: "fail",
          addressClass: null,
          evidence: { secret: `evidence of ${t.org}` },
          checkedAt: T0,
        })
        .returning();
      const [a] = await tx.select().from(actions).where(eq(actions.id, s.action));
      const [ev] = await tx
        .insert(actionEvents)
        .values({
          orgId: t.org,
          actionId: s.action,
          axis: "verification",
          fromStatus: a?.verificationStatus ?? "",
          toStatus: "FAILED",
          actorKind: "system",
          source: "verifier",
          data: { results: [res?.id] },
          occurredAt: T0,
        })
        .returning();
      await tx.execute(sql`select finish_job(${jobId}::uuid, 'cancelled', null)`);
      return ev?.seq ?? -1;
    });
    await withOrg(app, t.org, async (tx) => {
      expect(
        await recordVerificationMismatch(tx, {
          actionId: s.action,
          failedChecks: ["http_check"],
          verificationEventSeq: seq,
          receiptUrl: `https://app.levyrail.test/actions/${s.action}`,
        }),
      ).toBe("recorded");
    });
    return s.action;
  };

  it("each tenant's alerts go to its own chat only, once, with the message id stored; slack and e-mail stay channel_not_available", async () => {
    // A: a person turns the org switch on. B: five failures of one key: an anomaly alert and the
    // `system` switch it turns on (which the tenant cannot read itself).
    await switchOn(ten.A);
    for (let i = 0; i < 5; i++)
      await reportDelegated(app, await startDelegated(app, ten.B, ten.B.keys[0]), "failed");
    await scanAnomalies(app);
    const alertB = await idOf(sql`select id from anomaly_alerts where org_id = ${ten.B.org}`);
    expect(alertB).toHaveLength(36);

    expect(await run(provider((i) => ok(500 + i)))).toEqual({
      sent: 3,
      retry: 0,
      unknown: 0,
      failed: 6,
      unrecorded: 0,
    });
    expect(calls.map((c) => c.chatId).sort()).toEqual([chat.A, chat.B, chat.B]);
    const textOf = (k: K) =>
      calls
        .filter((c) => c.chatId === chat[k])
        .map((c) => c.message.text)
        .join("\n");
    expect(textOf("A")).toContain("<b>Kill switch on</b>");
    expect(textOf("A")).toContain("Scope: <code>the whole org</code>");
    expect(textOf("A")).toContain("Turned on by: <code>a person of the org</code>");
    expect(textOf("B")).toContain("<b>Anomaly: burst of failed actions</b>");
    expect(textOf("B")).toContain(
      "Actions of one API key that ended FAILED or UNKNOWN: <code>5 (threshold 5)</code>",
    );
    expect(textOf("B")).toContain("Kill switch: <code>turned on for one API key</code>");
    expect(textOf("B")).toContain("Turned on by: <code>an anomaly rule, automatically</code>");
    for (const c of calls) {
      expect(links(c.message)).toEqual([`${ORIGIN}/usage`]);
      expect(c.message.link_preview_options).toEqual({ is_disabled: true });
      const all = JSON.stringify(c.message);
      // No id of either org, no reason a person typed, no key: the figures and a link only.
      for (const k of KS) {
        expect(all).not.toContain(ten[k].org);
        for (const key of ten[k].keys) expect(all).not.toContain(key);
      }
      expect(all).not.toContain("secret reason");
      expect(all).not.toContain("callback_data");
    }
    for (const k of KS) {
      const tg = await telegramRows(ten[k].org);
      expect(tg.length).toBe(k === "A" ? 1 : 2);
      for (const r of tg) {
        expect(r).toMatchObject({ status: "sent", attempt: 1, reason: null });
        expect(Number(r.ref)).toBeGreaterThan(500);
      }
      for (const r of (await rows(ten[k].org)).filter((x) => x.channel !== "telegram"))
        expect(r).toMatchObject({ status: "failed", attempt: 1, reason: "channel_not_available" });
    }
    // Nothing is due any more: a second run calls nobody.
    expect((await run(provider(() => ok(1)))).sent).toBe(0);
    expect(calls).toHaveLength(3);
  });

  it("a verification mismatch links the PRIVATE receipt of that action, never its evidence", async () => {
    const a = await mismatch(ten.A);
    const b = await mismatch(ten.B);
    expect(await run(provider((i) => ok(i)))).toMatchObject({ sent: 2, unknown: 0, retry: 0 });
    for (const [k, action, other] of [
      ["A", a, b],
      ["B", b, a],
    ] as const) {
      const mine = calls.filter((c) => c.chatId === chat[k]);
      expect(mine).toHaveLength(1);
      const m = mine[0]?.message;
      if (m === undefined) throw new Error("no call");
      expect(m.text).toContain("<b>Reported done, but the read-back does not see it</b>");
      expect(m.text).toContain("Action: <code>http.request</code>");
      expect(m.text).toContain("Failed checks: <code>http_check</code>");
      expect(links(m)).toEqual([`${ORIGIN}/actions/${action}/receipt`]);
      expect(JSON.stringify(m)).not.toContain(other);
      expect(JSON.stringify(m)).not.toContain("evidence of");
      const [r] = await telegramRows(ten[k].org);
      expect(r).toMatchObject({ kind: "verification_mismatch", status: "sent", attempt: 1 });
    }
  });

  it("an erased org's alert is never built nor sent; the other org's still goes", async () => {
    await switchOn(ten.A);
    await switchOn(ten.B);
    const person = randomUUID();
    await admin.execute(
      sql`insert into people (id, email) values (${person}::uuid, ${`erased-${String(n)}@example.test`})`,
    );
    const req = await idOf(
      sql`insert into erasure_requests (id, person_id, org_ids, email_sha256, requested_by, reason, counts)
          values (gen_random_uuid(), ${person}::uuid, array[${ten.A.org}::uuid], ${"ab".repeat(32)},
                  'op', 'asked', '{}'::jsonb) returning id`,
    );
    await admin.execute(
      sql`insert into org_content_erasures (org_id, erased_at, erasure_request_id)
          values (${ten.A.org}::uuid, now(), ${req}::uuid)`,
    );
    expect(await run(provider((i) => ok(i)))).toMatchObject({ sent: 1, unknown: 0, retry: 0 });
    expect(calls.map((c) => c.chatId)).toEqual([chat.B]);
    expect(await telegramRows(ten.A.org)).toMatchObject([
      { status: "failed", attempt: 1, reason: "unrenderable", ref: null },
    ]);
  });

  it("a send whose fate is not known is unknown and never sent again", async () => {
    await switchOn(ten.A);
    const thrown: TelegramSend = (chatId, message) => {
      calls.push({ chatId, message });
      return Promise.reject(new Error("socket hang up"));
    };
    expect(await run(thrown)).toMatchObject({ unknown: 1, sent: 0, retry: 0 });
    expect(await telegramRows(ten.A.org)).toMatchObject([
      { status: "unknown", attempt: 1, reason: "no_answer", ref: null },
    ]);
    expect(await run(provider(() => ok(1)))).toMatchObject({ sent: 0 });
    expect(calls).toHaveLength(1);
  });

  it("a source row that is not there ends unrenderable; a database that cannot be read is retried, nothing sent", async () => {
    // A cause queued by the owner with no row behind it (the runtime role cannot queue at all).
    await admin.execute(
      sql`select enqueue_chat_alerts(${ten.A.org}::uuid, 'anomaly_alert', ${randomUUID()}::uuid)`,
    );
    expect(await run(provider(() => ok(1)))).toMatchObject({ sent: 0, retry: 0, failed: 3 });
    expect(await telegramRows(ten.A.org)).toMatchObject([
      { kind: "anomaly_alert", status: "failed", reason: "unrenderable", attempt: 1 },
    ]);
    // B's switch, read through a connection whose transactions fail.
    await switchOn(ten.B);
    const broken = new Proxy(app, {
      get(target, prop, receiver) {
        if (prop !== "transaction") return Reflect.get(target, prop, receiver) as unknown;
        return () => Promise.reject(new Error("connection lost"));
      },
    });
    const r = await run(
      provider(() => ok(1)),
      broken,
    );
    expect(r).toMatchObject({ sent: 0, unknown: 0, retry: 1, failed: 2 });
    expect(calls).toEqual([]);
    expect(await telegramRows(ten.B.org)).toMatchObject([
      { kind: "kill_switch_on", status: "retry", reason: "not_attempted", attempt: 1 },
    ]);
  });

  it("without a bot an alert ends channel_not_available and nobody is called", async () => {
    await switchOn(ten.A);
    expect(await run(undefined)).toMatchObject({ failed: 3, sent: 0 });
    for (const r of await rows(ten.A.org))
      expect(r).toMatchObject({ status: "failed", reason: "channel_not_available" });
  });

  it("a switch on a sandbox key is queued by 0100 and so is sent like any other key's", async () => {
    // 0100 skips the mismatch of a sandbox action only; a person's switch on a key is the org's
    // news whatever the key.
    const [key] = await admin
      .insert(apiKeys)
      .values({
        orgId: ten.B.org,
        prefix: `lr_test_sb${String(n).padStart(6, "0")}`,
        secretHash: hex(`sandbox:${String(n)}`),
        scopes: ["actions:write"],
        agentId: ten.B.agent,
        sandbox: true,
      })
      .returning({ id: apiKeys.id });
    await switchOn(ten.B, key?.id ?? "");
    expect(await run(provider((i) => ok(i)))).toMatchObject({ sent: 1 });
    expect(calls.map((c) => c.chatId)).toEqual([chat.B]);
    expect(calls[0]?.message.text).toContain("Scope: <code>one API key</code>");
  });
});
