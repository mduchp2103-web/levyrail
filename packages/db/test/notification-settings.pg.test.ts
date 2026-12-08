// REAL POSTGRES: notification settings, alert destinations and the e-mail check (migration 0075,
// f2 spec §5, api-spec §4.15) under role levyrail_app. Two tenants, two users each.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  type NotificationSettingsRow,
  confirmChatIdentity,
  confirmEmailCheck,
  emailChecks,
  listChatIdentities,
  listNotificationSettingsEvents,
  notificationDestinations,
  notificationSettingsEvents,
  readNotificationSettings,
  redeemChatLinkCode,
  revokeChatIdentity,
  startChatLink,
  startEmailCheck,
  users,
  withOrg,
  writeNotificationSettings,
} from "../src/index.js";
import { type Tenant, hex, tenant } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

type K = "A" | "B";
type Write = Parameters<typeof writeNotificationSettings>[1];
type Dest = Write["destinations"][number];

describePg("notification settings and e-mail checks (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<K, Tenant & { second: string }>;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, k);
      const t = await withOrg(app, org, (tx) => tenant(tx, k, 1, org));
      const [u] = await pgx.admin
        .insert(users)
        .values({ orgId: org, displayName: "Second" })
        .returning();
      ten[k] = { ...t, second: u?.id ?? "" };
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  const token = () => hex(`token:${String(++n)}`);
  const read = (k: K) => withOrg(app, ten[k].org, (tx) => readNotificationSettings(tx));
  const write = (k: K, w: Partial<Write>, userId = ten[k].user) =>
    withOrg(app, ten[k].org, (tx) =>
      writeNotificationSettings(tx, {
        userId,
        chatEnabled: false,
        chatCeiling: null,
        destinations: [],
        ...w,
      }),
    );
  const events = (k: K) =>
    withOrg(app, ten[k].org, (tx) => listNotificationSettingsEvents(tx, { limit: 100 }));
  const startCheck = (
    k: K,
    userId: string,
    email: string,
    tokenHash = token(),
    ttlSeconds = 86400,
  ) =>
    withOrg(app, ten[k].org, (tx) => startEmailCheck(tx, { userId, email, tokenHash, ttlSeconds }));
  const confirmCheck = (k: K, tokenHash: string) =>
    withOrg(app, ten[k].org, (tx) => confirmEmailCheck(tx, { tokenHash }));
  /** `email` is a verified address of the org. */
  const verified = async (k: K, email: string, userId = ten[k].user) => {
    const t = token();
    expect(await startCheck(k, userId, email, t)).toHaveProperty("expiresAt");
    expect(await confirmCheck(k, t)).toBe("verified");
  };
  /** The limits count rows: a new case starts with none. */
  const noChecks = () => pgx.admin.execute(sql`delete from email_checks`);
  /** A chat identity of `userId` for the Telegram account `externalId`, pending. */
  const identity = async (k: K, userId: string, externalId: string) => {
    const c = hex(`code:${String(++n)}`);
    await withOrg(app, ten[k].org, (tx) =>
      startChatLink(tx, { userId, provider: "telegram", codeHmac: c, ttlSeconds: 600 }),
    );
    expect(
      await redeemChatLinkCode(app, {
        provider: "telegram",
        externalId,
        destination: externalId,
        destinationLabel: `@h${externalId}`,
        codeHmac: c,
      }),
    ).toBe("pending");
    const mine = await withOrg(app, ten[k].org, (tx) => listChatIdentities(tx, { userId }));
    return mine.find((i) => i.state === "pending")?.id ?? "";
  };
  const live = async (k: K, userId: string, externalId: string) => {
    const identityId = await identity(k, userId, externalId);
    expect(
      await withOrg(app, ten[k].org, (tx) => confirmChatIdentity(tx, { userId, identityId })),
    ).toBe("live");
    return identityId;
  };
  const tg = (destination: string, over: Partial<Dest> = {}): Dest => ({
    channel: "telegram",
    destination,
    events: ["kill_switch_on"],
    enabled: true,
    ...over,
  });
  const mail = (destination: string, over: Partial<Dest> = {}): Dest => ({
    channel: "email",
    destination,
    events: ["anomaly_alert"],
    enabled: true,
    ...over,
  });
  const ok = (r: NotificationSettingsRow | "invalid_destination"): NotificationSettingsRow => {
    if (r === "invalid_destination") throw new Error("invalid_destination");
    return r;
  };

  it("chat is off with no ceiling until a user of the org writes; the write is one event, without the destination's text; B sees nothing", async () => {
    const empty = { chatEnabled: false, chatCeiling: null, destinations: [] };
    expect(await read("A")).toEqual(empty);
    expect(await events("A")).toEqual([]);
    await live("A", ten.A.user, "7001");
    await verified("A", "ops@a.example");

    const set = ok(
      await write("A", {
        chatEnabled: true,
        chatCeiling: { amountMicros: 9_007_199_254_740_993n, currency: "USD" },
        destinations: [
          tg("7001", { events: ["verification_mismatch", "anomaly_alert"] }),
          mail("ops@a.example", { enabled: false }),
        ],
      }),
    );
    expect(set).toEqual({
      chatEnabled: true,
      // Beyond 2^53: the amount never passes through a JS number (hard rule 1).
      chatCeiling: { amountMicros: 9_007_199_254_740_993n, currency: "USD" },
      destinations: [
        {
          id: expect.any(String) as string,
          channel: "telegram",
          destination: "7001",
          events: ["anomaly_alert", "verification_mismatch"],
          enabled: true,
        },
        {
          id: expect.any(String) as string,
          channel: "email",
          destination: "ops@a.example",
          events: ["anomaly_alert"],
          enabled: false,
        },
      ],
    });
    expect(await read("A")).toEqual(set);
    expect(await read("B")).toEqual(empty);
    expect(await events("B")).toEqual([]);

    const log = await events("A");
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({
      actorUserId: ten.A.user,
      before: { chat_enabled: false, chat_ceiling: null, destinations: [] },
      after: {
        chat_enabled: true,
        chat_ceiling: { amount_micros: "9007199254740993", currency: "USD" },
        destinations: [
          {
            id: set.destinations[0]?.id,
            channel: "telegram",
            events: ["anomaly_alert", "verification_mismatch"],
            enabled: true,
          },
          {
            id: set.destinations[1]?.id,
            channel: "email",
            events: ["anomaly_alert"],
            enabled: false,
          },
        ],
      },
    });
    // Not the text and not a hash of it (a hash of an address can be guessed back): the id only,
    // which names nothing once the destination row is gone.
    const after = (log[0]?.after as { destinations: object[] }).destinations;
    expect(after.map((d) => Object.keys(d).sort())).toEqual([
      ["channel", "enabled", "events", "id"],
      ["channel", "enabled", "events", "id"],
    ]);
    expect(JSON.stringify(log)).not.toContain("ops@a.example");
    expect(JSON.stringify(log)).not.toContain('"7001"');

    // A tenant writes none of the tables itself, and never reads the checks.
    const asA = (q: ReturnType<typeof sql>) => withOrg(app, ten.A.org, (tx) => tx.execute(q));
    await expectDbError(
      asA(sql`update notification_settings set chat_enabled = false`),
      /permission denied/,
    );
    await expectDbError(asA(sql`delete from notification_destinations`), /permission denied/);
    await expectDbError(
      asA(sql`insert into notification_settings_events (id, org_id, actor_user_id, before, after)
              values (gen_random_uuid(), ${ten.A.org}, ${ten.A.user}, '{}', '{}')`),
      /permission denied/,
    );
    await expectDbError(asA(sql`select 1 from email_checks`), /permission denied/);
    await expectDbError(
      asA(sql`select notification_settings_snapshot(${ten.B.org}::uuid)`),
      /permission denied/,
    );
  });

  it("a destination must be the org's own: a live identity's chat or a verified address; anything else writes nothing", async () => {
    const before = await read("A");
    const logged = (await events("A")).length;
    const pendingId = await identity("A", ten.A.second, "7002");
    await live("B", ten.B.user, "7003");
    await verified("B", "ops@b.example");
    await startCheck("A", ten.A.second, "unverified@a.example");

    for (const d of [
      tg("7002"), // pending: the person has not confirmed it
      tg("7003"), // live, of B
      tg("7999"), // nobody's
      mail("unverified@a.example"),
      mail("ops@b.example"), // verified, by B
      { ...tg("C0123456789"), channel: "slack" as const }, // no installation yet
    ])
      expect(await write("A", { destinations: [tg("7001"), d] })).toBe("invalid_destination");
    expect(await read("A")).toEqual(before);
    expect(await events("A")).toHaveLength(logged);

    // Confirmed: now it is one. Revoked: no longer, also when it was one before.
    await withOrg(app, ten.A.org, (tx) =>
      confirmChatIdentity(tx, { userId: ten.A.second, identityId: pendingId }),
    );
    ok(await write("A", { destinations: [tg("7002")] }));
    await withOrg(app, ten.A.org, (tx) =>
      revokeChatIdentity(tx, { userId: ten.A.second, identityId: pendingId }),
    );
    expect(await write("A", { destinations: [tg("7002")] })).toBe("invalid_destination");
    // B's own are fine for B.
    ok(await write("B", { destinations: [tg("7003"), mail("ops@b.example")] }));
    expect((await read("B")).destinations.map((d) => d.destination)).toEqual([
      "7003",
      "ops@b.example",
    ]);
  });

  it("a write replaces the whole: a kept destination keeps its id, an address is compared in lower case, before is the last after", async () => {
    await verified("A", "second@a.example");
    const first = ok(
      await write("A", { destinations: [tg("7001"), mail("ops@a.example")] }, ten.A.second),
    );
    const second = ok(
      await write("A", {
        chatEnabled: true,
        destinations: [
          mail("Second@A.Example", { events: ["kill_switch_on", "anomaly_alert"] }),
          mail("ops@a.example", { enabled: false, events: ["verification_mismatch"] }),
        ],
      }),
    );
    const kept = second.destinations.find((d) => d.destination === "ops@a.example");
    expect(kept).toEqual({
      id: first.destinations[1]?.id,
      channel: "email",
      destination: "ops@a.example",
      events: ["verification_mismatch"],
      enabled: false,
    });
    expect(second.destinations.map((d) => d.destination).sort()).toEqual([
      "ops@a.example",
      "second@a.example",
    ]);
    expect(second.chatCeiling).toBeNull();
    const [last, previous] = await events("A");
    expect(previous?.actorUserId).toBe(ten.A.second);
    expect(last?.actorUserId).toBe(ten.A.user);
    expect(last?.before).toEqual(previous?.after);
    // The same address in two spellings is the same destination twice.
    await expectDbError(
      write("A", { destinations: [mail("ops@a.example"), mail("OPS@a.example")] }),
      /the same destination twice/,
    );
  });

  it("a malformed write is refused whole, and so is an actor of another org", async () => {
    const before = await read("A");
    const logged = (await events("A")).length;
    const bad: Partial<Write>[] = [
      { chatCeiling: { amountMicros: -1n, currency: "USD" } },
      { chatCeiling: { amountMicros: 1n, currency: "usd" } },
      { destinations: [mail("ops@a.example", { events: [] })] },
      { destinations: [mail("ops@a.example", { events: ["anomaly_alert", "anomaly_alert"] })] },
      {
        destinations: [mail("ops@a.example", { events: ["approval_pending" as "anomaly_alert"] })],
      },
      { destinations: [mail("ops@a.example", { channel: "sms" as "email" })] },
      { destinations: [mail("has space@a.example")] },
      { destinations: Array.from({ length: 21 }, (_, i) => mail(`m${String(i)}@a.example`)) },
    ];
    for (const w of bad) await expectDbError(write("A", w), /notification settings: /);
    const raw = (
      destinations: string,
      micros: string | null = null,
      currency: string | null = null,
    ) =>
      withOrg(app, ten.A.org, (tx) =>
        tx.execute(
          sql`select set_notification_settings(${ten.A.user}::uuid, true, ${micros}::bigint,
                ${currency}, ${destinations}::jsonb)`,
        ),
      );
    for (const d of [
      "{}",
      "[1]",
      '[{"channel":"email","destination":"ops@a.example","events":["anomaly_alert"]}]',
      '[{"channel":"email","destination":"ops@a.example","events":["anomaly_alert"],"enabled":true,"org_id":"x"}]',
      '[{"channel":"email","destination":"ops@a.example","events":"anomaly_alert","enabled":true,"x":1}]',
      '[{"channel":"email","destination":"ops@a.example","events":[1],"enabled":true}]',
      '[{"channel":"email","destination":7,"events":["anomaly_alert"],"enabled":true}]',
    ])
      await expectDbError(raw(d), /notification settings: /);
    await expectDbError(raw("[]", "5", null), /notification settings: /);
    await expectDbError(raw("[]", null, "USD"), /notification settings: /);
    await expectDbError(write("A", {}, ten.B.user), /not a user of the organization/);
    await expectDbError(write("B", {}, ten.A.user), /not a user of the organization/);
    expect(await read("A")).toEqual(before);
    expect(await events("A")).toHaveLength(logged);
    // 0 is a ceiling (only an estimate of 0 is offered in chat), not "none".
    const zero = ok(
      await write("A", { ...before, chatCeiling: { amountMicros: 0n, currency: "EUR" } }),
    );
    expect(zero.chatCeiling).toEqual({ amountMicros: 0n, currency: "EUR" });
    expect((await events("A"))[0]?.after).toMatchObject({
      chat_ceiling: { amount_micros: "0", currency: "EUR" },
    });
    ok(await write("A", before));
  });

  it("row-level security: a tenant's own statements reach its rows only; a check's user is of the check's org", async () => {
    for (const k of ["A", "B"] as const) {
      const other = ten[k === "A" ? "B" : "A"].org;
      const seen = await withOrg(app, ten[k].org, (tx) =>
        queryRows<{ t: string; org_id: string }>(
          tx,
          sql`select 'settings' as t, org_id from notification_settings
              union select 'destinations', org_id from notification_destinations
              union select 'events', org_id from notification_settings_events order by 1`,
        ),
      );
      expect(seen).toEqual([
        { t: "destinations", org_id: ten[k].org },
        { t: "events", org_id: ten[k].org },
        { t: "settings", org_id: ten[k].org },
      ]);
      expect(seen.some((r) => r.org_id === other)).toBe(false);
    }
    await expectDbError(
      pgx.admin.execute(
        sql`insert into email_checks (id, org_id, user_id, email, token_hash, created_at, expires_at)
            values (gen_random_uuid(), ${ten.A.org}, ${ten.B.user}, 'x@a.example', ${token()}, now(),
                    now() + interval '1 hour')`,
      ),
      /user_id/,
    );
  });

  it("the settings events are append-only, and their actor is a user of the row's org", async () => {
    await expectDbError(
      pgx.admin.execute(sql`update notification_settings_events set before = '{}'`),
      /append-only/,
    );
    await expectDbError(pgx.admin.delete(notificationSettingsEvents), /append-only/);
    await expectDbError(
      pgx.admin.execute(sql`truncate notification_settings_events`),
      /append-only/,
    );
    await expectDbError(
      pgx.admin.execute(
        sql`insert into notification_settings_events (id, org_id, actor_user_id, before, after)
            values (gen_random_uuid(), ${ten.A.org}, ${ten.B.user}, '{}', '{}')`,
      ),
      /actor_user_id/,
    );
  });

  it("an e-mail check stores a hash and a lower-case address, and its token works once, in its own org, before it expires", async () => {
    await noChecks();
    const t = token();
    const started = await startCheck("A", ten.A.user, "New.Person@A.Example", t, 3600);
    if (typeof started === "string" || "rateLimited" in started) throw new Error("unexpected");
    const [row] = await pgx.admin.select().from(emailChecks);
    expect(row).toMatchObject({
      orgId: ten.A.org,
      userId: ten.A.user,
      email: "new.person@a.example",
      tokenHash: t,
      usedAt: null,
    });
    expect(started.expiresAt).toEqual(row?.expiresAt);
    expect(started.expiresAt.getTime() - (row?.createdAt.getTime() ?? 0)).toBe(3_600_000);
    // Not verified by being asked for.
    expect(await write("A", { destinations: [mail("new.person@a.example")] })).toBe(
      "invalid_destination",
    );

    expect(await confirmCheck("B", t)).toBe("not_found");
    expect(await confirmCheck("A", token())).toBe("not_found");
    expect((await pgx.admin.select().from(emailChecks))[0]?.usedAt).toBeNull();
    // Two presses at once: one of them verifies.
    const both = await Promise.all([confirmCheck("A", t), confirmCheck("A", t)]);
    expect(both.sort()).toEqual(["not_found", "verified"]);
    expect(await confirmCheck("A", t)).toBe("not_found");
    ok(await write("A", { destinations: [mail("New.Person@a.example")] }));

    // Expired: not found, and not used.
    const late = token();
    await startCheck("A", ten.A.user, "late@a.example", late, 1);
    await pgx.admin.execute(
      sql`update email_checks set created_at = created_at - interval '2 seconds',
            expires_at = expires_at - interval '2 seconds' where token_hash = ${late}`,
    );
    expect(await confirmCheck("A", late)).toBe("not_found");
    expect(await write("A", { destinations: [mail("late@a.example")] })).toBe(
      "invalid_destination",
    );

    for (const ttl of [0, 86401])
      await expectDbError(
        startCheck("A", ten.A.user, "x@a.example", token(), ttl),
        /1 second to 24 hours/,
      );
    await expectDbError(startCheck("A", ten.A.user, "x@a.example", "nope"), /email_checks_shape/);
    await expectDbError(startCheck("A", ten.A.user, "no-at-sign"), /email_checks_shape/);
    await expectDbError(
      startCheck("A", ten.A.user, "x@a.example", t),
      /email_checks_token_hash_key/,
    );
    await expectDbError(startCheck("A", ten.B.user, "x@a.example"), /not a user of this org/);
  });

  it("e-mail checks are limited: three open per user, five per user per hour, twenty per org per day", async () => {
    await noChecks();
    const age = (interval: string, where = sql`true`) =>
      pgx.admin.execute(
        sql`update email_checks set created_at = created_at - ${interval}::interval,
              expires_at = expires_at - ${interval}::interval where ${where}`,
      );
    const tokens = [token(), token(), token()];
    for (const t of tokens)
      expect(await startCheck("A", ten.A.user, "a@a.example", t)).toHaveProperty("expiresAt");
    expect(await startCheck("A", ten.A.user, "a@a.example")).toBe("too_many_open");
    // Another user of the org, and another org, have their own three.
    expect(await startCheck("A", ten.A.second, "a@a.example")).toHaveProperty("expiresAt");
    expect(await startCheck("B", ten.B.user, "a@a.example")).toHaveProperty("expiresAt");
    // Used ones are not open; the hour's count still holds them.
    for (const t of tokens) expect(await confirmCheck("A", t)).toBe("verified");
    expect(await startCheck("A", ten.A.user, "a@a.example")).toHaveProperty("expiresAt");
    await age("10 minutes");
    expect(await startCheck("A", ten.A.user, "a@a.example")).toHaveProperty("expiresAt");
    const limited = await startCheck("A", ten.A.user, "a@a.example");
    // Four of the five are 10 minutes old: one more in 50 minutes.
    expect(limited).toEqual({ rateLimited: { retryAfterSeconds: expect.any(Number) as number } });
    const wait = (limited as { rateLimited: { retryAfterSeconds: number } }).rateLimited
      .retryAfterSeconds;
    expect(wait).toBeGreaterThan(49 * 60);
    expect(wait).toBeLessThanOrEqual(50 * 60);
    expect(await pgx.admin.$count(emailChecks, sql`user_id = ${ten.A.user}`)).toBe(5);
    expect(await startCheck("A", ten.A.second, "a@a.example")).toHaveProperty("expiresAt");
    expect(await startCheck("B", ten.B.user, "a@a.example")).toHaveProperty("expiresAt");
    // An hour later the user may again (the open ones were used or are aged out below).
    await age("51 minutes");
    await pgx.admin.execute(
      sql`update email_checks set used_at = created_at where used_at is null`,
    );
    expect(await startCheck("A", ten.A.user, "a@a.example")).toHaveProperty("expiresAt");

    // The org's day: twenty rows of A within 24 hours, whoever asked.
    await noChecks();
    await pgx.admin.execute(
      sql`insert into email_checks (id, org_id, user_id, email, token_hash, created_at, expires_at, used_at)
          select gen_random_uuid(), ${ten.A.org}, ${ten.A.second}, 'a@a.example',
                 encode(sha256(convert_to('day:' || g, 'UTF8')), 'hex'),
                 now() - interval '2 hours', now() + interval '1 hour', now()
            from generate_series(1, 19) g`,
    );
    expect(await startCheck("A", ten.A.user, "a@a.example")).toHaveProperty("expiresAt");
    const day = await startCheck("A", ten.A.user, "a@a.example");
    expect(day).toEqual({ rateLimited: { retryAfterSeconds: expect.any(Number) as number } });
    const dayWait = (day as { rateLimited: { retryAfterSeconds: number } }).rateLimited
      .retryAfterSeconds;
    expect(dayWait).toBeGreaterThan(22 * 3600 - 60);
    expect(dayWait).toBeLessThanOrEqual(22 * 3600);
    expect(await startCheck("A", ten.A.second, "a@a.example")).toEqual(day);
    expect(await startCheck("B", ten.B.user, "a@a.example")).toHaveProperty("expiresAt");
    // Still inside the day at 23 and a half hours; outside it half an hour later.
    await age("21 hours 30 minutes", sql`org_id = ${ten.A.org}`);
    expect(await startCheck("A", ten.A.user, "a@a.example")).toHaveProperty("rateLimited");
    await age("31 minutes", sql`org_id = ${ten.A.org}`);
    expect(await startCheck("A", ten.A.user, "a@a.example")).toHaveProperty("expiresAt");
    expect(await pgx.admin.$count(notificationDestinations)).toBeGreaterThan(0);
  });
});
