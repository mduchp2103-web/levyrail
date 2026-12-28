// REAL POSTGRES, ADR-038 §2.1, §2.3, §2.6, §2.7: the three routes of a check of a public page without
// an account. What is proved: off, asking is the router's own 404 and nothing is written, while the
// asker's read and withdrawal still work; a right ask stores one check in the system organization
// (never in a customer's), the answer carries the salt and the secret once and the database keeps
// only a hash; a verdict that arrives while the call waits makes it `201`; calls beyond the waiting
// cap are told `202` at once; a wrong secret, a withdrawn, expired or unknown check and a malformed
// identifier are one and the same 404 and each is counted per address; a refused host is `422` with
// no row and spends only the per-address count; Turnstile failing stores nothing; the sixth ask of an
// address in an hour is `429`; every answer is `no-store`.
import { createHash, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  PUBLIC_CHECK_ORG,
  claimPublicCheck,
  recordPublicCheck,
  withOrg,
} from "@levyrail/db";
import { delegatedTenant } from "../../../packages/db/test/delegated-fixtures.js";
import {
  describePg,
  freshPostgres,
  queryRows,
  type FreshPostgres,
} from "../../../packages/db/test/pg.js";
import { fakeHumanCheck } from "../src/auth/human-check.js";
import { createApp } from "../src/index.js";
import {
  CHECK_ASK_PER_HOUR,
  CHECK_READ_PER_HOUR,
  CHECK_WITHDRAW_PER_HOUR,
  secretHash,
} from "../src/routes/public-checks.js";
import { PEPPER } from "./actions-harness.js";

const HASH_KEY = "k".repeat(40);
const TEXT = "The library is open today";
const URL_OK = "https://www.example.org/news/launch";
const TOKEN = "fake-human-token";

interface Asked {
  readonly status: number;
  readonly body: Record<string, unknown>;
  readonly headers: Headers;
}

