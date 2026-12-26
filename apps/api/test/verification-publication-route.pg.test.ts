// REAL POSTGRES, ADR-032 §3.6a / api-spec §6.6k:
// `POST /v1/verifications/{id}/publication` under role levyrail_app. Two tenants (A, B), each with
// its own agent, connector accounts, people and sessions. What may be public is decided and tested in
// the database (C1's `verification_publishable`); here: who may call, the answer, the mapping of the
// database's refusals, and that another org's verification is the same 404 as an unknown one and
// writes nothing.
import { randomUUID } from "node:crypto";
import { VerificationPublicationResponse } from "@levyrail/contracts/api";
import { notionCreatePageAdapter } from "@levyrail/connectors-verified";
import { createRegistry } from "@levyrail/actions-core";
import { createApiKey } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import { type Org, verificationWorld } from "../../../packages/db/test/verification-fixtures.js";
import {
  SESSION_COOKIE,
  csrfToken,
  newSessionSecret,
  sealSession,
} from "../src/auth/session-cookie.js";
import { createApp } from "../src/index.js";
import { PEPPER, call } from "./actions-harness.js";

const SECRET = "s".repeat(40);
const ID = /^[A-Za-z0-9_-]{21}[AQgw]$/;
const path = (id: string) => `/v1/verifications/${id}/publication`;

interface Person {
  cookie: string;
  csrf: string;
  user: string;
}

const read = () => [
  {
    check: "connector_read",
    result: "pass",
    code: null,
    evidence: { title_sha256: "x" },
    checked_at: new Date().toISOString(),
  },
];

