// REAL POSTGRES, independent tester (C10): the signature of a verification on the wire (ADR-032
// §3.6, GET and the replayed POST of /v1/verifications). C2's file pins the three states with a
// stand-in signature; here the signature is a real one (a payload of the 18 keys, a test
// Ed25519 key signs, the owner's insert stores it) and the judge of what the API serves is the offline
// verifier of C3. What is tried: the served JWS verifies for its own id and for no other; a second
// agent of the same org and the other org get the generic 404, signed or not; a person's key sees
// the org's; a key without the scope reads nothing; nothing in the request (body, query, header)
// chooses the tenant or writes the signature; a conflicting replay shows no signature; the answer
// is never cached; forty reads while the signer commits are each `pending` or the whole JWS; and a
// revoked signing key does not make the API hide or rewrite what was stored.
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { createRegistry } from "@levyrail/actions-core";
import { notionCreatePageAdapter } from "@levyrail/connectors-verified";
import { VerificationV1 } from "@levyrail/contracts/api";
import { type ApiKeyScope, actionAgents, createApiKey } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import { type Org, verificationWorld } from "../../../packages/db/test/verification-fixtures.js";
import { verifyVerificationReceipt } from "../../../packages/sdk-ts/src/receipt/verification.js";
import { createApp } from "../src/index.js";
import { PEPPER, call } from "./actions-harness.js";

const ISS = "https://levyrail.test";
const PAGE = "0190a1b2-c3d4-4e5f-8a6b-7c8d9e0f1a2b";
const OBJ = "0190a1b2-c3d4-4e5f-8a6b-7c8d9e0f1a30";
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const rawPublic = Buffer.from(
  (publicKey.export({ format: "jwk" }) as { x: string }).x,
  "base64url",
);
const KID = `lr-202612-${createHash("sha256").update(rawPublic).digest("hex").slice(0, 8)}`;
const canon = (v: unknown): string =>
  JSON.stringify(v, (_k, x: unknown) =>
    x !== null && typeof x === "object" && !Array.isArray(x)
      ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1)))
      : x,
  );
const b64u = (b: Uint8Array | string) => Buffer.from(b).toString("base64url");
const jwks = (over: Record<string, unknown> = {}) => ({
  issuer: ISS,
  keys: [
    {
      kty: "OKP",
      crv: "Ed25519",
      alg: "EdDSA",
      use: "sig",
      kid: KID,
      x: rawPublic.toString("base64url"),
      status: "active",
      created_at: "2026-12-01T00:00:00.000Z",
      activated_at: "2026-12-02T00:00:00.000Z",
      retired_at: null,
      revoked_at: null,
      untrusted_from: null,
      ...over,
    },
  ],
});
const reads = () => [
  {
    check: "connector_read",
    result: "pass",
    code: null,
    evidence: { title_sha256: "x" },
    checked_at: new Date().toISOString(),
  },
];

