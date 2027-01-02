// REAL POSTGRES, ADR-005 §21, through `createApp` with a short request budget: a sign-in by link or
// by code that the database holds up never spends the link or the code after the answer. The
// sign-in runs on the auth pool (`levyrail_auth`), everything else on the tenant pool. Two people in
// two organizations; each test has people of its own.
import * as schema from "@levyrail/db";
import type { Db } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { type FreshPostgres, describePg, freshPostgres } from "../../../../packages/db/test/pg.js";
import { FakeEmailSender } from "../../src/auth/email-sender.js";
import { fakeHumanCheck } from "../../src/auth/human-check.js";
import type { AuthDeps } from "../../src/auth/magic-link.js";
import { createApp } from "../../src/index.js";

const BUDGET_MS = 2_000;
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

describePg("a sign-in inside the request's time budget (real Postgres)", () => {
  let pgx: FreshPostgres;
  let authPool: pg.Pool;
  let app: ReturnType<typeof createApp>;
  const mail = new FakeEmailSender();
  const logged: string[] = [];
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    // One connection, so that a test can keep the sign-in waiting for it.
    authPool = new pg.Pool({ ...pgx.adminPool.options, max: 1 });
    authPool.on("error", () => undefined);
    authPool.on("connect", (client) => {
      void client.query("set role levyrail_auth");
    });
    const authDb: Db = drizzle(authPool, { schema });
    app = createApp({
      db: pgx.app,
      apiKey: { pepper: "p".repeat(40) },
      timeoutMs: BUDGET_MS,
      session: { sessionSecret: "s".repeat(40) },
      auth: {
        authDb,
        limitDb: pgx.app,
        magicLinkIpPerHour: 1_000,
        humanCheck: fakeHumanCheck(),
        emailSender: mail,
        ipHashKey: "k".repeat(32),
        appOrigin: "https://app.example.com",
        socketAddress: () => "203.0.113.7",
        logger: { error: (m: string) => void logged.push(m) },
        verify: {
          signupsPerIpDay: 500,
          verifyIpPerHour: 1_000,
          freeBudgetMicros: 5_000_000n,
          signInCode: true,
        },
      } satisfies AuthDeps,
    });
  });
  beforeEach(() => {
    logged.length = 0;
  });
  afterAll(async () => {
    await authPool.end();
    await pgx.close();
  });

  const post = async (route: string, body: unknown) =>
    await app.request(route, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  const ask = async (who: string) => {
    const email = `${who}${String(++n)}@example.com`;
    const before = mail.sent.length;
    expect(
      (await post("/v1/auth/magic-link", { email, turnstile_token: "fake-human-token" })).status,
    ).toBe(202);
    await expect.poll(() => mail.sent.length).toBe(before + 1);
    const text = mail.sent.at(-1)?.text ?? "";
    return {
      email,
      token: /#token=([A-Za-z0-9_-]+)/.exec(text)?.[1] ?? "",
      code: /type this code on the sign-in page: (\d{6})/.exec(text)?.[1] ?? "",
    };
  };
  type Asked = Awaited<ReturnType<typeof ask>>;
  const WAYS = [
    ["link", (w: Asked) => post("/v1/auth/magic-link/verify", { token: w.token })],
    ["code", (w: Asked) => post("/v1/auth/sign-in-code/verify", { email: w.email, code: w.code })],
  ] as const;
  const sessions = async (email: string) => {
    const r: unknown = await pgx.admin.execute(
      sql`select count(*)::int as n from sessions s join users u on u.id = s.user_id join people p on p.id = u.person_id where p.email = ${email}`,
    );
    return (r as { rows: { n: number }[] }).rows[0]?.n;
  };
  /** A `503` that says "send it again", before the budget's own one. */
  const expectRetryable = async (r: Response, ms: number) => {
    const body = (await r.json()) as { code: string; retryable: boolean; detail?: string };
    expect([r.status, body.code, body.retryable]).toEqual([503, "service_unavailable", true]);
    expect(body.detail).not.toBe("request timed out");
    expect(r.headers.get("Retry-After")).toBe("5");
    expect(r.headers.getSetCookie()).toEqual([]);
    expect(ms).toBeLessThan(BUDGET_MS);
  };

  it.each(WAYS)(
    "by %s: a statement that waits for a lock ends inside the budget, writes nothing, and the same one then signs in",
    async (_way, signIn) => {
      const [ann, bob] = [await ask("ann"), await ask("bob")];
      const holder = await pgx.adminPool.connect();
      try {
        await holder.query("begin");
        await holder.query("select 1 from magic_link_tokens where email = $1 for update", [ann.email]); // prettier-ignore
        const t0 = performance.now();
        const r = await signIn(ann);
        await expectRetryable(r, performance.now() - t0);
      } finally {
        await holder.query("rollback");
        holder.release();
      }
      // What was still running would take the lock now.
      await wait(300);
      expect(await sessions(ann.email)).toBe(0);
      expect(logged).toEqual([expect.stringMatching(/ verify: database error 57014$/)]);

      const [a, b] = [await signIn(ann), await signIn(bob)];
      expect([a.status, b.status]).toEqual([200, 200]);
      const org = async (x: Response) => ((await x.json()) as { org: { id: string } }).org.id;
      expect(await org(a)).not.toBe(await org(b));
      expect([await sessions(ann.email), await sessions(bob.email)]).toEqual([1, 1]);
      // used once, as ever
      expect((await signIn(ann)).status).toBe(400);
    },
  );

  it.each(WAYS)(
    "by %s: a connection that comes after half of the budget is not used, and the same one then signs in",
    async (_way, signIn) => {
      const cyd = await ask("cyd");
      const only = await authPool.connect();
      const t0 = performance.now();
      const pending = signIn(cyd);
      await wait(BUDGET_MS * 0.6);
      only.release();
      const r = await pending;
      await expectRetryable(r, performance.now() - t0);
      expect(await sessions(cyd.email)).toBe(0);
      expect(logged).toEqual([expect.stringMatching(/ verify: no time left in the request$/)]);
      expect((await signIn(cyd)).status).toBe(200);
      expect(await sessions(cyd.email)).toBe(1);
    },
  );

  it("the limit ends with its transaction: the connection goes back without one", async () => {
    const dee = await ask("dee");
    expect((await WAYS[0][1](dee)).status).toBe(200);
    const r = await authPool.query<{ statement_timeout: string }>("show statement_timeout");
    expect(r.rows[0]?.statement_timeout).toBe("0");
  });
});
