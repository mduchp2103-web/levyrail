// ADR-026 §2.5 and §3.3 (AC-V1 to AC-V7, route side): `PUT /v1/policy`, a publish that names the
// version it was made from. PGlite with all migrations. Two orgs (A, B): the org and the author come
// from the credential, a version number belongs to its org, a mismatch writes nothing and uses no
// version number. The parallel case (AC-V8) is `packages/db/test/policy-put.pg.test.ts` on a real
// Postgres: one connection here.
import { randomUUID } from "node:crypto";
import { jcsSha256 } from "@levyrail/contracts";
import { PublishPolicyResponse } from "@levyrail/contracts/api";
import { policies } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  SESSION_COOKIE,
  csrfToken,
  newSessionSecret,
  sealSession,
} from "../src/auth/session-cookie.js";
import { createApp } from "../src/index.js";
import { PEPPER, call, setupActions } from "./actions-harness.js";

const SECRET = "s".repeat(40);
let t: Awaited<ReturnType<typeof setupActions>>;
let app: ReturnType<typeof createApp>;
beforeEach(async () => {
  admins.clear();
  t = await setupActions();
  app = createApp({
    db: t.db,
    apiKey: { pepper: PEPPER },
    session: { sessionSecret: SECRET },
    logger: { error: () => undefined },
  });
});
afterEach(async () => {
  await t.client.close();
});

type Org = typeof t.A;
type Role = "viewer" | "approver" | "admin" | "owner";
const doc = (n: number) => ({
  schema: "levyrail.policy.v1",
  default: "REQUIRE_APPROVAL",
  rules: [
    { id: `allow-${String(n)}`, effect: "ALLOW", when: { action_type: ["cms.publish_post"] } },
  ],
});
const json = async (r: Response) => (await r.json()) as Record<string, unknown>;
// The harness user holds the default role, which is below admin: a publisher is a new admin.
const admins = new Map<string, string>();
const adminOf = async (o: Org) => {
  const known = admins.get(o.org);
  if (known !== undefined) return known;
  const m = await member(o.org, "admin");
  admins.set(o.org, m.userId);
  return m.userId;
};
const person = async (o: Org, userId?: string) =>
  t.key(o.org, ["policies:write", "actions:read"], { userId: userId ?? (await adminOf(o)) });
const put = (key: string, body: unknown) => call(app, "PUT", "/v1/policy", key, body);
const post = (key: string, document: unknown) =>
  call(app, "POST", "/v1/policy/versions", key, { document });
const rowsOf = async (org: string) =>
  (await t.db.select().from(policies))
    .filter((p) => p.orgId === org)
    .map((p) => p.version)
    .sort((a, b) => a - b);

/** A new person of `org` with `role`: its user row, and a session as the verify route leaves it. */
async function member(org: string, role: Role) {
  const [personId, userId, sessionId] = [randomUUID(), randomUUID(), randomUUID()];
  const { secret, secretHash } = newSessionSecret();
  await t.db.execute(
    sql`insert into people (id, email) values (${personId}::uuid, ${`${role}-${personId}@example.com`})`,
  );
  await t.db.execute(
    sql`insert into users (id, org_id, display_name, person_id, role) values (${userId}::uuid, ${org}::uuid, ${role}, ${personId}::uuid, ${role})`,
  );
  await t.db.execute(sql`
    insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
    select ${sessionId}::uuid, ${org}::uuid, ${userId}::uuid, ${personId}::uuid, ${secretHash}, ${"0".repeat(64)},
           x.c, x.c + interval '8 hours' from (select clock_timestamp() as c) x`);
  return {
    userId,
    cookie: `${SESSION_COOKIE}=${sealSession(SECRET, sessionId, secret)}`,
    csrf: csrfToken(SECRET, sessionId),
  };
}
const putAsSession = (m: { cookie: string; csrf: string }, body: unknown, csrf = true) =>
  app.request("/v1/policy", {
    method: "PUT",
    headers: {
      Cookie: m.cookie,
      "Content-Type": "application/json",
      ...(csrf ? { "X-CSRF-Token": m.csrf } : {}),
    },
    body: JSON.stringify(body),
  });

