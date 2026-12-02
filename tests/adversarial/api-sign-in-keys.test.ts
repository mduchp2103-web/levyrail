// Adversarial, real PostgreSQL (C6, founder #278 2/12 01:20 item b): the sign-in and self-service
// key code merged on 1/12 (#518, #528 verify route; #556 human keys; #558 null names), driven
// through the full `createApp`: two people sign in by magic link into two accounts; a link works
// once; a human key made by A's session is A's and reaches nothing of B (kill switch read and
// write). The routes run on `levyrail_app` (row-level security applies); the sign-in statement,
// the magic links the test issues and the row counts use the admin connection (this package has
// no driver of its own to open a `levyrail_auth` pool; apps/api/test/auth/magic-link-verify.pg.test.ts
// covers that pool). Two tenants; no site is involved (keys and switches are org- and key-scoped).
// Limits: one client address for all cases (verify 30 per hour, sign-ups 50 per day here).
import { randomUUID } from "node:crypto";
import { createMagicLink } from "@levyrail/db";
import { afterAll, beforeAll, expect, it } from "vitest";
import { FakeEmailSender } from "../../apps/api/src/auth/email-sender.js";
import { fakeHumanCheck } from "../../apps/api/src/auth/human-check.js";
import { keyedHash, newToken, tokenHash } from "../../apps/api/src/auth/identity.js";
import { createApp } from "../../apps/api/src/index.js";
import { type FreshPostgres, freshPostgres } from "../../packages/db/test/pg.js";
import { describePg } from "./fixture.js";

const SECRET = "s".repeat(40);
const KEY = "k".repeat(32);
const PEPPER = "adversarial-pepper".repeat(3);

interface Person {
  cookie: string;
  csrf: string;
  org: string;
  user: string;
}

