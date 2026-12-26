// ADR-005 §2.1 and §5.1, §5.8: the magic-link request. PGlite with all migrations.
// Two tenants: N/A — nothing here reads or writes tenant data; no org exists before the first
// verify. Per-IP rate limit: it.todo until migration 0029 (#250) is on main.
import type { PGlite } from "@electric-sql/pglite";
import type { Db } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { freshPglite } from "../../../../packages/db/test/pglite.js";
import { FakeEmailSender } from "../../src/auth/email-sender.js";
import { fakeHumanCheck } from "../../src/auth/human-check.js";
import { EmailSendError } from "../../src/auth/resend-sender.js";
import type { AuthDeps } from "../../src/auth/magic-link.js";
import { createApp } from "../../src/index.js";

let client: PGlite;
let db: Db;
let mail: FakeEmailSender;
let logged: string[];
beforeEach(async () => {
  ({ client, db } = await freshPglite());
  mail = new FakeEmailSender();
  logged = [];
});
afterEach(async () => {
  await client.close();
});

const auth = (over: Partial<AuthDeps> = {}): AuthDeps => ({
  authDb: db,
  limitDb: db,
  humanCheck: fakeHumanCheck(),
  emailSender: mail,
  ipHashKey: "k".repeat(32),
  appOrigin: "https://app.example.com",
  socketAddress: () => "203.0.113.7",
  logger: { error: (m, e) => logged.push(`${m} ${e === undefined ? "" : "ERROR-OBJECT"}`) },
  ...over,
});
const app = (over: Partial<AuthDeps> = {}) =>
  createApp({ db, apiKey: { pepper: "p".repeat(40) }, auth: auth(over) });
