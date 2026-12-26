// REAL POSTGRES, ADR-032 §3.6a / api-spec §6.6k, "the owner's read":
// `GET /v1/verifications/{id}` gives `public` and `public_id`, true and the id only while
// `GET /public/verifications/{public_id}` answers that id, else false and null; agent keys read them
// too. `POST /v1/verifications` never sends them. Two tenants (A, B), each with its own agent,
// people, keys and verifications; what is public is decided in the database (C1's
// `verification_publication_of`, 0186), here: what the read says, to whom, and that it matches the
// public read.
import { randomUUID } from "node:crypto";
import { VerificationV1 } from "@levyrail/contracts/api";
import { notionCreatePageAdapter } from "@levyrail/connectors-verified";
import { createRegistry } from "@levyrail/actions-core";
import { actionAgents, createApiKey } from "@levyrail/db";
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
const PAGE = "0190a1b2-c3d4-4e5f-8a6b-7c8d9e0f1a2b";
const OBJ = "0190a1b2-c3d4-4e5f-8a6b-7c8d9e0f1a30";

const read = () => [
  {
    check: "connector_read",
    result: "pass",
    code: null,
    evidence: { title_sha256: "x" },
    checked_at: new Date().toISOString(),
  },
];

describePg("GET /v1/verifications/{id}: the owner's public and public_id (ADR-032 §3.6a)", () => {
  let pgx: FreshPostgres;
  let w: ReturnType<typeof verificationWorld>;
  let app: ReturnType<typeof createApp>;
  let kid = "";

  beforeAll(async () => {
    pgx = await freshPostgres();
    w = verificationWorld(pgx, "Vo");
    const [k] = await queryRows<{ kid: string }>(
      pgx.admin,
      sql`select (add_receipt_signing_key('lr-202612-' || left(encode(sha256(decode(repeat('33', 32), 'hex')), 'hex'), 8),
                  decode(repeat('33', 32), 'hex'), 'https://levyrail.test')).kid`,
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

  /** An admin of `o`, signed in: the one who publishes. */
  const admin = async (o: Org) => {
    const [user, personId, id] = [randomUUID(), randomUUID(), randomUUID()];
    const { secret, secretHash } = newSessionSecret();
    await pgx.admin.execute(
      sql`insert into people (id, email) values (${personId}::uuid, ${`p-${id.slice(0, 8)}@example.com`})`,
    );
    await pgx.admin.execute(
      sql`insert into users (id, org_id, display_name, person_id, role)
          values (${user}::uuid, ${o.org}::uuid, 'ann', ${personId}::uuid, 'admin')`,
    );
    await pgx.admin.execute(sql`
      insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
      select ${id}::uuid, ${o.org}::uuid, ${user}::uuid, ${personId}::uuid, ${secretHash}, ${"0".repeat(64)},
             x.c, x.c + interval '8 hours' from (select clock_timestamp() as c) x`);
    return {
      cookie: `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}`,
      csrf: csrfToken(SECRET, id),
    };
  };
  const publish = async (o: Org, id: string, on: boolean): Promise<string | null> => {
    const p = await admin(o);
    const r = await app.request(`/v1/verifications/${id}/publication`, {
      method: "POST",
      headers: { Cookie: p.cookie, "X-CSRF-Token": p.csrf, "Content-Type": "application/json" },
      body: JSON.stringify({ public: on }),
    });
    expect(r.status).toBe(200);
    return ((await r.json()) as { public_id: string | null }).public_id;
  };
  /** The two readers of `o` that may read its verifications: its agent's key and a person's key. */
  const readers = async (o: Org) => ({
    agent: (await createApiKey(pgx.admin, o.org, ["actions:write", "actions:read"], { pepper: PEPPER, agentId: o.agent })).key, // prettier-ignore
    person: (await createApiKey(pgx.admin, o.org, ["actions:read"], { pepper: PEPPER, userId: o.user })).key, // prettier-ignore
  });
  const get = async (key: string, id: string) => {
    const r = await call(app, "GET", `/v1/verifications/${id}`, key);
    return { status: r.status, text: await r.text() };
  };
  const state = (text: string) => {
    const b = VerificationV1.parse(JSON.parse(text));
    return { public: b.public, public_id: b.public_id };
  };
  /** The verification the public read answers for `publicId` (C1's `public_verification`), or null. */
  const publicRead = async (publicId: string) =>
    (
      await queryRows<{ verification_id: string }>(
        pgx.app,
        sql`select verification_id from public_verification(${publicId})`,
      )
    )[0]?.verification_id ?? null;

  /** Decide verification `id` of `o` VERIFIED by the worker, as in production, and sign it under `by`. */
  const decideAndSign = async (o: Org, id: string, by = kid) => {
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
          values (gen_random_uuid(), ${o.org}::uuid, ${id}::uuid, ${by}, ${payload},
                  sha256(${payload}), decode(repeat('22', 64), 'hex'))`,
    );
  };
  /** A signed VERIFIED verification of `o`, signed under `by`. */
  const signedVerified = async (o: Org, by = kid) => {
    const { id } = await w.create(o);
    await decideAndSign(o, id, by);
    return id;
  };

  it("never published: false and null, for the agent's key and a person's key of each org", async () => {
    const [a, b] = await w.pair();
    for (const o of [a, b]) {
      const id = await signedVerified(o);
      for (const key of Object.values(await readers(o))) {
        const r = await get(key, id);
        expect(r.status).toBe(200);
        expect(state(r.text)).toEqual({ public: false, public_id: null });
      }
    }
  });

  it("published: each org's readers see their own id, the one the public read answers; another org's key gets the same 404 as an unknown id", async () => {
    const [a, b] = await w.pair();
    const [va, vb] = [await signedVerified(a), await signedVerified(b)];
    const [pa, pb] = [await publish(a, va, true), await publish(b, vb, true)];
    expect(pa).toMatch(ID);
    expect(pb).toMatch(ID);
    expect(pa).not.toBe(pb);
    const [ra, rb] = [await readers(a), await readers(b)];

    for (const [key, id, own] of [
      [ra.agent, va, pa],
      [ra.person, va, pa],
      [rb.agent, vb, pb],
      [rb.person, vb, pb],
    ] as const) {
      const r = await get(key, id);
      expect(r.status).toBe(200);
      expect(state(r.text)).toEqual({ public: true, public_id: own });
      expect(await publicRead(own ?? "")).toBe(id);
    }

    // B's keys on A's verification: the generic 404 of an unknown id, byte for byte but for the
    // path it echoes (`instance`), and A's public id nowhere.
    const unknownId = randomUUID();
    const unknown = await get(rb.agent, unknownId);
    for (const key of [rb.agent, rb.person]) {
      const r = await get(key, va);
      expect(r.status).toBe(404);
      expect(r.text).toBe(unknown.text.replace(unknownId, va));
      expect(r.text).not.toContain(pa ?? "");
      expect(r.text).not.toContain("public");
    }
    // A second agent of the same org: the same 404 on the first agent's published verification, in
    // both orgs; the org's people (above) still read it.
    for (const [o, id, own] of [
      [a, va, pa],
      [b, vb, pb],
    ] as const) {
      const [second] = await pgx.admin
        .insert(actionAgents)
        .values({ orgId: o.org, name: "second" })
        .returning({ id: actionAgents.id });
      const k2 = (await createApiKey(pgx.admin, o.org, ["actions:write", "actions:read"], { pepper: PEPPER, agentId: second?.id ?? "" })).key; // prettier-ignore
      const r = await get(k2, id);
      expect(r.status).toBe(404);
      expect(r.text).toBe(unknown.text.replace(unknownId, id));
      expect(r.text).not.toContain(own ?? "");
    }
  });

  it("withdrawn: false and null, and the old id answers nowhere; published again: the new id", async () => {
    const [a, b] = await w.pair();
    const id = await signedVerified(a);
    const first = await publish(a, id, true);
    expect(await publish(a, id, false)).toBeNull();
    const { agent } = await readers(a);
    expect(state((await get(agent, id)).text)).toEqual({ public: false, public_id: null });
    expect(await publicRead(first ?? "")).toBeNull();

    const again = await publish(a, id, true);
    expect(again).not.toBe(first);
    expect(state((await get(agent, id)).text)).toEqual({ public: true, public_id: again });
    // B's own verification is untouched by A's publications.
    const vb = await signedVerified(b);
    expect(state((await get((await readers(b)).agent, vb)).text)).toEqual({
      public: false,
      public_id: null,
    });
  });

  it("POST /v1/verifications never carries them: not on create, not on the replay of a published one", async () => {
    const [a, b] = await w.pair();
    for (const o of [a, b]) {
      const { agent } = await readers(o);
      const idem = `owner-${randomUUID()}`;
      const body = {
        type: "notion.create_page",
        account: o.notion,
        expected: { parent: { page_id: PAGE }, title: "Launch notes" },
        object: { id: OBJ },
        since: new Date(Date.now() - 5 * 60_000).toISOString(),
      };
      const made = await call(app, "POST", "/v1/verifications", agent, body, idem);
      expect([201, 202]).toContain(made.status);
      const first = (await made.json()) as Record<string, unknown>;
      expect(Object.keys(first)).not.toContain("public");
      expect(Object.keys(first)).not.toContain("public_id");
      const id = String(first.verification_id);

      await decideAndSign(o, id);
      const publicId = await publish(o, id, true);
      expect(state((await get(agent, id)).text)).toEqual({ public: true, public_id: publicId });

      const replay = await call(app, "POST", "/v1/verifications", agent, body, idem);
      expect(replay.status).toBe(200);
      const again = (await replay.json()) as Record<string, unknown>;
      expect(again.verification_id).toBe(id);
      expect(again.state).toBe("done");
      expect(Object.keys(again)).not.toContain("public");
      expect(Object.keys(again)).not.toContain("public_id");
    }
  });

  it("still public in its latest row but no longer eligible (every key revoked): false and null, as the public read gives no row", async () => {
    const [a, b] = await w.pair();
    // A key of this case only (its own issuer, which may add one at once), so that revoking it
    // leaves the other cases' key alone.
    const [k] = await queryRows<{ kid: string }>(
      pgx.admin,
      sql`select (add_receipt_signing_key('lr-202612-' || left(encode(sha256(decode(repeat('44', 32), 'hex')), 'hex'), 8),
                  decode(repeat('44', 32), 'hex'), 'https://revoked.levyrail.test')).kid`,
    );
    const own = k?.kid ?? "";
    const [va, vb] = [await signedVerified(a, own), await signedVerified(b, own)];
    const [pa, pb] = [await publish(a, va, true), await publish(b, vb, true)];
    expect(await publicRead(pa ?? "")).toBe(va);
    await pgx.admin.execute(
      sql`update receipt_signing_keys set revoked_at = now(), revoke_reason = 'other', untrusted_from = created_at where kid = ${own}`,
    );
    for (const [o, id, old] of [
      [a, va, pa],
      [b, vb, pb],
    ] as const) {
      const r = await get((await readers(o)).agent, id);
      expect(r.status).toBe(200);
      expect(state(r.text)).toEqual({ public: false, public_id: null });
      expect(await publicRead(old ?? "")).toBeNull();
    }
  });
});
