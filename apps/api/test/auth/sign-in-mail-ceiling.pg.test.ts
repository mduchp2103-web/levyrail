// REAL POSTGRES: ADR-005 §20 (R7-6) at the route. Over the day's ceiling the answer is the same as for
// a mail that is sent, nothing is sent, and the log names counts only. Two people with an account and
// two networks; the steps themselves are tested in packages/db/test/sign-in-mail-ceiling.pg.test.ts.
import { type SQL, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Hono } from "hono";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import * as schema from "@levyrail/db";
import type { Db } from "@levyrail/db";
import { type FreshPostgres, describePg, freshPostgres } from "../../../../packages/db/test/pg.js";
import { loadAuthConfig } from "../../src/auth/config.js";
import { FakeEmailSender } from "../../src/auth/email-sender.js";
import { fakeHumanCheck } from "../../src/auth/human-check.js";
import { mailDayNotes } from "../../src/auth/mail-day-note.js";
import { registerMagicLinkRequest } from "../../src/auth/magic-link.js";

const KEY = "k".repeat(32);

describe("the log lines of a day", () => {
  it("says each thing once a day, and again the next day", () => {
    let now = new Date("2027-01-11T10:00:00Z");
    const notes = mailDayNotes(10, () => now);
    expect(notes({ created: true, mailsToday: 5 })).toEqual([]);
    expect(notes({ created: false, mailsToday: null })).toEqual([]); // the address' own limits
    expect(notes({ created: false, mailsToday: 5 })).toEqual([
      "sign-in mail: the ceiling refused a mail at 5 of 10 today (UTC)",
    ]);
    expect(notes({ created: false, mailsToday: 5 })).toEqual([]);
    expect(notes({ created: true, mailsToday: 7 })).toEqual(["sign-in mail: 7 of 10 today (UTC)"]);
    expect(notes({ created: true, mailsToday: 10 })).toEqual([
      "sign-in mail: the day's ceiling is used up, 10 of 10 today (UTC)",
    ]);
    expect(notes({ created: false, mailsToday: 10 })).toEqual([]);
    now = new Date("2027-01-12T00:00:01Z");
    expect(notes({ created: true, mailsToday: 7 })).toHaveLength(1);
  });
});

describe("LEVYRAIL_SIGNIN_MAIL_PER_DAY", () => {
  const env = {
    LEVYRAIL_SESSION_SECRET: "s".repeat(40),
    LEVYRAIL_IP_HASH_KEY: "i".repeat(40),
    LEVYRAIL_SIGNUPS_ENABLED: "false",
  };
  const read = (v?: string) =>
    loadAuthConfig(
      v === undefined ? env : { ...env, LEVYRAIL_SIGNIN_MAIL_PER_DAY: v },
      "development",
      "postgres://x@localhost/x",
    ).limits.signInMailPerDay;
  it("unset is no ceiling; 10 to 999999 is one; anything else stops the start-up", () => {
    expect(read()).toBeNull();
    expect(read("10")).toBe(10);
    expect(read("999999")).toBe(999_999);
    for (const v of ["", "0", "9", "1000000", "-5", "1e3", "off"])
      expect(() => read(v), v).toThrow(/LEVYRAIL_SIGNIN_MAIL_PER_DAY/);
  });
});