describe("the publish (AC-V1 to AC-V4, AC-V7)", () => {
  it("AC-V1: an org with no policy publishes with null and gets version 1", async () => {
    const r = await put(await person(t.A), { if_version: null, document: doc(1) });
    expect(r.status).toBe(201);
    const out = PublishPolicyResponse.parse(await r.json());
    expect(out).toMatchObject({ version: 1, document_hash: jcsSha256(doc(1)) });
    expect(await rowsOf(t.A.org)).toEqual([1]);
  });

  it("AC-V2 and AC-V3: from 3 it makes 4, a stale 2 is a 409 that writes nothing and uses no number", async () => {
    const key = await person(t.A);
    for (const n of [1, 2, 3]) expect((await post(key, doc(n))).status).toBe(201);
    const stale = await put(key, { if_version: 2, document: doc(9) });
    expect(stale.status).toBe(409);
    const problem = await json(stale);
    expect(problem).toMatchObject({ code: "policy_version_conflict" });
    // The problem names no value of the stored policy.
    expect(JSON.stringify(problem)).not.toContain("allow-3");
    // AC-V10: no version, hash or document member either.
    for (const member of ["version", "document_hash", "document", "head", "rules"])
      expect(problem).not.toHaveProperty(member);
    expect(await rowsOf(t.A.org)).toEqual([1, 2, 3]);
    const ok = await put(key, { if_version: 3, document: doc(4) });
    expect(ok.status).toBe(201);
    expect(PublishPolicyResponse.parse(await ok.json()).version).toBe(4);
    expect(await rowsOf(t.A.org)).toEqual([1, 2, 3, 4]);
  });

  it("AC-V4: 1 for an org with no policy, and null for an org with one, are 409", async () => {
    const key = await person(t.A);
    expect((await put(key, { if_version: 1, document: doc(1) })).status).toBe(409);
    expect(await rowsOf(t.A.org)).toEqual([]);
    expect((await post(key, doc(1))).status).toBe(201);
    expect((await put(key, { if_version: null, document: doc(2) })).status).toBe(409);
    expect(await rowsOf(t.A.org)).toEqual([1]);
  });

  it("AC-V7: B's version number is no precondition for A, and B is untouched", async () => {
    const [a, b] = [await person(t.A), await person(t.B)];
    for (const n of [1, 2, 3]) expect((await post(a, doc(n))).status).toBe(201);
    for (const n of [1, 2, 3, 4, 5]) expect((await post(b, doc(n))).status).toBe(201);
    const wrong = await put(a, { if_version: 5, document: doc(9) });
    expect(wrong.status).toBe(409);
    expect(await json(wrong)).toMatchObject({ code: "policy_version_conflict" });
    expect(await rowsOf(t.B.org)).toEqual([1, 2, 3, 4, 5]);
    expect((await put(a, { if_version: 3, document: doc(4) })).status).toBe(201);
    expect(await rowsOf(t.B.org)).toEqual([1, 2, 3, 4, 5]);
  });

  it("the author is the credential's person, never the body", async () => {
    const key = await person(t.A);
    expect(
      (await put(key, { if_version: null, document: doc(1), created_by_user_id: t.B.user })).status,
    ).toBe(400);
    expect((await put(key, { if_version: null, document: doc(1) })).status).toBe(201);
    const [row] = (await t.db.select().from(policies)).filter((p) => p.orgId === t.A.org);
    expect(row?.createdByUserId).toBe(await adminOf(t.A));
  });
});

