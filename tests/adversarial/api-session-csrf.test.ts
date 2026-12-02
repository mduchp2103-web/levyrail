// Adversarial, real PostgreSQL (C6, Brief 34f: tests for merged C2 code). The session and key
// rules of docs/api-spec-v1.md §6.1, §6.3, §6.4 (#518, #528 sign-in; #556 keys; #568 usage) driven
// through the full `createApp` with two people in two accounts:
// - the CSRF token is bound to its own session: B's token with A's cookie writes nothing;
// - a cookie plus a Bearer key is `400 ambiguous_credentials`, even when both are the caller's own;
// - after sign-out the cookie opens nothing, and B's session is untouched;
// - revocation is immediate, and A cannot revoke B's key (the generic 404, B's key still works).
// The routes run on `levyrail_app` (row-level security applies); magic links and row counts use the
// admin connection, as in api-sign-in-keys.test.ts. Two tenants; no site is involved.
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
}

describePg("sessions, CSRF and key revocation across two accounts (real PostgreSQL)", () => {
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
        socketAddress: () => "203.0.113.10",
      },
    });
  type App = ReturnType<typeof app>;

  const signIn = async (a: App, who: string): Promise<Person> => {
    const token = newToken();
    const hash = tokenHash(token);
    if (hash === null) throw new Error("no hash");
    expect(
      await createMagicLink(pgx.admin, {
        email: `${who}-${randomUUID()}@example.com`,
        tokenHash: hash,
        ipHmac: keyedHash(KEY, "ip", "198.51.100.2"),
        ttlSeconds: 900,
        maxLive: 3,
      }),
    ).toBe(true);
    const res = await a.request("/v1/auth/magic-link/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { csrf_token: string; org: { id: string } };
    const cookie = res.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
    return { cookie, csrf: body.csrf_token, org: body.org.id };
  };
  const count = async (table: string): Promise<number> => {
    const r = await pgx.adminPool.query<{ n: number }>(`select count(*)::int as n from ${table}`);
    return r.rows[0]?.n ?? -1;
  };
  const code = async (res: Response): Promise<string> =>
    ((await res.json()) as { code: string }).code;
  const asSession = (p: Person, csrf: string | null = p.csrf): Record<string, string> => ({
    Cookie: p.cookie,
    ...(csrf === null ? {} : { "X-CSRF-Token": csrf }),
  });
  const mintKey = (a: App, headers: Record<string, string>, body: unknown) =>
    a.request("/v1/api-keys", {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  const bearer = (key: string) => ({ Authorization: `Bearer ${key}` });

  it("a CSRF token works only with its own session; a cookie plus a key is refused as ambiguous", async () => {
    const a = app();
    const ann = await signIn(a, "ann");
    const bob = await signIn(a, "bob");
    expect(ann.org).not.toBe(bob.org);
    expect(ann.csrf).not.toBe(bob.csrf);
    const keys = await count("api_keys");
    const switches = await count("kill_switches");
    const switchOrg = (headers: Record<string, string>) =>
      a.request("/v1/kill-switch", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ scope: "org", state: "on", reason: "csrf probe" }),
      });

    // Missing token, B's token, and a token of the right shape that nobody was given.
    for (const csrf of [null, bob.csrf, "x".repeat(ann.csrf.length)]) {
      const minted = await mintKey(a, asSession(ann, csrf), { kind: "human" });
      expect(minted.status).toBe(403);
      expect(await code(minted)).toBe("csrf_failed");
      const listed = await a.request("/v1/api-keys", { headers: asSession(ann, csrf) });
      expect(listed.status).toBe(403);
      expect(await code(listed)).toBe("csrf_failed");
      const out = await a.request("/v1/session", {
        method: "DELETE",
        headers: asSession(ann, csrf),
      });
      expect(out.status).toBe(403);
      expect(await code(out)).toBe("csrf_failed");
      // A route of the shared credential check (not a session-only route).
      const sw = await switchOrg(asSession(ann, csrf));
      expect(sw.status).toBe(403);
      expect(await code(sw)).toBe("csrf_failed");
    }
    // B's CSRF cookie and B's header with A's session cookie: the token is bound to the session,
    // not to the cookie it travels with.
    const swapped = ann.cookie.replace(
      /__Host-levyrail_csrf=[^;]*/,
      (bob.cookie.match(/__Host-levyrail_csrf=[^;]*/) ?? [""])[0],
    );
    expect(swapped).not.toBe(ann.cookie);
    const swap = await mintKey(a, { Cookie: swapped, "X-CSRF-Token": bob.csrf }, { kind: "human" });
    expect(swap.status).toBe(403);
    expect(await code(swap)).toBe("csrf_failed");
    expect(await count("api_keys")).toBe(keys);
    expect(await count("kill_switches")).toBe(switches);
    // The refused sign-outs ended nothing.
    expect((await a.request("/v1/session", { headers: asSession(ann) })).status).toBe(200);

    // Positive control: A's own token mints A's key.
    const ok = await mintKey(a, asSession(ann), { kind: "human" });
    expect(ok.status).toBe(201);
    const annKey = ((await ok.json()) as { key: string }).key;
    expect(await count("api_keys")).toBe(keys + 1);
    const swOk = await switchOrg(asSession(ann));
    expect(swOk.status).toBe(201);
    expect(await count("kill_switches")).toBe(switches + 1);

    // A cookie and an Authorization header together: 400, whoever they belong to, nothing written.
    for (const p of [ann, bob]) {
      const both = await mintKey(a, { ...asSession(p), ...bearer(annKey) }, { kind: "human" });
      expect(both.status).toBe(400);
      expect(await code(both)).toBe("ambiguous_credentials");
      const usage = await a.request("/v1/usage", {
        headers: { ...asSession(p), ...bearer(annKey) },
      });
      expect(usage.status).toBe(400);
      expect(await code(usage)).toBe("ambiguous_credentials");
    }
    // A worthless header counts too: the request is ambiguous before any key is looked up.
    const junk = { ...asSession(ann), Authorization: "Bearer nope" };
    const junkMint = await mintKey(a, junk, { kind: "human" });
    expect(junkMint.status).toBe(400);
    expect(await code(junkMint)).toBe("ambiguous_credentials");
    const junkUsage = await a.request("/v1/usage", { headers: junk });
    expect(junkUsage.status).toBe(400);
    expect(await code(junkUsage)).toBe("ambiguous_credentials");
    const junkOut = await a.request("/v1/session", { method: "DELETE", headers: junk });
    expect(junkOut.status).toBe(400);
    expect(await code(junkOut)).toBe("ambiguous_credentials");
    expect((await a.request("/v1/session", { headers: asSession(ann) })).status).toBe(200);
    expect(await count("api_keys")).toBe(keys + 1);
  });

  it("after sign-out the cookie opens nothing; B's session and A's keys are untouched", async () => {
    const a = app();
    const ann = await signIn(a, "ann");
    const bob = await signIn(a, "bob");
    const made = await mintKey(a, asSession(ann), { kind: "human" });
    expect(made.status).toBe(201);
    const annKey = ((await made.json()) as { key: string }).key;

    const out = await a.request("/v1/session", { method: "DELETE", headers: asSession(ann) });
    expect(out.status).toBe(204);

    const keys = await count("api_keys");
    const dead: [string, RequestInit][] = [
      ["/v1/session", { headers: asSession(ann) }],
      ["/v1/usage", { headers: asSession(ann) }],
      ["/v1/kill-switch", { headers: asSession(ann) }],
      ["/v1/api-keys", { headers: asSession(ann) }],
      [
        "/v1/api-keys",
        {
          method: "POST",
          headers: { ...asSession(ann), "Content-Type": "application/json" },
          body: JSON.stringify({ kind: "human" }),
        },
      ],
    ];
    for (const [path, init] of dead) {
      const res = await a.request(path, init);
      expect(res.status, `${init.method ?? "GET"} ${path}`).toBe(401);
      expect(await code(res)).toBe("unauthorized");
    }
    expect(await count("api_keys")).toBe(keys);
    // Signing out again is still 204 (an ended session, §6.3) and changes nothing for B.
    expect(
      (await a.request("/v1/session", { method: "DELETE", headers: asSession(ann) })).status,
    ).toBe(204);

    expect((await a.request("/v1/session", { headers: asSession(bob) })).status).toBe(200);
    expect((await a.request("/v1/usage", { headers: asSession(bob) })).status).toBe(200);
    // A key is not the session: the human key A made before signing out still works.
    expect((await a.request("/v1/usage", { headers: bearer(annKey) })).status).toBe(200);
  });

  it("revocation is immediate; A cannot revoke or see B's key, and B's key keeps working", async () => {
    const a = app();
    const ann = await signIn(a, "ann");
    const bob = await signIn(a, "bob");
    const make = async (p: Person, body: unknown) => {
      const res = await mintKey(a, asSession(p), body);
      expect(res.status).toBe(201);
      return (await res.json()) as { id: string; key: string };
    };
    const annAgent = await make(ann, { kind: "agent", agent_name: "ann-bot" });
    const bobAgent = await make(bob, { kind: "agent", agent_name: "bob-bot" });
    const revoke = (p: Person, id: string) =>
      a.request(`/v1/api-keys/${id}/revoke`, { method: "POST", headers: asSession(p) });

    // An agent key reads usage (actions:read) but is never a session.
    expect((await a.request("/v1/usage", { headers: bearer(annAgent.key) })).status).toBe(200);
    const keys = await count("api_keys");
    const minted = await mintKey(a, bearer(annAgent.key), { kind: "agent", agent_name: "x" });
    expect(minted.status).toBe(403);
    expect(await code(minted)).toBe("session_required");
    expect(await count("api_keys")).toBe(keys);

    // A against B's key: the generic 404, B's key not named back, still live and still working.
    const attack = await revoke(ann, bobAgent.id);
    expect(attack.status).toBe(404);
    const refusal = await attack.text();
    expect((JSON.parse(refusal) as { code: string }).code).toBe("not_found");
    expect(refusal).not.toContain(bobAgent.id);
    const unknown = await revoke(ann, randomUUID());
    expect(unknown.status).toBe(404);
    expect(unknown.headers.get("content-type")).toBe(attack.headers.get("content-type"));
    expect(await unknown.text()).toBe(refusal);
    const listedByA = await a.request("/v1/api-keys", { headers: asSession(ann) });
    expect(listedByA.status).toBe(200);
    const listA = await listedByA.text();
    expect(listA).toContain(annAgent.id);
    expect(listA).not.toContain(bobAgent.id);
    const listedByB = await a.request("/v1/api-keys", { headers: asSession(bob) });
    expect(listedByB.status).toBe(200);
    expect(await listedByB.text()).toContain(bobAgent.id);
    expect((await a.request("/v1/usage", { headers: bearer(bobAgent.key) })).status).toBe(200);
    const live = await pgx.adminPool.query<{ revoked: boolean }>(
      "select revoked_at is not null as revoked from api_keys where id = $1",
      [bobAgent.id],
    );
    expect(live.rows).toEqual([{ revoked: false }]);

    // Positive control: A revokes A's own key, and the very next request with it is refused.
    const own = await revoke(ann, annAgent.id);
    expect(own.status).toBe(200);
    expect(((await own.json()) as { revoked_at: string | null }).revoked_at).not.toBeNull();
    const after = await a.request("/v1/usage", { headers: bearer(annAgent.key) });
    expect(after.status).toBe(401);
    expect(await code(after)).toBe("unauthorized");
    // Revoking again: 200, same key, still refused.
    expect((await revoke(ann, annAgent.id)).status).toBe(200);
    expect((await a.request("/v1/usage", { headers: bearer(annAgent.key) })).status).toBe(401);
    expect((await a.request("/v1/usage", { headers: bearer(bobAgent.key) })).status).toBe(200);
  });
});