describePg("verification publication route (ADR-032 §3.6a, real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: ReturnType<typeof verificationWorld>;
  let app: ReturnType<typeof createApp>;
  let kid = "";

  beforeAll(async () => {
    pgx = await freshPostgres();
    w = verificationWorld(pgx, "Vp");
    const [k] = await queryRows<{ kid: string }>(
      pgx.admin,
      sql`select (add_receipt_signing_key('lr-202612-' || left(encode(sha256(decode(repeat('11', 32), 'hex')), 'hex'), 8),
                  decode(repeat('11', 32), 'hex'), 'https://levyrail.test')).kid`,
    );
    kid = k?.kid ?? "";
    app = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: SECRET },
      now: () => new Date(),
      registry: createRegistry([notionCreatePageAdapter]),
      verifyWait: { syncWaitMs: 50, pollMs: 10 },
      verifyHashKey: new Uint8Array(32).fill(7),
    });
  });
  afterAll(async () => {
    await pgx.close();
  });

  /** A signed-in person of `o` with `role`: the session carries the org, the user and the role. */
  const signIn = async (o: Org, role = "admin"): Promise<Person> => {
    const [user, personId, id] = [randomUUID(), randomUUID(), randomUUID()];
    const { secret, secretHash } = newSessionSecret();
    await pgx.admin.execute(
      sql`insert into people (id, email) values (${personId}::uuid, ${`p-${id.slice(0, 8)}@example.com`})`,
    );
    await pgx.admin.execute(
      sql`insert into users (id, org_id, display_name, person_id, role)
          values (${user}::uuid, ${o.org}::uuid, 'ann', ${personId}::uuid, ${role})`,
    );
    await pgx.admin.execute(sql`
      insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
      select ${id}::uuid, ${o.org}::uuid, ${user}::uuid, ${personId}::uuid, ${secretHash}, ${"0".repeat(64)},
             x.c, x.c + interval '8 hours' from (select clock_timestamp() as c) x`);
    return {
      cookie: `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}`,
      csrf: csrfToken(SECRET, id),
      user,
    };
  };
  const send = (p: Person, id: string, body?: unknown, raw?: string) =>
    app.request(path(id), {
      method: "POST",
      headers: { Cookie: p.cookie, "X-CSRF-Token": p.csrf, "Content-Type": "application/json" },
      body: raw ?? JSON.stringify(body),
    });
  const problemOf = async (r: Response) => {
    const text = await r.text();
    return { status: r.status, code: (JSON.parse(text) as { code?: string }).code, text };
  };
  const rows = (id: string) =>
    queryRows<{ n: string }>(
      pgx.admin,
      sql`select count(*)::text as n from verification_publications where verification_id = ${id}::uuid`,
    ).then((r) => Number(r[0]?.n));
  /** The time of the newest publication row of `id`, as the answer writes it (ms, UTC). */
  const latestAt = (id: string) =>
    queryRows<{ at: string }>(
      pgx.admin,
      sql`select to_char(occurred_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as at
            from verification_publications where verification_id = ${id}::uuid
           order by occurred_at desc limit 1`,
    ).then((r) => r[0]?.at);

  /** A verification of `o`, decided with `verdict`, and signed when `signed`. */
  const decided = async (o: Org, verdict: "VERIFIED" | "NOT_FOUND", signed: boolean) => {
    const { id } = await w.create(o);
    const job = (await w.claim()).find((r) => r.verification_id === id);
    await queryRows(
      pgx.worker,
      verdict === "VERIFIED"
        ? sql`select * from record_verification_read(${job?.job_id ?? ""}::uuid, ${job?.claim_token ?? ""}::uuid,
                ${JSON.stringify(read())}::jsonb, 'VERIFIED', null, null, 'reported', 'obj-1')`
        : sql`select * from record_verification_read(${job?.job_id ?? ""}::uuid, ${job?.claim_token ?? ""}::uuid,
                '[]'::jsonb, 'NOT_FOUND', 'item_not_found', null, 'reported', null)`,
    );
    if (signed) {
      const payload = Buffer.from('{"schema":"levyrail.verification_receipt.v1"}');
      await queryRows(
        pgx.admin,
        sql`insert into verification_signatures (id, org_id, verification_id, kid, payload, payload_sha256, signature)
            values (gen_random_uuid(), ${o.org}::uuid, ${id}::uuid, ${kid}, ${payload},
                    sha256(${payload}), decode(repeat('22', 64), 'hex'))`,
      );
    }
    return id;
  };

  /** A signed, VERIFIED re-check of a full VERIFIED verification of `o` (the scheduler's row). */
  const recheck = async (o: Org) => {
    const { id: orig } = await w.create(o, { tier: "full" });
    const first = (await w.claim()).find((r) => r.verification_id === orig);
    await queryRows(
      pgx.worker,
      sql`select * from record_verification_read(${first?.job_id ?? ""}::uuid, ${first?.claim_token ?? ""}::uuid,
            ${JSON.stringify(read())}::jsonb, 'VERIFIED', null, null, 'reported', 'obj-1')`,
    );
    const [re] = await queryRows<{ id: string }>(
      pgx.admin,
      sql`insert into verifications (id, org_id, agent_id, api_key_id, created_by_user_id, type, provider,
            account_id, object_id, since, tier, wait, external, expected_sha256, payload, state,
            rechecks_of, created_at)
          select gen_random_uuid(), org_id, agent_id, api_key_id, created_by_user_id, type, provider,
            account_id, object_id, since, tier, wait, external, expected_sha256, '{"title":"Launch notes"}',
            'reading', id, now()
            from verifications where id = ${orig}::uuid
          returning id`,
    );
    const id = re?.id ?? "";
    await queryRows(
      pgx.admin,
      sql`insert into verification_jobs (id, org_id, verification_id, run_after, created_at)
          values (gen_random_uuid(), ${o.org}::uuid, ${id}::uuid, now(), now())`,
    );
    const job = (await w.claim()).find((r) => r.verification_id === id);
    await queryRows(
      pgx.worker,
      sql`select * from record_verification_read(${job?.job_id ?? ""}::uuid, ${job?.claim_token ?? ""}::uuid,
            ${JSON.stringify(read())}::jsonb, 'VERIFIED', null, null, 'reported', 'obj-1')`,
    );
    const payload = Buffer.from('{"schema":"levyrail.verification_receipt.v1"}');
    await queryRows(
      pgx.admin,
      sql`insert into verification_signatures (id, org_id, verification_id, kid, payload, payload_sha256, signature)
          values (gen_random_uuid(), ${o.org}::uuid, ${id}::uuid, ${kid}, ${payload},
                  sha256(${payload}), decode(repeat('22', 64), 'hex'))`,
    );
    return id;
  };

  it("publishes a signed VERIFIED verification, answers the contract, and the same call again changes nothing", async () => {
    const [a] = await w.pair();
    const pa = await signIn(a);
    const id = await decided(a, "VERIFIED", true);

    const r1 = await send(pa, id, { public: true });
    expect(r1.status).toBe(200);
    expect(r1.headers.get("Cache-Control")).toBe("no-store");
    const b1 = VerificationPublicationResponse.parse(await r1.json());
    expect(Object.keys(b1).sort()).toEqual([
      "occurred_at",
      "public",
      "public_id",
      "verification_id",
    ]);
    expect(b1.verification_id).toBe(id);
    expect(b1.public).toBe(true);
    expect(b1.public_id).toMatch(ID);
    // ADR-032 §3.6a: the time of the row the answer rests on.
    expect(b1.occurred_at).toBe(await latestAt(id));

    // A double click does not rotate the link.
    const b2 = VerificationPublicationResponse.parse(
      await (await send(pa, id, { public: true })).json(),
    );
    expect(b2.public_id).toBe(b1.public_id);
    expect(b2.occurred_at).toBe(b1.occurred_at);
    expect(await rows(id)).toBe(1);

    // Withdrawn: the id is gone; publishing again mints a new one, never the old.
    const off = VerificationPublicationResponse.parse(
      await (await send(pa, id, { public: false })).json(),
    );
    expect([off.public, off.public_id]).toEqual([false, null]);
    expect(off.occurred_at).toBe(await latestAt(id));
    expect(Date.parse(off.occurred_at)).toBeGreaterThanOrEqual(Date.parse(b1.occurred_at));
    const again = VerificationPublicationResponse.parse(
      await (await send(pa, id, { public: true })).json(),
    );
    expect(again.public_id).toMatch(ID);
    expect(again.public_id).not.toBe(b1.public_id);
  });

  it("another org's verification is the same 404 as an unknown or malformed one, and nothing is written", async () => {
    // Two orgs, each with its own site (the fixture's) and its own verification.
    const [a, b] = await w.pair();
    const [pa, pb] = [await signIn(a), await signIn(b)];
    const [idA, idB] = [await decided(a, "VERIFIED", true), await decided(b, "VERIFIED", true)];
    const events = (id: string) =>
      queryRows<{ n: string }>(
        pgx.admin,
        sql`select count(*)::text as n from verification_events where verification_id = ${id}::uuid`,
      ).then((r) => Number(r[0]?.n));
    const eventsBefore = await events(idA);
    const rowOf = (id: string) =>
      queryRows<{ r: unknown }>(
        pgx.admin,
        sql`select to_jsonb(v) as r from verifications v where id = ${id}::uuid`,
      ).then((r) => JSON.stringify(r[0]?.r));
    const rowBefore = await rowOf(idA);

    // B's admin session on A's verification, for both bodies: the 404 of an unknown and of a
    // malformed id, status and body byte for byte.
    for (const body of [{ public: true }, { public: false }]) {
      const theirs = await problemOf(await send(pb, idA, body));
      const unknown = await problemOf(await send(pb, randomUUID(), body));
      const malformed = await problemOf(await send(pb, "not-a-uuid", body));
      expect(theirs.status).toBe(404);
      expect([unknown.status, malformed.status]).toEqual([404, 404]);
      expect(theirs.text).toBe(unknown.text);
      expect(theirs.text).toBe(malformed.text);
    }
    // Nothing written for A: no publication row, no event.
    expect(await rows(idA)).toBe(0);
    expect(await events(idA)).toBe(eventsBefore);
    expect(await rowOf(idA)).toBe(rowBefore);

    // The 404 is not the route failing for everyone: each org's own admin gets its 200.
    expect((await send(pa, idA, { public: true })).status).toBe(200);
    expect((await send(pb, idB, { public: true })).status).toBe(200);
    expect([await rows(idA), await rows(idB)]).toEqual([1, 1]);
  });

  it("not publishable is 409 not_publishable and writes nothing: unsigned, any verdict but VERIFIED, or a re-check", async () => {
    const [a] = await w.pair();
    const pa = await signIn(a);
    for (const id of [
      await decided(a, "VERIFIED", false),
      await decided(a, "NOT_FOUND", true),
      (await w.create(a)).id, // still being read
      await recheck(a), // a signed, VERIFIED re-check
    ]) {
      const r = await problemOf(await send(pa, id, { public: true }));
      expect([r.status, r.code]).toEqual([409, "not_publishable"]);
      expect(await rows(id)).toBe(0);
    }
  });

  it("a revoked kid: true on a published one that became ineligible is 409, and the page's id does not come back", async () => {
    const [a] = await w.pair();
    const pa = await signIn(a);
    const { id } = await w.create(a);
    const job = (await w.claim()).find((r) => r.verification_id === id);
    await queryRows(
      pgx.worker,
      sql`select * from record_verification_read(${job?.job_id ?? ""}::uuid, ${job?.claim_token ?? ""}::uuid,
            ${JSON.stringify(read())}::jsonb, 'VERIFIED', null, null, 'reported', 'obj-1')`,
    );
    // Its own key, of its own issuer, so that revoking it leaves the other cases' key live.
    const [k] = await queryRows<{ kid: string }>(
      pgx.admin,
      sql`select (add_receipt_signing_key('lr-202612-' || left(encode(sha256(decode(repeat('33', 32), 'hex')), 'hex'), 8),
                  decode(repeat('33', 32), 'hex'), 'https://doomed.test')).kid`,
    );
    const doomed = k?.kid ?? "";
    const payload = Buffer.from('{"schema":"levyrail.verification_receipt.v1"}');
    await queryRows(
      pgx.admin,
      sql`insert into verification_signatures (id, org_id, verification_id, kid, payload, payload_sha256, signature)
          values (gen_random_uuid(), ${a.org}::uuid, ${id}::uuid, ${doomed}, ${payload},
                  sha256(${payload}), decode(repeat('22', 64), 'hex'))`,
    );
    const on = VerificationPublicationResponse.parse(
      await (await send(pa, id, { public: true })).json(),
    );
    expect(on.public_id).toMatch(ID);

    await queryRows(pgx.admin, sql`select revoke_receipt_signing_key(${doomed}, 'compromised')`);
    const r = await problemOf(await send(pa, id, { public: true }));
    expect([r.status, r.code]).toEqual([409, "not_publishable"]);
    expect(r.text).not.toContain(on.public_id ?? "-");
    // Withdrawing still works (the person's way out, never a 409): 200, no id, one more row.
    expect(await rows(id)).toBe(1);
    const res = await send(pa, id, { public: false });
    expect(res.status).toBe(200);
    const off = VerificationPublicationResponse.parse(await res.json());
    expect([off.public, off.public_id]).toEqual([false, null]);
    expect(await rows(id)).toBe(2);
  });

  it("false on a verification never published is 200, false, null, and writes no row", async () => {
    const [a] = await w.pair();
    const pa = await signIn(a);
    const id = await decided(a, "VERIFIED", true);
    const r = await send(pa, id, { public: false });
    expect(r.status).toBe(200);
    const b = VerificationPublicationResponse.parse(await r.json());
    expect([b.verification_id, b.public, b.public_id]).toEqual([id, false, null]);
    // No row to rest on: the server's clock (ADR-032 §3.6a).
    expect(Math.abs(Date.parse(b.occurred_at) - Date.now())).toBeLessThan(60_000);
    expect(await rows(id)).toBe(0);
  });

  it("needs admin, read before the body: viewer and approver are 403 insufficient_role", async () => {
    const [a] = await w.pair();
    const id = await decided(a, "VERIFIED", true);
    for (const role of ["viewer", "approver"]) {
      const p = await signIn(a, role);
      const r = await problemOf(await send(p, id, undefined, "not json"));
      expect([r.status, r.code]).toEqual([403, "insufficient_role"]);
      // The role is read before the id: a malformed id is the same 403, never a 404.
      const malformed = await problemOf(await send(p, "not-a-uuid", { public: true }));
      expect([malformed.status, malformed.code]).toEqual([403, "insufficient_role"]);
    }
    expect(await rows(id)).toBe(0);
  });

  it("is session only: an agent key of either org is wrong_principal_kind, a person's key session_required, no CSRF is refused", async () => {
    const [a, b] = await w.pair();
    const pa = await signIn(a);
    const id = await decided(a, "VERIFIED", true);
    const agent = (await createApiKey(pgx.admin, a.org, ["actions:write", "actions:read"], { pepper: PEPPER, agentId: a.agent })).key; // prettier-ignore
    const human = (await createApiKey(pgx.admin, a.org, ["actions:read", "policies:write"], { pepper: PEPPER, userId: a.user })).key; // prettier-ignore
    const byAgent = await problemOf(await call(app, "POST", path(id), agent, { public: true }));
    expect([byAgent.status, byAgent.code]).toEqual([403, "wrong_principal_kind"]);
    // Another org's agent key is refused by the same rule, before any lookup of the id.
    const other = (await createApiKey(pgx.admin, b.org, ["actions:write", "actions:read"], { pepper: PEPPER, agentId: b.agent })).key; // prettier-ignore
    const byOther = await problemOf(await call(app, "POST", path(id), other, { public: true }));
    expect([byOther.status, byOther.code]).toEqual([403, "wrong_principal_kind"]);
    // Before any lookup: an unknown id with an agent key is the same 403, never the 404 (the body
    // differs only in `instance`, which echoes the path).
    const unknownByAgent = await problemOf(
      await call(app, "POST", path(randomUUID()), agent, { public: true }),
    );
    const noInstance = (text: string) => ({ ...(JSON.parse(text) as object), instance: null });
    expect(noInstance(unknownByAgent.text)).toEqual(noInstance(byAgent.text));
    const byHuman = await problemOf(await call(app, "POST", path(id), human, { public: true }));
    expect([byHuman.status, byHuman.code]).toEqual([403, "session_required"]);
    expect((await app.request(path(id), { method: "POST" })).status).toBe(401);
    const noCsrf = await problemOf(
      await app.request(path(id), {
        method: "POST",
        headers: { Cookie: pa.cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ public: true }),
      }),
    );
    expect([noCsrf.status, noCsrf.code]).toEqual([403, "csrf_failed"]);
    expect(await rows(id)).toBe(0);
  });

  it("the body is closed: anything but { public: boolean } is 400 validation_failed, and nothing is written", async () => {
    const [a] = await w.pair();
    const pa = await signIn(a);
    const id = await decided(a, "VERIFIED", true);
    const bad: [unknown, string?][] = [
      [{}],
      [{ public: "true" }],
      [{ public: true, public_id: "x".repeat(22) }],
      [{ public: true, org_id: randomUUID() }],
      [null],
      [undefined, "not json"],
      [undefined, `{"public":true,"pad":"${"x".repeat(2000)}"}`],
    ];
    for (const [body, raw] of bad) {
      const r = await problemOf(await send(pa, id, body, raw));
      expect([r.status, r.code]).toEqual([400, "validation_failed"]);
    }
    expect(await rows(id)).toBe(0);
  });
});
