// REAL POSTGRES, docs/api-spec-v1.md §4.15 and F2 spec §5: the two notification-settings routes under
// role levyrail_app. Two tenants (A, B), two people in A. What is proved: only a signed-in person reads
// or writes them, never a key; the org and the actor are the session's; a destination the org may not
// use is one 400 whatever the reason and writes nothing; every write is one settings event; the
// ceiling is a string of one currency in and out.
import { randomUUID } from "node:crypto";
import { NotificationSettings } from "@levyrail/contracts/api";
import { type ApiKeyScope, createApiKey } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type DelegatedTenant,
  delegatedTenant,
} from "../../../packages/db/test/delegated-fixtures.js";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import {
  SESSION_COOKIE,
  csrfToken,
  newSessionSecret,
  sealSession,
} from "../src/auth/session-cookie.js";
import { createApp } from "../src/index.js";
import { PEPPER } from "./actions-harness.js";

const SECRET = "s".repeat(40);
const PATH = "/v1/notifications/settings";

interface Person {
  cookie: string;
  csrf: string;
  user: string;
  org: string;
}

const OFF = { chat_enabled: false, chat_ceiling: null, destinations: [] };

describePg("notification settings routes (§4.15, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: ReturnType<typeof createApp>;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: SECRET },
    });
  });
  afterAll(async () => {
    await pgx.close();
  });

  const signIn = async (t: DelegatedTenant): Promise<Person> => {
    const [user, personId, id] = [randomUUID(), randomUUID(), randomUUID()];
    const { secret, secretHash } = newSessionSecret();
    await pgx.admin.execute(
      sql`insert into people (id, email) values (${personId}::uuid, ${`n-${id.slice(0, 8)}@example.com`})`,
    );
    await pgx.admin.execute(
      sql`insert into users (id, org_id, display_name, person_id) values (${user}::uuid, ${t.org}::uuid, 'ann', ${personId}::uuid)`,
    );
    await pgx.admin.execute(sql`
      insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
      select ${id}::uuid, ${t.org}::uuid, ${user}::uuid, ${personId}::uuid, ${secretHash}, ${"0".repeat(64)},
             x.c, x.c + interval '8 hours' from (select clock_timestamp() as c) x`);
    return {
      cookie: `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}`,
      csrf: csrfToken(SECRET, id),
      user,
      org: t.org,
    };
  };
  const tenants = async () => {
    const k = String(++n);
    const a = await delegatedTenant(pgx, `NsA${k}`, 1_000_000n);
    const b = await delegatedTenant(pgx, `NsB${k}`, 1_000_000n);
    return { a, b, pa: await signIn(a), pa2: await signIn(a), pb: await signIn(b) };
  };
  const send = (p: Person, method: string, body?: unknown, csrf = true) =>
    app.request(PATH, {
      method,
      headers: {
        Cookie: p.cookie,
        ...(csrf ? { "X-CSRF-Token": p.csrf } : {}),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const problemOf = async (r: Response) => {
    const p = (await r.json()) as { code?: string; detail?: string };
    return { status: r.status, code: p.code, detail: p.detail };
  };
  const read = async (p: Person) => {
    const r = await send(p, "GET");
    expect(r.status).toBe(200);
    return NotificationSettings.parse(await r.json());
  };
  /** A Telegram chat of a live identity of `p` (state moved by the admin, as confirm would). */
  const liveChat = async (p: Person, state: "live" | "pending" = "live") => {
    const chat = String(2_000_000 + ++n);
    const id = randomUUID();
    await pgx.admin.execute(sql`
      insert into chat_identities (id, org_id, user_id, provider, external_id, destination, destination_label, state, linked_at)
      values (${id}::uuid, ${p.org}::uuid, ${p.user}::uuid, 'telegram', ${chat}, ${chat}, ${`@u${chat}`}, 'pending', clock_timestamp())`);
    if (state === "live")
      await pgx.admin.execute(
        sql`update chat_identities set state = 'live', confirmed_at = clock_timestamp() where id = ${id}::uuid`,
      );
    return chat;
  };
  /** An address the org of `p` has verified. */
  const verified = async (p: Person, email: string) => {
    const hash = randomUUID().replaceAll("-", "").padEnd(64, "0");
    await pgx.admin.execute(sql`
      insert into email_checks (id, org_id, user_id, email, token_hash, created_at, expires_at, used_at)
      select ${randomUUID()}::uuid, ${p.org}::uuid, ${p.user}::uuid, ${email}, ${hash}, x.c, x.c + interval '1 hour', x.c
      from (select clock_timestamp() as c) x`);
  };
  const events = (org: string) =>
    queryRows<{ actor: string; before: unknown; after: unknown }>(
      pgx.admin,
      sql`select actor_user_id::text as actor, before, after from notification_settings_events
          where org_id = ${org}::uuid order by recorded_at, id`,
    );
  const key = async (t: DelegatedTenant, scopes: ApiKeyScope[], agent: boolean) =>
    (
      await createApiKey(pgx.admin, t.org, scopes, {
        pepper: PEPPER,
        ...(agent ? { agentId: t.agent } : { userId: t.user }),
      })
    ).key;
  const dest = (channel: string, destination: string, events = ["kill_switch_on"]) => ({
    channel,
    destination,
    events,
    enabled: true,
  });

  it("no key reads or writes them: an agent key by kind, a human key as not a session", async () => {
    const { a, pa } = await tenants();
    const agent = await key(a, ["actions:write", "actions:read"], true);
    const human = await key(a, ["actions:read", "policies:write", "kill_switch:write"], false);
    for (const [method, body] of [
      ["GET", undefined],
      ["PUT", OFF],
    ] as const) {
      for (const [k, want] of [
        [agent, "wrong_principal_kind"],
        [human, "session_required"],
      ] as const) {
        const r = await app.request(PATH, {
          method,
          headers: {
            Authorization: `Bearer ${k}`,
            ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        const p = await problemOf(r);
        expect([method, p.status, p.code]).toEqual([method, 403, want]);
      }
      expect((await app.request(PATH, { method })).status).toBe(401);
    }
    const noCsrf = await send(pa, "PUT", { ...OFF, chat_enabled: true }, false);
    expect(noCsrf.status).toBe(403);
    expect(await events(pa.org)).toEqual([]);
  });

  it("an org that never wrote any has chat off, no ceiling and no destination", async () => {
    const { pa } = await tenants();
    expect(await read(pa)).toEqual(OFF);
    const q = await app.request(`${PATH}?org_id=x`, { headers: { Cookie: pa.cookie } });
    expect((await problemOf(q)).status).toBe(400);
  });

  it("a write replaces the whole object for the session's org only, and is one event of the session's person", async () => {
    const { pa, pa2, pb } = await tenants();
    const chat = await liveChat(pa);
    await verified(pa, "ops@example.com");
    const want = {
      chat_enabled: true,
      chat_ceiling: { amount_micros: "250000000", currency: "USD" },
      destinations: [
        dest("telegram", chat, ["verification_mismatch", "kill_switch_on"]),
        dest("email", "Ops@Example.com", ["anomaly_alert"]),
      ],
    };
    const r = await send(pa2, "PUT", want);
    expect(r.status).toBe(200);
    const got = NotificationSettings.parse(await r.json());
    expect(got).toMatchObject({
      chat_enabled: true,
      chat_ceiling: { amount_micros: "250000000", currency: "USD" },
      destinations: [
        {
          channel: "telegram",
          destination: chat,
          events: ["kill_switch_on", "verification_mismatch"],
        },
        { channel: "email", destination: "ops@example.com", events: ["anomaly_alert"] },
      ],
    });
    expect(await read(pa)).toEqual(got);
    expect(await read(pb)).toEqual(OFF);
    const [e, ...rest] = await events(pa.org);
    expect(rest).toEqual([]);
    expect(e?.actor).toBe(pa2.user);
    expect(await events(pb.org)).toEqual([]);

    // Off again, whole object: the destinations go, and the write is a second event.
    const off = await send(pa, "PUT", OFF);
    expect(off.status).toBe(200);
    expect(NotificationSettings.parse(await off.json())).toEqual(OFF);
    expect((await events(pa.org)).map((x) => x.actor)).toEqual([pa2.user, pa.user]);
  });

  it("a destination the org may not use is one 400 whatever the reason, and nothing is written", async () => {
    const { pa, pb } = await tenants();
    const otherOrgs = await liveChat(pb);
    const pending = await liveChat(pa, "pending");
    await verified(pb, "theirs@example.com");
    const answers = new Set<string>();
    for (const d of [
      dest("telegram", otherOrgs),
      dest("telegram", pending),
      dest("telegram", "424242"),
      dest("email", "theirs@example.com"),
      dest("email", "never@example.com"),
      dest("slack", "C01234567"),
    ]) {
      const r = await send(pa, "PUT", { ...OFF, destinations: [d] });
      const p = await problemOf(r);
      expect([d.destination, p.status, p.code]).toEqual([d.destination, 400, "validation_failed"]);
      answers.add(JSON.stringify(p));
    }
    expect(answers.size).toBe(1);
    expect(await events(pa.org)).toEqual([]);
    expect(await read(pa)).toEqual(OFF);
  });

  it("the same destination twice is 400, an address in two spellings included", async () => {
    const { pa } = await tenants();
    const chat = await liveChat(pa);
    await verified(pa, "ops@example.com");
    for (const pair of [
      [dest("telegram", chat), dest("telegram", chat, ["anomaly_alert"])],
      [dest("email", "ops@example.com"), dest("email", "OPS@example.com", ["anomaly_alert"])],
    ]) {
      const p = await problemOf(await send(pa, "PUT", { ...OFF, destinations: pair }));
      expect([p.status, p.code]).toEqual([400, "validation_failed"]);
    }
    expect(await events(pa.org)).toEqual([]);
  });

  it("AC-W2 (ADR-027): weekly_report is for an e-mail destination only; on a chat one it is a 400 that writes nothing", async () => {
    const { pa, pb } = await tenants();
    const chat = await liveChat(pa);
    await verified(pa, "ops@example.com");
    const bad = dest("telegram", chat, ["weekly_report"]);
    const p = await problemOf(await send(pa, "PUT", { ...OFF, destinations: [bad] }));
    expect([p.status, p.code]).toEqual([400, "validation_failed"]);
    expect(await events(pa.org)).toEqual([]);
    expect(await read(pa)).toEqual(OFF);
    // On an e-mail destination it is kept, with the other events, and only for this org.
    const ok = await send(pa, "PUT", {
      ...OFF,
      destinations: [dest("email", "ops@example.com", ["weekly_report", "anomaly_alert"])],
    });
    expect(ok.status).toBe(200);
    expect((await read(pa)).destinations[0]?.events).toEqual(["anomaly_alert", "weekly_report"]);
    expect(await read(pb)).toEqual(OFF);
    // Without it in the list, an org has no weekly e-mail: the default is off.
    expect((await read(pb)).destinations).toEqual([]);
  });

  it("refuses a body that names an org or a user, or an amount that is not a canonical string", async () => {
    const { pa, pb } = await tenants();
    for (const body of [
      { ...OFF, org_id: pb.org },
      { ...OFF, user_id: pb.user },
      { ...OFF, chat_ceiling: { amount_micros: 1000, currency: "USD" } },
      { ...OFF, chat_ceiling: { amount_micros: "-1", currency: "USD" } },
      { ...OFF, chat_ceiling: { amount_micros: "1.5", currency: "USD" } },
      { ...OFF, chat_ceiling: { amount_micros: "9223372036854775808", currency: "USD" } },
      { ...OFF, chat_ceiling: { amount_micros: "1", currency: "usd" } },
      { ...OFF, destinations: [dest("email", "a@example.com", [])] },
      { ...OFF, destinations: [dest("email", "a@example.com", ["approval_pending"])] },
      { chat_enabled: true },
    ]) {
      const p = await problemOf(await send(pa, "PUT", body));
      expect([JSON.stringify(body), p.status, p.code]).toEqual([
        JSON.stringify(body),
        400,
        "validation_failed",
      ]);
    }
    expect(await events(pa.org)).toEqual([]);
  });

  it("a ceiling of 0 and the largest ceiling are kept exactly", async () => {
    const { pa } = await tenants();
    for (const amount of ["0", "9223372036854775807"]) {
      const want = {
        ...OFF,
        chat_enabled: true,
        chat_ceiling: { amount_micros: amount, currency: "EUR" },
      };
      const r = await send(pa, "PUT", want);
      expect(r.status).toBe(200);
      expect(NotificationSettings.parse(await r.json())).toEqual(want);
    }
  });
});