describePg(
  "a verification's signature on the wire under attack (ADR-032 §3.6, real Postgres)",
  () => {
    let pgx: FreshPostgres;
    let w: ReturnType<typeof verificationWorld>;
    let app: ReturnType<typeof createApp>;

    beforeAll(async () => {
      pgx = await freshPostgres();
      w = verificationWorld(pgx, "Sw");
      await queryRows(
        pgx.admin,
        sql`select (add_receipt_signing_key(${KID}, ${rawPublic}, ${ISS})).kid`,
      );
      app = createApp({
        db: pgx.app,
        apiKey: { pepper: PEPPER },
        now: () => new Date(),
        registry: createRegistry([notionCreatePageAdapter]),
        verifyWait: { syncWaitMs: 50, pollMs: 10 },
        verifyHashKey: new Uint8Array(32).fill(7),
      });
    });
    afterAll(async () => {
      await pgx.close();
    });

    const keyOf = async (
      o: Org,
      who: { agent?: string; user?: string } = { agent: o.agent },
      scopes: ApiKeyScope[] = ["actions:read", "actions:write"],
    ) =>
      (
        await createApiKey(pgx.admin, o.org, scopes, {
          pepper: PEPPER,
          ...(who.agent === undefined ? {} : { agentId: who.agent }),
          ...(who.user === undefined ? {} : { userId: who.user }),
        })
      ).key;
    const secondAgent = async (o: Org) =>
      (
        await pgx.admin
          .insert(actionAgents)
          .values({ orgId: o.org, name: `second-${randomUUID().slice(0, 8)}` })
          .returning()
      )[0]?.id ?? "";

    /** Stores a receipt for `id` as the owner would (see the note inside). */
    const storeSignature = async (id: string) => {
      // The writer of 0163 is not on main yet: the receipt is built here (the 18 keys of §3.6, the
      // forms the offline verifier takes) and stored as the owner would, so that what is tested is
      // what the API serves from `verification_signatures`, not how it got there.
      const payload = canon({
        iss: ISS,
        schema: "levyrail.verification_receipt.v1",
        verification_id: id,
        type: "notion.create_page",
        provider: "notion",
        object_sha256: "ab".repeat(32),
        since: "2026-12-24T12:00:00.000Z",
        since_by: "caller",
        expected_sha256: "cd".repeat(32),
        verdict: "VERIFIED",
        code: null,
        checks: [
          { check: "connector_read", result: "pass", checked_at: "2026-12-24T12:00:03.120Z" },
        ],
        matched_by: "reported",
        failed: null,
        external_sha256: "ef".repeat(32),
        duplicate_of: null,
        rechecks_of: null,
        tier: "lite",
      });
      const header = `{"alg":"EdDSA","kid":"${KID}","typ":"levyrail-verification+jws"}`;
      const sig = sign(null, Buffer.from(`${b64u(header)}.${b64u(payload)}`, "ascii"), privateKey);
      const org = (
        await queryRows<{ org_id: string }>(
          pgx.admin,
          sql`select org_id from verifications where id = ${id}::uuid`,
        )
      )[0]?.org_id;
      await queryRows(
        pgx.admin,
        sql`insert into verification_signatures (id, org_id, verification_id, kid, payload, payload_sha256, signature)
              values (gen_random_uuid(), ${org}::uuid, ${id}::uuid, ${KID}, convert_to(${payload}, 'UTF8'),
                      sha256(convert_to(${payload}, 'UTF8')), ${sig})`,
      );
      return payload;
    };

    /** A verification of `o` decided VERIFIED, its signing job claimed: `finish` signs and stores. */
    const decided = async (o: Org, existing?: string) => {
      const id = existing ?? (await w.create(o)).id;
      const job = (await w.claim()).find((r) => r.verification_id === id);
      await queryRows(
        pgx.worker,
        sql`select * from record_verification_read(${job?.job_id}::uuid, ${job?.claim_token}::uuid,
            ${JSON.stringify(reads())}::jsonb, 'VERIFIED', null, null, 'reported', 'obj-1')`,
      );
      const finish = () => storeSignature(id);
      return { id, finish };
    };
    const get = async (key: string, id: string, path = `/v1/verifications/${id}`) => {
      const r = await call(app, "GET", path, key);
      return { status: r.status, text: await r.text(), cache: r.headers.get("cache-control") };
    };
    const sigOf = (text: string) => VerificationV1.parse(JSON.parse(text)).signature;
    const verify = (jws: string, id: string, j: unknown = jwks()) =>
      verifyVerificationReceipt(jws, j, { expectedIssuer: ISS, expectedVerificationId: id });

    it("the JWS the API serves is the stored receipt: valid for its own id and no other, on GET and on a replayed POST", async () => {
      const [a, b] = await w.pair();
      const ka = await keyOf(a);
      const sent = {
        type: "notion.create_page",
        account: a.notion,
        expected: { parent: { page_id: PAGE }, title: "Launch notes" },
        object: { id: OBJ },
        since: new Date(Date.now() - 5 * 60_000).toISOString(),
      };
      const first = await call(app, "POST", "/v1/verifications", ka, sent, "sw-1");
      expect(first.status).toBe(202);
      const id = VerificationV1.parse(await first.json()).verification_id;
      // decide and sign this very verification, as the worker and the signer would
      await (await decided(a, id)).finish();

      const viaGet = await get(ka, id);
      expect(viaGet.status).toBe(200);
      expect(viaGet.cache).toBe("no-store");
      const g = sigOf(viaGet.text);
      expect(g).not.toBeNull();
      expect(g).not.toBe("pending");
      const { kid, jws } = g as { kid: string; jws: string };
      expect(kid).toBe(KID);
      expect(Object.keys(g as object).sort()).toEqual(["jws", "kid"]);
      expect((await verify(jws, id)).result).toBe("valid");
      // the replayed POST carries the same bytes, with the same cache rule
      const replay = await call(app, "POST", "/v1/verifications", ka, sent, "sw-1");
      expect(replay.status).toBe(200);
      expect(replay.headers.get("cache-control")).toBe("no-store");
      expect(VerificationV1.parse(await replay.json()).signature).toEqual(g);
      // it is this verification's receipt only
      const other = await decided(a);
      await other.finish();
      const otherJws = (sigOf((await get(ka, other.id)).text) as { jws: string }).jws;
      expect((await verify(jws, other.id)).result).toBe("malformed");
      expect((await verify(otherJws, id)).result).toBe("malformed");
      expect((await verify(otherJws, other.id)).result).toBe("valid");
      // and the other org never gets it, by id or by a replay of the same idempotency key
      const kb = await keyOf(b);
      expect((await get(kb, id)).status).toBe(404);
      expect((await call(app, "POST", "/v1/verifications", kb, sent, "sw-1")).status).toBe(404);
    });

    it("a second agent of the same org gets the generic 404; a person's key reads the org's; no read scope reads nothing", async () => {
      const [a] = await w.pair();
      const ka = await keyOf(a);
      const d = await decided(a);
      await d.finish();
      const second = await secondAgent(a);
      const k2 = await keyOf(a, { agent: second });
      const unknown = await get(k2, randomUUID());
      expect(unknown.status).toBe(404);
      const r = await get(k2, d.id);
      expect(r.status).toBe(404);
      expect(r.text).toBe(
        unknown.text.replace(/"instance":"[^"]*"/, `"instance":"/v1/verifications/${d.id}"`),
      );
      expect(r.text).not.toContain(KID);
      // the person (an admin of the org) holds no agent: the org's verifications are theirs
      const admin = await w.person(a, "admin");
      const kp = await keyOf(a, { user: admin });
      const p = await get(kp, d.id);
      expect(p.status).toBe(200);
      expect(sigOf(p.text)).toMatchObject({ kid: KID });
      // a key without actions:read
      const kw = await keyOf(a, { agent: a.agent }, ["actions:write"]);
      const denied = await get(kw, d.id);
      expect([401, 403]).toContain(denied.status);
      expect(denied.text).not.toContain(KID);
      expect(denied.text).not.toMatch(/[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}/);
      expect(sigOf((await get(ka, d.id)).text)).toMatchObject({ kid: KID });
    });

    it("nothing in the request picks the tenant or writes the signature", async () => {
      const [a, b] = await w.pair();
      const [ka, kb] = [await keyOf(a), await keyOf(b)];
      const d = await decided(a);
      await d.finish();
      const mine = await decided(b);
      // a person's key has no agent to narrow it, so only the org stops this read
      const kbp = await keyOf(b, { user: await w.person(b, "admin") });
      // B asks for A's id with every kind of claim that it is A's
      const h = (key: string, extra: Record<string, string>) =>
        app.request(`/v1/verifications/${d.id}?org_id=${a.org}&org=${a.org}&agent_id=${a.agent}`, {
          headers: {
            Authorization: `Bearer ${key}`,
            "X-Org-Id": a.org,
            "X-Levyrail-Org": a.org,
            "X-Tenant-Id": a.org,
            "X-Agent-Id": a.agent,
            ...extra,
          },
        });
      for (const key of [kb, kbp]) {
        for (const extra of [{}, { "X-Forwarded-For": "10.0.0.1" }, { Cookie: `org=${a.org}` }]) {
          const r = await h(key, extra);
          expect(r.status).toBe(404);
          expect(await r.text()).not.toContain(KID);
        }
      }
      // a POST that names a signature (a field of the answer) does not write one
      const forged = await call(
        app,
        "POST",
        "/v1/verifications",
        kb,
        {
          type: "notion.create_page",
          account: b.notion,
          expected: { parent: { page_id: PAGE }, title: "Launch notes" },
          object: { id: OBJ },
          since: new Date(Date.now() - 5 * 60_000).toISOString(),
          signature: { kid: KID, jws: "a.b.c" },
          verdict: "VERIFIED",
        },
        "sw-forged",
      );
      expect(forged.status).toBeLessThan(500);
      const text = await forged.text();
      expect(text).not.toContain("a.b.c");
      const rows = await queryRows<{ n: number }>(
        pgx.admin,
        sql`select count(*)::int as n from verification_signatures where org_id = ${b.org}::uuid`,
      );
      expect(rows[0]?.n).toBe(0);
      expect(sigOf((await get(kb, mine.id)).text)).toBe("pending");
      expect(sigOf((await get(ka, d.id)).text)).toMatchObject({ kid: KID });
    });

    it("a conflicting replay shows no signature of the first", async () => {
      const [a] = await w.pair();
      const ka = await keyOf(a);
      const body = (title: string) => ({
        type: "notion.create_page",
        account: a.notion,
        expected: { parent: { page_id: PAGE }, title },
        object: { id: OBJ },
        since: new Date(Date.now() - 5 * 60_000).toISOString(),
      });
      const first = await call(
        app,
        "POST",
        "/v1/verifications",
        ka,
        body("Launch notes"),
        "sw-conflict",
      );
      const id = VerificationV1.parse(await first.json()).verification_id;
      const job = (await w.claim()).find((r) => r.verification_id === id);
      await queryRows(
        pgx.worker,
        sql`select * from record_verification_read(${job?.job_id}::uuid, ${job?.claim_token}::uuid,
            ${JSON.stringify(reads())}::jsonb, 'VERIFIED', null, null, 'reported', 'obj-1')`,
      );
      const clash = await call(
        app,
        "POST",
        "/v1/verifications",
        ka,
        body("Another title"),
        "sw-conflict",
      );
      expect(clash.status).toBe(409);
      const text = await clash.text();
      expect(text).not.toContain(id);
      expect(text).not.toContain(KID);
      expect(text).not.toMatch(/[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}/);
    });

    it("forty reads while the signer commits are each 'pending' or the whole receipt, and none after it goes back", async () => {
      const [a] = await w.pair();
      const ka = await keyOf(a);
      const d = await decided(a);
      const seen: Array<string | { kid: string; jws: string } | null> = [];
      let signed = false;
      const reader = async () => {
        for (let i = 0; i < 10; i += 1) {
          const afterSign = signed; // the signer had already returned when this read began
          const r = await get(ka, d.id);
          expect(r.status).toBe(200);
          const sig = sigOf(r.text);
          if (afterSign) expect(sig).not.toBe("pending");
          seen.push(sig);
        }
      };
      await Promise.all([
        ...Array.from({ length: 4 }, reader),
        (async () => {
          await new Promise((r) => setTimeout(r, 15));
          await d.finish();
          signed = true;
        })(),
      ]);
      expect(seen).toHaveLength(40);
      let jws: string | null = null;
      for (const s of seen) {
        expect(s === "pending" || (typeof s === "object" && s !== null && s.kid === KID)).toBe(
          true,
        );
        if (typeof s === "object" && s !== null) {
          jws ??= s.jws;
          expect(s.jws).toBe(jws); // the same bytes every time
          expect((await verify(s.jws, d.id)).result).toBe("valid");
        }
      }
      expect(sigOf((await get(ka, d.id)).text)).toMatchObject({ jws: jws ?? "" });
    });

    it("a signing key revoked afterwards changes no byte the API serves; the offline verifier does the refusing", async () => {
      const [a] = await w.pair();
      const ka = await keyOf(a);
      const d = await decided(a);
      await d.finish();
      const before = (sigOf((await get(ka, d.id)).text) as { jws: string }).jws;
      expect((await verify(before, d.id)).result).toBe("valid");
      // the saved key list, as the key's revocation would publish it
      const revoked = jwks({
        status: "revoked",
        revoked_at: "2026-12-24T18:00:00.000Z",
        untrusted_from: "2026-12-24T17:00:00.000Z",
      });
      const v = await verify(before, d.id, revoked);
      expect(v.result).toBe("key_revoked");
      expect(v.payload).toBeUndefined();
      expect(v.untrusted_payload?.verification_id).toBe(d.id);
      expect((sigOf((await get(ka, d.id)).text) as { jws: string }).jws).toBe(before);
    });
  },
);