describePg("the ceiling at POST /v1/auth/magic-link (real Postgres)", () => {
  let pgx: FreshPostgres;
  let pool: pg.Pool;
  let auth: Db;
  const logged: string[] = [];
  let mail: FakeEmailSender;
  const PEOPLE = ["ann@one.example", "bob@two.example"];

  beforeAll(async () => {
    pgx = await freshPostgres();
    pool = new pg.Pool({ ...pgx.adminPool.options, max: 5 });
    pool.on("connect", (client) => {
      void client.query("set role levyrail_auth");
    });
    auth = drizzle(pool, { schema });
    for (const email of PEOPLE)
      await pgx.admin.execute(
        sql`insert into people (id, email) values (gen_random_uuid(), ${email})`,
      );
  });
  beforeEach(async () => {
    logged.length = 0;
    mail = new FakeEmailSender();
    const q: SQL[] = [sql`delete from rate_limit_buckets`, sql`delete from magic_link_tokens`];
    for (const s of q) await pgx.admin.execute(s);
  });
  afterAll(async () => {
    await pool.end();
    await pgx.close();
  });

  const app = (ip: string, perDay?: number): Hono => {
    const a = new Hono();
    registerMagicLinkRequest(a, {
      authDb: auth,
      limitDb: pgx.app,
      magicLinkIpPerHour: 1000,
      humanCheck: fakeHumanCheck(),
      emailSender: mail,
      ipHashKey: KEY,
      appOrigin: "https://app.example.com",
      socketAddress: () => ip,
      logger: { error: (m, e) => logged.push(e === undefined ? m : `${m} with an error`) },
      ...(perDay === undefined ? {} : { signInMailPerDay: perDay }),
    });
    return a;
  };
  /** All a client can see of the answer. */
  const seen = async (a: Hono, email: string) => {
    const r = await a.request("/v1/auth/magic-link", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, turnstile_token: "fake-human-token" }),
    });
    return { status: r.status, headers: [...r.headers].sort(), body: await r.text() };
  };
  const sentTo = () => mail.sent.map((m) => m.to);

  it("(c) sent, refused at half, refused at 80 %, known or not: one answer; only the sent ones get a mail", async () => {
    const [ann, bob] = PEOPLE as [string, string];
    const [x, y] = [app("192.0.2.1", 10), app("192.0.2.2", 10)];
    const answers = [];
    for (let i = 0; i < 7; i++) answers.push(await seen(x, `new-${String(i)}@three.example`));
    // half is used: two people with an account are still sent one, each from another network
    answers.push(await seen(x, ann), await seen(y, bob), await seen(y, ann));
    // 8 of 10: a new network is refused now, whoever it asks for
    answers.push(await seen(x, bob), await seen(y, "new-9@three.example"));
    expect(answers[0]?.status).toBe(202);
    for (const a of answers) expect(a).toEqual(answers[0]);
    const expected = [0, 1, 2, 3, 4].map((i) => `new-${String(i)}@three.example`);
    await expect.poll(() => sentTo().length).toBe(8);
    expect(sentTo().sort()).toEqual([...expected, ann, ann, bob].sort());
    // Each instance says what it saw, once, with counts only.
    expect(logged.sort()).toEqual([
      "sign-in mail: 7 of 10 today (UTC)",
      "sign-in mail: 8 of 10 today (UTC)",
      "sign-in mail: the ceiling refused a mail at 5 of 10 today (UTC)",
      "sign-in mail: the ceiling refused a mail at 8 of 10 today (UTC)",
    ]);
  });

  it("(g) without the setting nothing is counted or refused", async () => {
    const a = app("192.0.2.3");
    for (let i = 0; i < 12; i++) await seen(a, `free-${String(i)}@three.example`);
    await expect.poll(() => sentTo().length).toBe(12);
    const r = (await pgx.admin.execute(
      sql`select 1 from rate_limit_buckets where bucket like 'sign_in_mail:%'`,
    )) as { rows: unknown[] };
    expect(r.rows).toEqual([]);
    expect(logged).toEqual([]);
  });

  it("a busy count answers the same 202 and sends nothing", async () => {
    const a = app("192.0.2.4", 10);
    const first = await seen(a, "one@three.example");
    await expect.poll(() => sentTo().length).toBe(1);
    const holder = await pgx.adminPool.connect();
    try {
      await holder.query("begin");
      await holder.query("select 1 from rate_limit_buckets where bucket like 'sign_in_mail:%' for update"); // prettier-ignore
      expect(await seen(a, "two@three.example")).toEqual(first);
    } finally {
      await holder.query("rollback");
      holder.release();
    }
    expect(sentTo()).toEqual(["one@three.example"]);
  });

  it("a ceiling that is no whole number above zero stops the route's set-up", () => {
    for (const v of [0, -1, 1.5]) expect(() => app("192.0.2.5", v)).toThrow(RangeError);
  });
});