describePg("a check of a public page, the routes (ADR-038, real Postgres)", () => {
  let pgx: FreshPostgres;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
  });
  afterAll(async () => {
    await pgx.close();
  });

  /** Two customer organizations beside the system one; the app of this world. */
  const world = async (
    o: {
      enabled?: boolean;
      maxWaiting?: number;
      sleep?: (ms: number) => Promise<void>;
      waitMs?: number;
      /** The pool of the routes only (tests that make it fail). */
      db?: Db;
      /** The request budget of the app (default: the app's own 10 s). */
      timeoutMs?: number;
      appOrigin?: string;
    } = {},
  ) => {
    const k = String(++n);
    const a = await delegatedTenant(pgx, `ChkA${k}`, 1_000_000n);
    const b = await delegatedTenant(pgx, `ChkB${k}`, 1_000_000n);
    const logs: string[] = [];
    const app = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      ...(o.timeoutMs === undefined ? {} : { timeoutMs: o.timeoutMs }),
      publicChecks: {
        db: o.db ?? pgx.app,
        enabled: o.enabled ?? true,
        humanCheck: fakeHumanCheck(),
        appOrigin: o.appOrigin ?? null,
        ipHashKey: HASH_KEY,
        socketAddress: (c) => c.req.header("x-test-ip"),
        waitMs: o.waitMs ?? 0,
        pollMs: 5,
        ...(o.maxWaiting === undefined ? {} : { maxWaiting: o.maxWaiting }),
        ...(o.sleep === undefined ? {} : { sleep: o.sleep }),
        logger: {
          error: (m: string) => {
            logs.push(m);
          },
        },
      },
    });
    const call = async (
      path: string,
      body: unknown,
      ip = `198.51.100.${String(100 + n)}`,
    ): Promise<Asked> => {
      const res = await app.request(path, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-test-ip": ip },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      const json = ((): Record<string, unknown> => {
        try {
          return text === "" ? {} : (JSON.parse(text) as Record<string, unknown>);
        } catch {
          return { raw: text };
        }
      })();
      return { status: res.status, body: json, headers: res.headers };
    };
    const ask = (over: Record<string, unknown> = {}, ip?: string) =>
      call("/public/checks", { url: URL_OK, contains: TEXT, turnstile_token: TOKEN, ...over }, ip);
    return { a, b, app, call, ask, logs };
  };

  const rows = (q: ReturnType<typeof sql>) => queryRows<Record<string, unknown>>(pgx.admin, q);
  const checksIn = async (org: string) =>
    Number(
      (
        await rows(sql`select count(*)::int as n from verifications where org_id = ${org}::uuid`)
      )[0]?.["n"],
    );

  it("off: asking is the router's own 404 and writes nothing; the read and the withdrawal still work", async () => {
    const on = await world();
    const made = await on.ask();
    expect(made.status).toBe(202);
    const off = await world({ enabled: false });
    const unknown = await off.call("/public/nothing-here", {});
    const refused = await off.ask();
    expect(refused.status).toBe(unknown.status);
    expect(refused.body).toEqual({ ...unknown.body, instance: "/public/checks" });
    // The same headers too, before the body is read (a body that is not JSON changes nothing).
    expect([...refused.headers].sort()).toEqual([...unknown.headers].sort());
    // The preflight of the asking route is the router's 404 too; the other two stay.
    const pre = await off.app.request("/public/checks", { method: "OPTIONS" });
    expect(pre.status).toBe(404);
    const preRead = await off.app.request("/public/checks/x/result", { method: "OPTIONS" });
    expect(preRead.status).toBe(204);
    const junk = await off.app.request("/public/checks", { method: "POST", body: "not json" });
    expect(junk.status).toBe(404);
    const before = await checksIn(PUBLIC_CHECK_ORG);
    await off.ask();
    expect(await checksIn(PUBLIC_CHECK_ORG)).toBe(before);
    // The check made while it was on can still be read and withdrawn through the dark app.
    const id = made.body["public_id"] as string;
    const secret = made.body["check_secret"] as string;
    expect((await off.call(`/public/checks/${id}/result`, { check_secret: secret })).status).toBe(200); // prettier-ignore
    expect((await off.call(`/public/checks/${id}/withdrawal`, { check_secret: secret })).status).toBe(204); // prettier-ignore
  });

  it("a right ask: one check in the system organization, the answer holds salt and secret once, the database only a hash", async () => {
    const w = await world();
    const customers = [await checksIn(w.a.org), await checksIn(w.b.org)];
    const made = await w.ask();
    expect(made.status).toBe(202);
    expect(made.headers.get("Cache-Control")).toBe("no-store");
    expect(made.body).toMatchObject({ state: "reading", verdict: null, code: null });
    const id = made.body["verification_id"] as string;
    const secret = made.body["check_secret"] as string;
    const salt = made.body["salt"] as string;
    const [row] = await rows(sql`select org_id, type, state, public_check_id, check_secret_sha256,
      public_check_url, expected_sha256, payload from verifications where id = ${id}::uuid`);
    expect(row).toMatchObject({
      org_id: PUBLIC_CHECK_ORG,
      type: "web.page_contains",
      state: "reading",
      public_check_id: made.body["public_id"],
      public_check_url: URL_OK,
      check_secret_sha256: secretHash(secret),
    });
    expect(JSON.stringify(row)).not.toContain(secret);
    expect(JSON.stringify(row)).not.toContain(salt);
    // Two tenants: no customer organization gained a check, and neither sees it under its own scope.
    expect([await checksIn(w.a.org), await checksIn(w.b.org)]).toEqual(customers);
    for (const org of [w.a.org, w.b.org]) {
      const seen = await withOrg(pgx.app, org, (tx) =>
        queryRows<{ n: number }>(
          tx,
          sql`select count(*)::int as n from verifications where id = ${id}::uuid`,
        ),
      );
      expect(seen[0]?.n).toBe(0);
    }
    // A body that names a scope, or carries anything else, is refused: the request has no tenant field.
    for (const extra of [{ org_id: w.a.org }, { client_id: randomUUID() }, { agent: "x" }])
      expect((await w.ask(extra)).status).toBe(400);
  });

  it("a verdict that arrives while the call waits: 201 with the verdict, and the secret read is the same", async () => {
    let finished = false;
    const w = await world({
      waitMs: 2_000,
      sleep: async () => {
        if (finished) return;
        finished = true;
        // The lane hands out the oldest first: end every waiting check, this one among them.
        for (;;) {
          const job = await claimPublicCheck(pgx.worker, { on: true, leaseSeconds: 30 });
          if (job === null) break;
          await recordPublicCheck(pgx.worker, job, {
            verdict: "MISMATCH",
            code: "text",
            evidence: {
              fetched_at: new Date().toISOString(),
              status: 200,
              type: "text/html",
              bytes: 900,
              address_class: "public",
              redirects: 0,
            },
            checkedAt: new Date(),
          });
        }
      },
    });
    const made = await w.ask();
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ state: "done", verdict: "MISMATCH", code: "text" });
    const again = await w.call(`/public/checks/${made.body["public_id"] as string}/result`, {
      check_secret: made.body["check_secret"],
    });
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ state: "done", verdict: "MISMATCH", code: "text" });
    expect(again.body).not.toHaveProperty("check_secret");
    expect(again.body).not.toHaveProperty("salt");
  });

  it("at most the cap of calls wait at the same time; the others are told 202 at once", async () => {
    let inside = 0;
    let most = 0;
    const w = await world({
      maxWaiting: 2,
      waitMs: 2_000,
      sleep: async (ms) => {
        inside += 1;
        most = Math.max(most, inside);
        await new Promise((r) => setTimeout(r, ms));
        inside -= 1;
      },
    });
    const all = await Promise.all(
      Array.from({ length: 5 }, (_, i) => w.ask({}, `203.0.113.${String(10 + i)}`)),
    );
    expect(all.map((r) => r.status)).toEqual([202, 202, 202, 202, 202]);
    expect(most).toBeLessThanOrEqual(2);
    expect(most).toBeGreaterThan(0);
    // Every place was given back: a second round waits again (a leaked place would leave it at 0).
    most = 0;
    await Promise.all(
      Array.from({ length: 2 }, (_, i) => w.ask({}, `203.0.113.${String(30 + i)}`)),
    );
    expect(most).toBe(2);
  });

  it("a wrong secret, a withdrawn check and an unknown or malformed id are one 404, each counted per address", async () => {
    const w = await world();
    const made = await w.ask();
    const id = made.body["public_id"] as string;
    const secret = made.body["check_secret"] as string;
    const other = made.body["salt"] as string; // a well-formed secret that is not this check's
    const probes = [
      w.call(`/public/checks/${id}/result`, { check_secret: other }),
      w.call(`/public/checks/${"A".repeat(21)}A/result`, { check_secret: secret }),
      w.call(`/public/checks/not-an-id/result`, { check_secret: secret }),
      w.call(`/public/checks/${id}/result`, { check_secret: "short" }),
      w.call(`/public/checks/${id}/withdrawal`, { check_secret: other }),
    ];
    const shapes = (await Promise.all(probes)).map((r) => ({ status: r.status, title: r.body["title"], code: r.body["code"] })); // prettier-ignore
    expect(new Set(shapes.map((s) => JSON.stringify(s))).size).toBe(1);
    expect(shapes[0]).toMatchObject({ status: 404 });
    // The right secret works, withdraws, and then the same 404.
    expect((await w.call(`/public/checks/${id}/withdrawal`, { check_secret: secret })).status).toBe(204); // prettier-ignore
    const after = await w.call(`/public/checks/${id}/result`, { check_secret: secret });
    expect({ status: after.status, title: after.body["title"], code: after.body["code"] }).toEqual(shapes[0]); // prettier-ignore
    // Counted per address, the read and the withdrawal each by their own count: after the hour's tries
    // the next one is 429, even with a right secret.
    const ip = "192.0.2.77";
    for (let i = 0; i < CHECK_READ_PER_HOUR; i += 1)
      await w.call(`/public/checks/${id}/result`, { check_secret: other }, ip);
    expect((await w.call(`/public/checks/${id}/result`, { check_secret: secret }, ip)).status).toBe(429); // prettier-ignore
    const ip2 = "192.0.2.78";
    for (let i = 0; i < CHECK_WITHDRAW_PER_HOUR; i += 1)
      await w.call(`/public/checks/${id}/withdrawal`, { check_secret: other }, ip2);
    expect((await w.call(`/public/checks/${id}/withdrawal`, { check_secret: secret }, ip2)).status).toBe(429); // prettier-ignore
    // The reads of the first address did not use the second's withdrawals, and the reverse.
    expect((await w.call(`/public/checks/${id}/withdrawal`, { check_secret: other }, ip)).status).toBe(404); // prettier-ignore
  });

  it("a refused host: 422 with no row; Turnstile failing stores nothing; the sixth ask of an address is 429", async () => {
    const w = await world();
    await pgx.admin.execute(sql`insert into public_check_refused_hosts (host) values ('blocked.example.net')`); // prettier-ignore
    const before = await checksIn(PUBLIC_CHECK_ORG);
    const ip = "198.18.0.9";
    const blocked = await w.ask({ url: "https://www.blocked.example.net/a" }, ip);
    expect(blocked.status).toBe(422);
    expect(blocked.body).toMatchObject({ code: "host_refused" });
    const bad = await w.ask({ turnstile_token: "not-the-token" }, ip);
    expect(bad.status).toBe(400);
    expect(bad.body).toMatchObject({ code: "turnstile_failed" });
    expect(await checksIn(PUBLIC_CHECK_ORG)).toBe(before);
    // Both spent this address's count (a refused host and a failed Turnstile are counted before the
    // call to Cloudflare); three more pass, the next one is limited.
    const results: number[] = [];
    for (let i = 0; i < CHECK_ASK_PER_HOUR - 1; i += 1)
      results.push((await w.ask({ contains: `${TEXT} ${String(i)}` }, ip)).status);
    expect(results.slice(0, CHECK_ASK_PER_HOUR - 2)).toEqual(
      Array(CHECK_ASK_PER_HOUR - 2).fill(202),
    );
    expect(results[CHECK_ASK_PER_HOUR - 2]).toBe(429);
    expect(results.length).toBe(CHECK_ASK_PER_HOUR - 1);
  });

  it("the form of the request: a bad address, a short text, a body of another type; a credential changes nothing", async () => {
    const w = await world();
    const before = await checksIn(PUBLIC_CHECK_ORG);
    for (const over of [
      { url: "http://www.example.org/a" },
      { url: "https://127.0.0.1/a" },
      { url: "https://www.example.org/a?x=1" },
      { url: "https://user@www.example.org/a" },
      { contains: "too short" },
    ])
      expect([over, (await w.ask(over)).status]).toEqual([over, 400]);
    const res = await w.app.request("/public/checks", {
      method: "POST",
      headers: { "Content-Type": "text/plain", "x-test-ip": "203.0.113.200" },
      body: "{}",
    });
    expect(res.status).toBe(400);
    const withKey = await w.app.request("/public/checks", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer lr_live_x",
        "x-test-ip": "203.0.113.201",
      },
      body: JSON.stringify({ url: URL_OK, contains: TEXT, turnstile_token: TOKEN }),
    });
    // A credential changes nothing: the check is made as for anyone, in the system organization.
    expect(withKey.status).toBe(202);
    expect(await checksIn(PUBLIC_CHECK_ORG)).toBe(before + 1);
    const orgs = await rows(sql`select distinct org_id from verifications where id = ${((await withKey.json()) as { verification_id: string }).verification_id}::uuid`); // prettier-ignore
    expect(orgs).toEqual([{ org_id: PUBLIC_CHECK_ORG }]);
    // Nothing the request held reaches a log line.
    expect(w.logs.join("\n")).not.toContain("example.org");
  });

  it("the first read after the row fails: the answer still carries the secret, and the secret withdraws the check", async () => {
    const w = await world();
    const admin = (q: ReturnType<typeof sql>) => pgx.admin.execute(q);
    await admin(
      sql`revoke execute on function public_check_result(text, text) from public, levyrail_app`,
    );
    let made: Asked;
    try {
      made = await w.ask();
    } finally {
      await admin(sql`grant execute on function public_check_result(text, text) to levyrail_app`);
    }
    expect(w.logs.some((l) => l.startsWith("public check: the read failed"))).toBe(true); // it did fail
    expect(made.status).toBe(202);
    expect(made.body).toMatchObject({ state: "reading", verdict: null, code: null });
    expect(typeof made.body["check_secret"]).toBe("string");
    expect(typeof made.body["salt"]).toBe("string");
    expect(typeof made.body["retention_until"]).toBe("string");
    const id = made.body["public_id"] as string;
    expect((await w.call(`/public/checks/${id}/withdrawal`, { check_secret: made.body["check_secret"] })).status).toBe(204); // prettier-ignore
    expect(w.logs.join("\n")).not.toContain("example.org");
  });

  it("a commit whose answer is lost: one read finds the row, and the asker still gets the secret", async () => {
    const dialect = new PgDialect();
    // The pool of the routes runs `create_public_check` and then fails, as a connection cut after the commit.
    const cut = new Proxy(pgx.app, {
      get(target, prop, receiver) {
        if (prop !== "execute") return Reflect.get(target, prop, receiver) as unknown;
        return async (q: Parameters<Db["execute"]>[0]) => {
          const res = await target.execute(q);
          if (dialect.sqlToQuery(q as never).sql.includes("create_public_check"))
            throw new Error("connection lost after the commit");
          return res;
        };
      },
    });
    const w = await world({ db: cut });
    const before = await checksIn(PUBLIC_CHECK_ORG);
    const made = await w.ask();
    expect(await checksIn(PUBLIC_CHECK_ORG)).toBe(before + 1); // the check was made
    expect(made.status).toBe(202); // and the asker is told, with the means to withdraw it
    const id = made.body["public_id"] as string;
    expect((await w.call(`/public/checks/${id}/withdrawal`, { check_secret: made.body["check_secret"] })).status).toBe(204); // prettier-ignore
    expect(w.logs.join("\n")).not.toContain("connection lost after");
  });

  it("the domain is counted in the database: two hosts of one domain are one count of the day", async () => {
    const w = await world();
    const bucket = (kind: string, of: string) =>
      `${kind}:${createHash("sha256").update(of).digest("hex")}`;
    const countOf = async (b: string) =>
      Number(
        (await rows(sql`select coalesce(sum(count), 0)::int as n from rate_limit_buckets where bucket = ${b}`))[0]?.["n"], // prettier-ignore
      );
    const site = bucket("public_check_site", "example.org");
    const before = await countOf(site);
    expect((await w.ask({ url: "https://a.example.org/page" }, "198.51.100.1")).status).toBe(202);
    expect((await w.ask({ url: "https://www.example.org/page" }, "198.51.100.2")).status).toBe(202); // prettier-ignore
    // The route sent the registrable domain, not the host: both checks stand under one count of it,
    // and each host under its own.
    expect((await countOf(site)) - before).toBe(2);
    expect(await countOf(bucket("public_check_host", "a.example.org"))).toBeGreaterThanOrEqual(1);
    expect(await countOf(bucket("public_check_host", "example.org"))).toBeGreaterThanOrEqual(1);
  });

  it("the budget of the request is longer than its wait: a call that waits its whole time still answers 202 with the secret", async () => {
    // The app's own budget would end at timeoutMs; the route's wait equals it, and no worker answers.
    const w = await world({ timeoutMs: 300, waitMs: 300 });
    const made = await w.ask();
    expect(made.status).toBe(202);
    expect(typeof made.body["check_secret"]).toBe("string");
    expect(made.headers.get("cache-control")).toBe("no-store");
  });

  it("a request that is out of time before the row writes none: 503, and no row afterwards either", async () => {
    // A human check slower than the wait: the budget of the call is spent before `createPublicCheck`.
    const w = await world({ waitMs: 50 });
    const slow = {
      ...fakeHumanCheck(),
      verify: async () => {
        await new Promise((r) => setTimeout(r, 1_200));
        return true;
      },
    };
    const app = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      publicChecks: {
        db: pgx.app,
        enabled: true,
        humanCheck: slow,
        appOrigin: null,
        ipHashKey: HASH_KEY,
        socketAddress: (c) => c.req.header("x-test-ip"),
        waitMs: 50,
        pollMs: 5,
      },
    });
    const before = await checksIn(PUBLIC_CHECK_ORG);
    const res = await app.request("/public/checks", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-ip": "192.0.2.210" },
      body: JSON.stringify({ url: URL_OK, contains: TEXT, turnstile_token: TOKEN }),
    });
    expect(res.status).toBe(503);
    await new Promise((r) => setTimeout(r, 300));
    expect(await checksIn(PUBLIC_CHECK_ORG)).toBe(before);
    expect(w.logs).toEqual([]);
  });

  it("the first reads after a lost commit that fail too are tried again, and the secret still arrives", async () => {
    const dialect = new PgDialect();
    let failing = 2;
    const cut = new Proxy(pgx.app, {
      get(target, prop, receiver) {
        if (prop !== "execute") return Reflect.get(target, prop, receiver) as unknown;
        return async (q: Parameters<Db["execute"]>[0]) => {
          const text = dialect.sqlToQuery(q as never).sql;
          if (text.includes("public_check_result") && failing > 0) {
            failing -= 1;
            throw new Error("connection down");
          }
          const res = await target.execute(q);
          if (text.includes("create_public_check"))
            throw new Error("connection lost after the commit");
          return res;
        };
      },
    });
    const w = await world({ db: cut, sleep: () => Promise.resolve() });
    const made = await w.ask();
    expect(failing).toBe(0);
    expect(made.status).toBe(202);
    expect(typeof made.body["check_secret"]).toBe("string");
  });

  it("the answers of the read and the withdrawal name no identifier, and every answer, the router's own 404 too, is no-store", async () => {
    const w = await world({ appOrigin: "https://app.example.test" });
    const made = await w.ask();
    const id = made.body["public_id"] as string;
    for (const path of [`/public/checks/${id}/result`, `/public/checks/${id}/withdrawal`]) {
      const wrong = await w.call(path, { check_secret: "A".repeat(43) });
      expect(wrong.status).toBe(404);
      expect(JSON.stringify(wrong.body)).not.toContain(id);
      expect(wrong.headers.get("cache-control")).toBe("no-store");
      expect(wrong.headers.get("access-control-allow-origin")).toBe("https://app.example.test");
    }
    // The router's own answers under the same prefix (a method the route does not take).
    const get = await w.app.request(`/public/checks/${id}/result`);
    expect(get.status).toBe(404);
    expect(get.headers.get("cache-control")).toBe("no-store");
    expect(await get.text()).not.toContain(id);
    // The asking answers carry it on every status.
    const bad = await w.ask({ url: "not a url" });
    expect(bad.status).toBe(400);
    expect(bad.headers.get("cache-control")).toBe("no-store");
  });

  it("a body over 4 KiB is a 400 before anything is spent", async () => {
    const w = await world();
    const ip = "192.0.2.202";
    const big = await w.ask({ contains: "x".repeat(5000) }, ip);
    expect(big.status).toBe(400);
    expect(big.body).toMatchObject({ detail: "body too large" });
    expect((await w.ask({}, ip)).status).toBe(202);
  });

  it("hashes: the secret is kept only as the hash of its 32 bytes", () => {
    const bytes = Buffer.alloc(32, 7);
    expect(secretHash(bytes.toString("base64url"))).toBe(
      createHash("sha256").update(bytes).digest("hex"),
    );
  });
});