describePg("sign-in and self-service keys across two accounts (real PostgreSQL)", () => {
  let pgx: FreshPostgres;

  beforeAll(async () => {
    pgx = await freshPostgres();
  });
  afterAll(async () => {
    await pgx.close();
  });

  const app = () =>
    createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: SECRET },
      auth: {
        authDb: pgx.admin,
        limitDb: pgx.app,
        humanCheck: fakeHumanCheck(),
        emailSender: new FakeEmailSender(),
        ipHashKey: KEY,
        appOrigin: "https://app.example.com",
        verify: { signupsPerIpDay: 50, freeBudgetMicros: 5_000_000n },
        socketAddress: () => "203.0.113.9",
      },
    });

  const issue = async (email: string): Promise<string> => {
    const token = newToken();
    const hash = tokenHash(token);
    if (hash === null) throw new Error("no hash");
    expect(
      await createMagicLink(pgx.admin, {
        email,
        tokenHash: hash,
        ipHmac: keyedHash(KEY, "ip", "198.51.100.1"),
        ttlSeconds: 900,
        maxLive: 3,
      }),
    ).toBe(true);
    return token;
  };
  const verify = (a: ReturnType<typeof app>, token: string) =>
    a.request("/v1/auth/magic-link/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token }),
    });
  const signIn = async (a: ReturnType<typeof app>, token: string): Promise<Person> => {
    const res = await verify(a, token);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      csrf_token: string;
      org: { id: string };
      user: { id: string };
    };
    const cookie = res.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
    return { cookie, csrf: body.csrf_token, org: body.org.id, user: body.user.id };
  };
  const count = async (table: string): Promise<number> => {
    const r = await pgx.adminPool.query<{ n: number }>(`select count(*)::int as n from ${table}`);
    return r.rows[0]?.n ?? -1;
  };

  it("a link works once, also after a successful sign-in; a body naming another org is refused and creates nothing", async () => {
    const a = app();
    const token = await issue(`ann-${randomUUID()}@example.com`);
    const ann = await signIn(a, token);
    const sessions = await count("sessions");
    const again = await verify(a, token);
    expect(again.status).toBe(400);
    expect(((await again.json()) as { code: string }).code).toBe("invalid_token");
    expect(again.headers.getSetCookie()).toEqual([]);
    expect(await count("sessions")).toBe(sessions);

    const fresh = await issue(`ann2-${randomUUID()}@example.com`);
    const smuggled = await a.request("/v1/auth/magic-link/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: fresh, org_id: ann.org }),
    });
    expect(smuggled.status).toBe(400);
    expect(((await smuggled.json()) as { code: string }).code).toBe("validation_failed");
    expect(smuggled.headers.getSetCookie()).toEqual([]);
    expect(await count("sessions")).toBe(sessions);
    // The token of the refused body is still good: the refusal consumed nothing.
    expect((await verify(a, fresh)).status).toBe(200);
  });

  it("a human key made by A's session is A's: it reads only A's switches and cannot switch B's key", async () => {
    const a = app();
    const ann = await signIn(a, await issue(`ann-${randomUUID()}@example.com`));
    const bob = await signIn(a, await issue(`bob-${randomUUID()}@example.com`));
    expect(ann.org).not.toBe(bob.org);

    const humanKey = async (p: Person) => {
      const res = await a.request("/v1/api-keys", {
        method: "POST",
        headers: {
          Cookie: p.cookie,
          "X-CSRF-Token": p.csrf,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ kind: "human" }),
      });
      expect(res.status).toBe(201);
      return (await res.json()) as { id: string; key: string; user: { id: string } };
    };
    const keyA = await humanKey(ann);
    const keyB = await humanKey(bob);
    expect(keyA.user.id).toBe(ann.user);
    expect(keyB.user.id).toBe(bob.user);

    const bearer = (key: string) => ({ Authorization: `Bearer ${key}` });
    const switchKey = (key: string, id: string, reason: string) =>
      a.request("/v1/kill-switch", {
        method: "POST",
        headers: { ...bearer(key), "Content-Type": "application/json" },
        body: JSON.stringify({ scope: "api_key", api_key_id: id, state: "on", reason }),
      });
    const switches = async (key: string) => {
      const res = await a.request("/v1/kill-switch", { headers: bearer(key) });
      expect(res.status).toBe(200);
      return (await res.json()) as {
        org: unknown;
        api_keys: { api_key_id: string; state: string }[];
      };
    };

    // Each side switches its own key on: rows exist on both sides, so the reads below can leak.
    expect((await switchKey(keyB.key, keyB.id, "bob switches his own key")).status).toBe(201);
    const before = await count("kill_switches");
    // Positive control: the very request A sends against B's key works on A's own key.
    expect((await switchKey(keyA.key, keyA.id, "ann switches her own key")).status).toBe(201);
    expect(await count("kill_switches")).toBe(before + 1);

    const seenByA = await switches(keyA.key);
    expect(seenByA.api_keys.find((k) => k.api_key_id === keyA.id)?.state).toBe("on");
    const seenText = JSON.stringify(seenByA);
    expect(seenText).not.toContain(keyB.id);
    expect(seenText).not.toContain(bob.org);

    // The same request on B's key: the generic 404, nothing written, B's key not named back.
    const attack = await switchKey(keyA.key, keyB.id, "switching another tenant's key");
    expect(attack.status).toBe(404);
    const refusal = await attack.text();
    expect((JSON.parse(refusal) as { code: string }).code).toBe("not_found");
    expect(refusal).not.toContain(keyB.id);
    expect(await count("kill_switches")).toBe(before + 1);
    // B reads its own switch exactly as B left it, and nothing of A.
    const seenByB = await switches(keyB.key);
    expect(seenByB.api_keys.find((k) => k.api_key_id === keyB.id)?.state).toBe("on");
    expect(JSON.stringify(seenByB)).not.toContain(keyA.id);

    // A human key is not a session: it cannot mint further keys (ADR-005 §2.9).
    const minted = await a.request("/v1/api-keys", {
      method: "POST",
      headers: { ...bearer(keyA.key), "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "human" }),
    });
    expect(minted.status).toBe(403);
  });
});