const post = (a: ReturnType<typeof app>, body: unknown, headers: Record<string, string> = {}) =>
  a.request("/v1/auth/magic-link", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
const ok = (email: string) => ({ email, turnstile_token: "fake-human-token" });
const tokens = async () => {
  const result: unknown = await db.execute(
    sql`select email, token_hash, ip_hmac from magic_link_tokens`,
  );
  return (result as { rows: { email: string; token_hash: string; ip_hmac: string }[] }).rows;
};
const settle = () => new Promise((r) => setTimeout(r, 0));
const snapshot = async (res: Response) => ({
  status: res.status,
  body: await res.text(),
  headers: [...res.headers.entries()].sort(),
});

describe("POST /v1/auth/magic-link", () => {
  it("stores only the hash, sends one link with the token in the fragment, answers 202", async () => {
    const res = await post(app(), ok("  Ann@Example.com "));
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ status: "sent" });
    await settle();
    expect(mail.sent).toHaveLength(1);
    const link = /https:\/\/app\.example\.com\/auth\/callback#token=([A-Za-z0-9_-]{43})/.exec(
      mail.sent[0]?.text ?? "",
    );
    expect(mail.sent[0]?.to).toBe("ann@example.com");
    expect(link).not.toBeNull();
    const rows = await tokens();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.email).toBe("ann@example.com");
    expect(rows[0]?.token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(rows)).not.toContain(link?.[1] ?? "?");
    expect(JSON.stringify(rows)).not.toContain("203.0.113.7"); // the IP is stored as an HMAC
  });

  it("a first request, a repeat and a throttled address get byte-identical answers", async () => {
    const a = app();
    const first = await snapshot(await post(a, ok("ann@example.com")));
    const answers = [];
    for (let i = 0; i < 4; i++) answers.push(await snapshot(await post(a, ok("ann@example.com"))));
    const other = await snapshot(await post(a, ok("bob@example.com")));
    for (const x of [...answers, other]) expect(x).toEqual(first);
    await settle();
    // Three live tokens per address: the 4th and 5th request stored and sent nothing.
    expect((await tokens()).filter((t) => t.email === "ann@example.com")).toHaveLength(3);
    expect(mail.sent.filter((m) => m.to === "ann@example.com")).toHaveLength(3);
  });

  it("a failing e-mail provider changes nothing in the answer and is not retried", async () => {
    mail.failing = true;
    const res = await snapshot(await post(app(), ok("ann@example.com")));
    mail.failing = false;
    const fine = await snapshot(await post(app(), ok("bob@example.com")));
    expect(res).toEqual(fine);
    await settle();
    expect(mail.sent.map((m) => m.to)).toEqual(["bob@example.com"]);
    expect(logged.join()).toContain("e-mail provider failed");
    expect(logged.join()).not.toMatch(/ann@|ERROR-OBJECT/);
  });

  it("a failed human check is 400 turnstile_failed and stores and sends nothing", async () => {
    for (const body of [
      { email: "ann@example.com", turnstile_token: "wrong" },
      { email: "ann@example.com", turnstile_token: "" },
    ]) {
      const res = await post(app(), body);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { code: string }).code).toBe("turnstile_failed");
    }
    await settle();
    expect(await tokens()).toHaveLength(0);
    expect(mail.sent).toHaveLength(0);
  });

  it("the human check gets the client address behind the configured proxies, not a spoofed one", async () => {
    const seen: string[] = [];
    const a = app({
      trustedProxyHops: 1,
      humanCheck: { verify: (_t, ip) => (seen.push(ip), Promise.resolve(true)) },
    });
    await post(a, ok("ann@example.com"), { "X-Forwarded-For": "6.6.6.6, 198.51.100.9" });
    expect(seen).toEqual(["198.51.100.9"]);
    // No header although one proxy is configured: refuse, do not fall back to the socket.
    const res = await post(a, ok("bob@example.com"));
    expect(res.status).toBe(503);
    expect(seen).toHaveLength(1);
  });

  it("refuses a bad body before anything else: 400 validation_failed, nothing stored", async () => {
    const bad: unknown[] = [
      "not json",
      "[]",
      "null",
      { email: "ann@example.com" },
      { email: "ann@example.com", turnstile_token: 5 },
      { email: "ann@example.com", turnstile_token: "fake-human-token", org_id: "x" },
      { email: "not-an-address", turnstile_token: "fake-human-token" },
      { email: "a@b.com\nbcc: x@y.z", turnstile_token: "fake-human-token" },
      { email: `${"x".repeat(5000)}@b.com`, turnstile_token: "fake-human-token" },
    ];
    for (const body of bad) {
      const res = await post(app(), body);
      expect([JSON.stringify(body).slice(0, 40), res.status]).toEqual([
        JSON.stringify(body).slice(0, 40),
        400,
      ]);
      expect(((await res.json()) as { code: string }).code).toBe("validation_failed");
    }
    const withKey = await post(app(), ok("ann@example.com"), { Authorization: "Bearer x" });
    expect(withKey.status).toBe(400);
    await settle();
    expect(await tokens()).toHaveLength(0);
    expect(mail.sent).toHaveLength(0);
  });

  it("a database failure is 503 with nothing of the error in the answer or the log", async () => {
    const broken = {
      transaction: () =>
        Promise.reject(
          Object.assign(new Error("boom ann@example.com"), { code: "XX000", detail: "hash=abc" }),
        ),
    } as unknown as Db;
    const res = await post(app({ authDb: broken }), ok("ann@example.com"));
    expect(res.status).toBe(503);
    expect(await res.text()).not.toMatch(/ann@|boom|hash=/);
    expect(logged.join()).toContain("XX000");
    expect(logged.join()).not.toMatch(/ann@|boom|hash=|ERROR-OBJECT/);
    expect(mail.sent).toHaveLength(0);
  });

  it("a busy address lock (55P03) answers like a success and sends nothing", async () => {
    const busy = {
      transaction: () => Promise.reject(new Error("wrapped", { cause: { code: "55P03" } })),
    } as unknown as Db;
    const res = await snapshot(await post(app({ authDb: busy }), ok("ann@example.com")));
    const fine = await snapshot(await post(app(), ok("bob@example.com")));
    expect(res).toEqual(fine);
    await settle();
    expect(mail.sent.map((m) => m.to)).toEqual(["bob@example.com"]);
  });

  // Independent review (opus) at 20d3535.
  it("a chunked body without Content-Length is cut off at the limit, not read whole", async () => {
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        if (pulled > 2000) controller.close();
        else controller.enqueue(new Uint8Array(1024).fill(0x20));
      },
    });
    const res = await app().request("/v1/auth/magic-link", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: stream,
      duplex: "half",
    } as RequestInit);
    expect(res.status).toBe(400);
    expect(pulled).toBeLessThan(50); // 4 KiB limit; 2000 chunks were on offer
  });

  it("a body that is not sent as application/json is refused (no cross-site form post)", async () => {
    for (const type of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data"]) {
      const res = await post(app(), ok("ann@example.com"), { "Content-Type": type });
      expect([type, res.status]).toEqual([type, 400]);
    }
    const res = await post(app(), ok("ann@example.com"), {
      "Content-Type": "application/json; charset=utf-8",
    });
    expect(res.status).toBe(202);
    await settle();
    expect(mail.sent).toHaveLength(1);
  });

  it("a failing Resend sender is logged with its fixed reason (a status or no answer), never the key or the address", async () => {
    const reasons = [
      "resend: answered 401",
      "resend: answered 403",
      "resend: no answer (network, timeout or redirect)",
    ];
    for (const reason of reasons) {
      logged.length = 0;
      const failing = {
        send: () => Promise.reject(new EmailSendError(reason)),
      };
      await post(app({ emailSender: failing }), ok("ann@example.com"));
      await settle();
      expect(logged.join()).toContain(`magic link: e-mail provider failed: ${reason}`);
      expect(logged.join()).not.toMatch(/ann@/);
    }
  });

  it("another sender's error says only `error`: its message may hold an address", async () => {
    logged.length = 0;
    const failing = { send: () => Promise.reject(new Error("rejected ann@example.com")) };
    await post(app({ emailSender: failing }), ok("ann@example.com"));
    await settle();
    expect(logged.join()).toContain("magic link: e-mail provider failed: error");
    expect(logged.join()).not.toMatch(/ann@|rejected/);
  });

  it("a sender that throws synchronously still gets the same 202 and logs no error object", async () => {
    const throwing = {
      send: () => {
        throw new Error("sync boom ann@example.com");
      },
    };
    const res = await snapshot(await post(app({ emailSender: throwing }), ok("ann@example.com")));
    const fine = await snapshot(await post(app(), ok("bob@example.com")));
    expect(res).toEqual(fine);
    await settle();
    expect(logged.join()).toContain("e-mail provider failed");
    expect(logged.join()).not.toMatch(/ann@|boom|ERROR-OBJECT/);
  });

  it("an error whose cause chain is a cycle does not hang the request", async () => {
    const cyclic: Error & { cause?: unknown } = new Error("cycle");
    cyclic.cause = cyclic;
    const broken = { transaction: () => Promise.reject(cyclic) } as unknown as Db;
    const res = await post(app({ authDb: broken }), ok("ann@example.com"));
    expect(res.status).toBe(503);
  });

  it("the token is stored in a READ COMMITTED transaction, whatever the pool's default", async () => {
    const seen: unknown[] = [];
    const real = db as unknown as { transaction: (f: unknown, c?: unknown) => Promise<unknown> };
    const spying = {
      transaction: (f: unknown, config?: unknown) => {
        seen.push(config);
        return real.transaction(f, config);
      },
    } as unknown as Db;
    expect((await post(app({ authDb: spying }), ok("ann@example.com"))).status).toBe(202);
    expect(seen).toEqual([{ isolationLevel: "read committed" }]);
  });

  it("the route refuses to exist with a weak IP hash key", () => {
    for (const ipHashKey of ["", "short", "k".repeat(31)])
      expect(() => app({ ipHashKey })).toThrow(/LEVYRAIL_IP_HASH_KEY/);
  });

  it("the route does not exist when the auth dependencies are not wired", async () => {
    const bare = createApp({ db, apiKey: { pepper: "p".repeat(40) } });
    expect((await post(bare, ok("ann@example.com"))).status).toBe(404);
  });

  // Issue #271 (review of #267): the per-IP limit of ADR-005 §2.1 / §2.5 / §7.8.
  describe("per-IP limit of the request", () => {
    // `rate_limit_hit` cuts its hour at the full hour: a case that counts to three must not straddle it.
    beforeEach(async () => {
      const left = 3_600_000 - (Date.now() % 3_600_000);
      if (left < 20_000) await new Promise((r) => setTimeout(r, left + 500));
    }, 40_000);

    const from = (ip: string) => ({ socketAddress: () => ip, magicLinkIpPerHour: 2 });

    it("over the limit → 429 rate_limited with Retry-After, before the human check, nothing stored", async () => {
      const checked: string[] = [];
      const a = app({
        ...from("203.0.113.7"),
        humanCheck: { verify: (t) => (checked.push(t), Promise.resolve(true)) },
      });
      expect((await post(a, ok("a1@example.com"))).status).toBe(202);
      expect((await post(a, ok("a2@example.com"))).status).toBe(202);
      const refused = await post(a, ok("a3@example.com"));
      expect(refused.status).toBe(429);
      expect(((await refused.json()) as { code: string }).code).toBe("rate_limited");
      const retry = Number(refused.headers.get("Retry-After"));
      expect(retry).toBeGreaterThanOrEqual(1);
      expect(retry).toBeLessThanOrEqual(3600);
      expect(checked).toHaveLength(2); // the third request never reached Cloudflare
      await settle();
      expect((await tokens()).map((t) => t.email).sort()).toEqual([
        "a1@example.com",
        "a2@example.com",
      ]);
      expect(mail.sent).toHaveLength(2);
    });

    it("counts requests that fail the human check too, and another client is not affected", async () => {
      const a = app(from("203.0.113.7"));
      for (let i = 0; i < 2; i++)
        expect((await post(a, { email: "x@example.com", turnstile_token: "wrong" })).status).toBe(
          400,
        );
      expect((await post(a, ok("x@example.com"))).status).toBe(429);
      expect((await post(app(from("198.51.100.9")), ok("y@example.com"))).status).toBe(202);
    });

    it("the counter is in the database (a second instance shares it) and holds no address in clear", async () => {
      await post(app(from("203.0.113.7")), ok("a1@example.com"));
      await post(app(from("203.0.113.7")), ok("a2@example.com"));
      expect((await post(app(from("203.0.113.7")), ok("a3@example.com"))).status).toBe(429);
      const r: unknown = await db.execute(
        sql`select bucket, window_seconds from rate_limit_buckets`,
      );
      const rows = (r as { rows: { bucket: string; window_seconds: number }[] }).rows;
      expect(rows).toHaveLength(1);
      expect(rows[0]?.bucket).toMatch(/^magic_ip:[0-9a-f]{64}$/);
      expect(rows[0]?.window_seconds).toBe(3600);
    });

    it("fails closed when the counter cannot be written: 503, no human check, nothing stored", async () => {
      const checked: string[] = [];
      const broken = { execute: () => Promise.reject(new Error("down")) } as unknown as Db;
      const a = app({
        limitDb: broken,
        humanCheck: { verify: (t) => (checked.push(t), Promise.resolve(true)) },
      });
      expect((await post(a, ok("a@example.com"))).status).toBe(503);
      expect(checked).toHaveLength(0);
      expect(await tokens()).toHaveLength(0);
    });

    // Independent review (opus) at 568caf7.
    it("with the /v1 limiter also wired, a 429 of this route states the hourly limit, not the minute one", async () => {
      const both = createApp({
        db,
        apiKey: { pepper: "p".repeat(40) },
        auth: auth({ ...from("203.0.113.7"), magicLinkIpPerHour: 1 }),
        rateLimit: {
          ipHashKey: "k".repeat(32),
          socketAddress: () => "203.0.113.7",
          ipPerMinute: 120,
        },
      });
      const first = await post(both, ok("a1@example.com"));
      expect(first.status).toBe(202);
      expect(first.headers.get("RateLimit-Limit")).toBe("120"); // the only bucket that applied
      const refused = await post(both, ok("a2@example.com"));
      expect(refused.status).toBe(429);
      expect(refused.headers.get("RateLimit-Limit")).toBe("1");
      expect(refused.headers.get("RateLimit-Remaining")).toBe("0");
      const reset = Number(refused.headers.get("RateLimit-Reset"));
      expect(refused.headers.get("Retry-After")).toBe(String(reset));
      expect(reset).toBeGreaterThanOrEqual(1);
      expect(reset).toBeLessThanOrEqual(3600);
    });

    it("when hits are only queued (the database refused nothing), the refusal asks to retry soon, not in an hour", async () => {
      let release: () => void = () => undefined;
      const gate = new Promise<void>((r) => (release = r));
      const real = db as unknown as { execute: (q: unknown) => Promise<unknown> };
      const slow = { execute: (q: unknown) => gate.then(() => real.execute(q)) } as unknown as Db;
      const a = app({
        ...from("203.0.113.7"),
        limitDb: slow,
        magicLinkIpPerHour: 2,
        hitTimeoutMs: 5_000,
      });
      const waiting = [
        Promise.resolve(post(a, ok("a1@example.com"))),
        Promise.resolve(post(a, ok("a2@example.com"))),
      ];
      await settle();
      const third = await post(a, ok("a3@example.com")); // two hits are waiting: refused at once
      expect(third.status).toBe(429);
      expect(Number(third.headers.get("Retry-After"))).toBeLessThanOrEqual(5);
      release();
      expect((await Promise.all(waiting)).map((r) => r.status)).toEqual([202, 202]);
    });

    it("refuses a nonsense limit when the route is built", () => {
      for (const magicLinkIpPerHour of [0, -1, 1.5, Number.NaN])
        expect(() => app({ magicLinkIpPerHour })).toThrow(RangeError);
    });
  });
});