describe("the order of refusals (§2.5)", () => {
  it("401 without a credential; an agent key is wrong_principal_kind; a person without the scope is forbidden_scope", async () => {
    expect((await app.request("/v1/policy", { method: "PUT" })).status).toBe(401);
    const agent = await put(await t.agentKey(t.A), { if_version: null, document: doc(1) });
    expect(agent.status).toBe(403);
    expect(await json(agent)).toMatchObject({ code: "wrong_principal_kind" });
    const noScope = await put(
      await t.key(t.A.org, ["actions:read"], { userId: await adminOf(t.A) }),
      {
        if_version: null,
        document: doc(1),
      },
    );
    expect(noScope.status).toBe(403);
    expect(await json(noScope)).toMatchObject({ code: "forbidden_scope" });
    expect(await rowsOf(t.A.org)).toEqual([]);
  });

  it("below admin is insufficient_role with required_role, for a key and for a session, before the body is read", async () => {
    for (const role of ["viewer", "approver"] as const) {
      const m = await member(t.A.org, role);
      const viaKey = await put(await person(t.A, m.userId), { nonsense: true });
      expect(viaKey.status).toBe(403);
      expect(await json(viaKey)).toMatchObject({
        code: "insufficient_role",
        required_role: "admin",
      });
      const viaSession = await putAsSession(m, { nonsense: true });
      expect(viaSession.status).toBe(403);
      expect(await json(viaSession)).toMatchObject({
        code: "insufficient_role",
        required_role: "admin",
      });
    }
    expect(await rowsOf(t.A.org)).toEqual([]);
  });

  it("an admin and an owner may publish, by session too; a session without the CSRF header is refused first", async () => {
    const admin = await member(t.A.org, "admin");
    const noCsrf = await putAsSession(admin, { if_version: null, document: doc(1) }, false);
    expect(noCsrf.status).toBe(403);
    expect(await json(noCsrf)).toMatchObject({ code: "csrf_failed" });
    expect(await rowsOf(t.A.org)).toEqual([]);
    expect((await putAsSession(admin, { if_version: null, document: doc(1) })).status).toBe(201);
    const owner = await member(t.A.org, "owner");
    expect((await putAsSession(owner, { if_version: 1, document: doc(2) })).status).toBe(201);
    expect(await rowsOf(t.A.org)).toEqual([1, 2]);
  });

  it("CSRF is checked with the credential, before the role: a viewer session without the header is csrf_failed", async () => {
    const viewer = await member(t.A.org, "viewer");
    const res = await putAsSession(viewer, { if_version: null, document: doc(1) }, false);
    expect(res.status).toBe(403);
    expect(await json(res)).toMatchObject({ code: "csrf_failed" });
    // With the header it is the role that refuses.
    const withCsrf = await putAsSession(viewer, { if_version: null, document: doc(1) });
    expect(await json(withCsrf)).toMatchObject({ code: "insufficient_role" });
    expect(await rowsOf(t.A.org)).toEqual([]);
  });

  it("AC-V6: a bad shape is 400 validation_failed and writes nothing", async () => {
    const key = await person(t.A);
    const bad: unknown[] = [
      { document: doc(1) },
      { if_version: 0, document: doc(1) },
      { if_version: -1, document: doc(1) },
      { if_version: 1.5, document: doc(1) },
      { if_version: "3", document: doc(1) },
      { if_version: true, document: doc(1) },
      { if_version: [], document: doc(1) },
      { if_version: {}, document: doc(1) },
      { if_version: null },
      { if_version: null, document: doc(1), extra: 1 },
      { if_version: null, document: [] },
      "x",
    ];
    for (const body of bad) {
      const r = await put(key, body);
      expect([JSON.stringify(body), r.status]).toEqual([JSON.stringify(body), 400]);
      expect(await json(r)).toMatchObject({ code: "validation_failed" });
    }
    expect(await rowsOf(t.A.org)).toEqual([]);
  });

  it("a bad document is 422 invalid_policy whatever the version, and the version is checked last", async () => {
    const key = await person(t.A);
    expect((await post(key, doc(1))).status).toBe(201);
    const badDoc = { schema: "levyrail.policy.v1", default: "ALLOW_EVERYTHING", rules: [] };
    for (const v of [1, 7, null]) {
      const r = await put(key, { if_version: v, document: badDoc });
      expect(r.status).toBe(422);
      expect(await json(r)).toMatchObject({ code: "invalid_policy" });
    }
    expect(await rowsOf(t.A.org)).toEqual([1]);
  });
});
