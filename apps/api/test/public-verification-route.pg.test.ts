// REAL POSTGRES, ADR-032 §3.6a / api-spec §6.6k: `GET /public/verifications/{public_id}` under role
// levyrail_app. No credential: the id alone finds the page (through C1's `public_verification`, run
// with no org in the session). Two tenants (A, B), each with its own site, agent, user, keys and
// connector accounts; verifications are decided by the worker's own function and signed through the
// writer of 0163 with real Ed25519 keys, so the JWS the page serves verifies offline. What may be
// public is decided and tested in the database (packages/db/test/verification-publications.pg.test.ts);
// here: the answer, its allowlist and headers, that every refusal is the unknown id's answer byte for
// byte, that no credential is read, the per-IP limit, and that the id reaches no log line.
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
  verify,
} from "node:crypto";
import type { KeyObject } from "node:crypto";
import { PublicVerificationV1 } from "@levyrail/contracts/api";
import {
  createApiKey,
  publicVerification,
  setVerificationPublication,
  withOrg,
} from "@levyrail/db";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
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
import { awaitSafeWindow } from "./auth/window-guard.js";
import { PEPPER } from "./actions-harness.js";

interface Key {
  kid: string;
  iss: string;
  priv: KeyObject;
  pub: KeyObject;
}
interface Answer {
  status: number;
  text: string;
  headers: [string, string][];
}

const SECRET = "s".repeat(40);
const path = (id: string) => `/public/verifications/${encodeURIComponent(id)}`;
const mint = () => randomBytes(16).toString("base64url");
const b64u = (b: Uint8Array | string) => Buffer.from(b).toString("base64url");
const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const answer = async (r: Response): Promise<Answer> => ({
  status: r.status,
  text: await r.text(),
  headers: [...r.headers.entries()].sort(([a], [b]) => a.localeCompare(b)),
});
const pass = (check: string) => ({
  check,
  result: "pass",
  code: null,
  evidence: { title_sha256: "x" },
  checked_at: "2026-12-24T12:00:03.120Z",
});
const FIELDS = [
  "checks",
  "object_sha256",
  "provider",
  "published_at",
  "schema",
  "signature",
  "since",
  "tier",
  "type",
  "verdict",
  "verification_id",
];

describePg("GET /public/verifications/{public_id} (ADR-032 §3.6a, real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: ReturnType<typeof verificationWorld>;
  let app: ReturnType<typeof createApp>;
  let live: Key;
  let logged: unknown[][] = [];

  /** A real Ed25519 key, active now, of its own issuer (one usable key per issuer, 0114). */
  const addKey = async (iss: string): Promise<Key> => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const raw = Buffer.from(publicKey.export({ format: "jwk" }).x ?? "", "base64url");
    const kid = `lr-202612-${createHash("sha256").update(raw).digest("hex").slice(0, 8)}`;
    await queryRows(pgx.admin, sql`select add_receipt_signing_key(${kid}, ${raw}, ${iss}, null)`);
    return { kid, iss, priv: privateKey, pub: publicKey };
  };

  beforeAll(async () => {
    pgx = await freshPostgres();
    w = verificationWorld(pgx, "Pv");
    live = await addKey("https://levyrail.test");
    app = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: SECRET },
      now: () => new Date(),
      logger: { error: (...a: unknown[]) => void logged.push(a) },
    });
  });
  afterAll(async () => {
    await pgx.close();
  });
  beforeEach(() => {
    logged = [];
  });

  /** Signs a decided verification through 0163's writer, as the worker does. */
  const signWith = async (id: string, key: Key) => {
    const [s] = await queryRows<{ job_id: string; claim_token: string }>(
      pgx.worker,
      sql`select job_id, claim_token from claim_verification_sign_job(100, 60) where verification_id = ${id}::uuid`,
    );
    const [p] = await queryRows<{ t: string }>(
      pgx.worker,
      sql`select verification_sign_input(${s?.job_id}::uuid, ${s?.claim_token}::uuid)::text as t`,
    );
    const [b] = await queryRows<{ t: string }>(
      pgx.admin,
      sql`select receipt_jcs(${p?.t ?? ""}::jsonb || jsonb_build_object('iss', ${key.iss}::text)) as t`,
    );
    const payload = Buffer.from(b?.t ?? "", "utf8");
    const header = `{"alg":"EdDSA","kid":"${key.kid}","typ":"levyrail-verification+jws"}`;
    const signature = sign(null, Buffer.from(`${b64u(header)}.${b64u(payload)}`), key.priv);
    await queryRows(
      pgx.worker,
      sql`select record_verification_signature(${s?.job_id}::uuid, ${s?.claim_token}::uuid, ${payload},
            sha256(${payload}), ${key.kid}, ${signature})`,
    );
  };
  /** A VERIFIED verification of `t`, decided by the worker's function and signed with `key`. */
  const eligible = async (t: Org, key: Key = live) => {
    const { id } = await w.create(t);
    const job = (await w.claim()).find((r) => r.verification_id === id);
    await queryRows(
      pgx.worker,
      sql`select * from record_verification_read(${job?.job_id ?? ""}::uuid, ${job?.claim_token ?? ""}::uuid,
            ${JSON.stringify([pass("title"), pass("page_found")])}::jsonb, 'VERIFIED', null, null,
            'reported', 'page-1')`,
    );
    await signWith(id, key);
    return id;
  };
  /** Publishes (true) or withdraws (false) as a user of `t`; the public id that stands. */
  const publish = async (t: Org, id: string, on: boolean) =>
    (
      await withOrg(pgx.app, t.org, (tx) =>
        setVerificationPublication(tx, { verificationId: id, userId: t.user, public: on }),
      )
    ).publicId;
  const get = (id: string, via = app, headers: Record<string, string> = {}) =>
    via.request(path(id), { headers });

  it("serves the allowlist page of the id, no-store, with a JWS that verifies offline; B's id shows only B's", async () => {
    const [a, b] = await w.pair();
    const va = await eligible(a);
    const vb = await eligible(b);
    const ida = (await publish(a, va, true)) ?? "";
    const idb = (await publish(b, vb, true)) ?? "";

    const r = await get(ida);
    expect(r.status).toBe(200);
    expect(r.headers.get("Cache-Control")).toBe("no-store");
    expect(r.headers.get("Content-Type")).toMatch(/^application\/json/);
    const text = await r.text();
    const page = PublicVerificationV1.parse(JSON.parse(text));
    expect(Object.keys(JSON.parse(text) as object).sort()).toEqual(FIELDS);
    expect(page).toMatchObject({
      schema: "levyrail.public_verification.v1",
      verification_id: va,
      type: "notion.create_page",
      provider: "notion",
      verdict: "VERIFIED",
      tier: "lite",
      object_sha256: sha("notion:page-1"),
    });
    expect(page.signature.kid).toBe(live.kid);

    // The JWS verifies under the live key, and the page's signed fields are those of its payload.
    const [h, p, s] = page.signature.jws.split(".");
    expect(
      verify(null, Buffer.from(`${h}.${p}`), live.pub, Buffer.from(s ?? "", "base64url")),
    ).toBe(true);
    const signed = JSON.parse(Buffer.from(p ?? "", "base64url").toString("utf8")) as Record<
      string,
      unknown
    >;
    expect(signed["since"]).toBe(page.since);
    // The checks as signed, in the signed order, each with only check, result and checked_at.
    const signedChecks = signed["checks"] as Record<string, unknown>[];
    expect(page.checks).toEqual(
      signedChecks.map((c) => ({
        check: c["check"],
        result: c["result"],
        checked_at: c["checked_at"],
      })),
    );
    expect(page.checks.map((c) => c.check).sort()).toEqual(["page_found", "title"]);
    expect(signed["object_sha256"]).toBe(page.object_sha256);

    // published_at is the publication row's time, never `since`.
    const [row] = await queryRows<{ at: string }>(
      pgx.admin,
      sql`select to_char(occurred_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as at
            from verification_publications where public_id = ${ida}`,
    );
    expect(page.published_at).toBe(row?.at);
    expect(page.published_at).not.toBe(page.since);

    // Nothing of the tenant, the account or the object: no id of A's, B's, the read's own id or code.
    for (const secret of [
      a.org,
      a.user,
      a.agent,
      a.site,
      a.notion,
      ...a.keys,
      b.org,
      vb,
      "obj-1",
      "page-1",
    ])
      expect(text).not.toContain(secret);
    for (const word of ['"external"', '"expected', '"evidence"', '"code"', '"n8n"', "Launch notes"])
      expect(text).not.toContain(word);

    // B's id is B's page, and the two pages are each the database's own read of their id.
    const rb = PublicVerificationV1.parse(await (await get(idb)).json());
    expect(rb.verification_id).toBe(vb);
    expect((await publicVerification(pgx.app, ida))?.verificationId).toBe(va);
    expect(logged).toEqual([]);
  });

  it("every refusal is the unknown id's answer, byte for byte, and nothing is logged", async () => {
    const [a, b] = await w.pair();
    const unknown = await answer(await get(mint()));
    expect(unknown.status).toBe(404);
    expect(unknown.headers).toContainEqual(["cache-control", "no-store"]);
    expect(JSON.parse(unknown.text)).not.toHaveProperty("instance");

    // Withdrawn; replaced (a new id after a withdrawal: the old one never answers again).
    const v1 = await eligible(a);
    const withdrawn = (await publish(a, v1, true)) ?? "";
    await publish(a, v1, false);
    const v2 = await eligible(b);
    const replaced = (await publish(b, v2, true)) ?? "";
    await publish(b, v2, false);
    const current = (await publish(b, v2, true)) ?? "";
    expect(current).not.toBe(replaced);
    expect((await get(current)).status).toBe(200);

    const misses = [
      withdrawn,
      replaced,
      v1, // a verification id is not a public id
      withdrawn.slice(0, 21),
      `${withdrawn}A`,
      `${withdrawn.slice(0, 21)}\0`,
      "%".repeat(22),
      "",
    ];
    for (const id of misses) {
      const got = await answer(await get(id));
      // An empty id is not this route (an unrouted path is its own 404); every other id is.
      if (id === "") expect(got.status).toBe(404);
      else expect(got, JSON.stringify(id)).toEqual(unknown);
    }
    expect(logged).toEqual([]);
  });

  /** A signed-in person of `o`: a real session, its cookie and its CSRF token. */
  const signIn = async (o: Org) => {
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
      Cookie: `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}`,
      "X-CSRF-Token": csrfToken(SECRET, id),
    };
  };
  const agentKey = async (o: Org) =>
    (
      await createApiKey(pgx.admin, o.org, ["actions:read", "receipts:read"], {
        pepper: PEPPER,
        agentId: o.agent,
      })
    ).key;

  it("reads no credential: a live key of A or of B, or A's session, changes no answer on A's id or an unknown one", async () => {
    const [a, b] = await w.pair();
    const va = await eligible(a);
    const ida = (await publish(a, va, true)) ?? "";
    const anon = await answer(await get(ida));
    const unknownId = mint();
    const unknown = await answer(await get(unknownId));
    const credentials: [string, Record<string, string>][] = [
      ["A's agent key", { Authorization: `Bearer ${await agentKey(a)}` }],
      ["B's agent key", { Authorization: `Bearer ${await agentKey(b)}` }],
      ["A's session", await signIn(a)],
      // Two at once is 400 on /v1, and a malformed key 401: here neither is read.
      [
        "A's session and A's key",
        { ...(await signIn(a)), Authorization: `Bearer ${await agentKey(a)}` },
      ],
      ["a malformed key", { Authorization: "Bearer not-a-key" }],
    ];
    // Control: each credential is live, so the same credential on an authenticated read is answered.
    for (const [name, headers] of credentials) {
      const own = await app.request(`/v1/verifications/${va}`, { headers });
      const expected = name.startsWith("B") ? 404 : name.startsWith("A's session and") ? 400 : name.startsWith("a malformed") ? 401 : 200; // prettier-ignore
      expect([name, own.status]).toEqual([name, expected]);
    }
    for (const [name, headers] of credentials) {
      expect(await answer(await get(ida, app, headers)), name).toEqual(anon);
      expect(await answer(await get(unknownId, app, headers)), name).toEqual(unknown);
    }
    expect(anon.status).toBe(200);
    expect(logged).toEqual([]);
  });

  it("a revoked kid ends the page, and the same id answers again once the verification is signed under a live key", async () => {
    const [a] = await w.pair();
    const doomed = await addKey(`https://doomed-${randomBytes(3).toString("hex")}.test`);
    const v = await eligible(a, doomed);
    const id = (await publish(a, v, true)) ?? "";
    expect((await get(id)).status).toBe(200);
    const unknown = await answer(await get(mint()));
    await queryRows(
      pgx.admin,
      sql`select revoke_receipt_signing_key(${doomed.kid}, 'compromised')`,
    );
    expect(await answer(await get(id))).toEqual(unknown);
    // Signed again under the live key, as a re-sign after a revocation stores it (ADR-018a §2.5,
    // §2.7): the same payload, a real signature under the live kid. Today's queue signs a
    // verification once, so the row is put in as the owner (as in 0185's own test).
    const [row] = await queryRows<{ payload: Buffer }>(
      pgx.admin,
      sql`select payload from verification_signatures where verification_id = ${v}::uuid`,
    );
    const payload = Buffer.from(row?.payload ?? Buffer.alloc(0));
    const header = `{"alg":"EdDSA","kid":"${live.kid}","typ":"levyrail-verification+jws"}`;
    const resigned = sign(null, Buffer.from(`${b64u(header)}.${b64u(payload)}`), live.priv);
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(
        sql`insert into verification_signatures (id, org_id, verification_id, kid, payload, payload_sha256, signature, signed_at)
            select gen_random_uuid(), org_id, verification_id, ${live.kid}, payload, payload_sha256,
                   ${resigned}, signed_at + interval '1 second'
              from verification_signatures where verification_id = ${v}::uuid and kid = ${doomed.kid}`,
      );
    });
    const back = PublicVerificationV1.parse(await (await get(id)).json());
    expect(back.verification_id).toBe(v);
    expect(back.signature.kid).toBe(live.kid);
    const [h, p, sig] = back.signature.jws.split(".");
    expect(
      verify(null, Buffer.from(`${h}.${p}`), live.pub, Buffer.from(sig ?? "", "base64url")),
    ).toBe(true);
    expect(logged).toEqual([]);
  });

  it("the per-IP limit of /public answers 429, no-store, after the configured number, naming no id", async () => {
    const [a] = await w.pair();
    const id = (await publish(a, await eligible(a), true)) ?? "";
    const limited = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      logger: { error: (...x: unknown[]) => void logged.push(x) },
      rateLimit: {
        ipHashKey: "k".repeat(32),
        socketAddress: () => "198.51.100.24",
        publicIpPerMinute: 3,
        logger: { error: (...x: unknown[]) => void logged.push(x) },
      },
    });
    // The window is a fixed minute: start well inside one, so the four requests share it (C14).
    await awaitSafeWindow();
    expect((await get(id, limited)).status).toBe(200);
    expect((await get(mint(), limited)).status).toBe(404);
    expect((await get(id, limited)).status).toBe(200);
    const over = await get(id, limited);
    expect(over.status).toBe(429);
    expect(over.headers.get("Cache-Control")).toBe("no-store");
    expect(await over.text()).not.toContain(id);
    expect(logged).toEqual([]);
  });

  it("no log line and no answer holds a public id when the read fails unexpectedly", async () => {
    const [a] = await w.pair();
    const id = (await publish(a, await eligible(a), true)) ?? "";
    // A database that is not there: the driver's error names the query and its parameters.
    const url = new URL(process.env.DATABASE_URL ?? "");
    url.pathname = `/levyrail_absent_${randomBytes(6).toString("hex")}`;
    const pool = new pg.Pool({ connectionString: url.toString() });
    pool.on("error", () => undefined);
    const db = drizzle(pool) as unknown as typeof pgx.app;
    try {
      // (the raw error does hold the id: this is what the route must not pass on)
      const raw = await publicVerification(db, id).then(
        () => "",
        (e: unknown) => JSON.stringify(e, Object.getOwnPropertyNames(e)),
      );
      expect(raw).toContain(id);
      const broken = createApp({
        db,
        apiKey: { pepper: PEPPER },
        logger: { error: (...x: unknown[]) => void logged.push(x) },
      });
      const r = await get(id, broken);
      expect(r.status).toBe(500);
      expect(r.headers.get("Cache-Control")).toBe("no-store");
      expect(await r.text()).not.toContain(id);
      expect(logged.length).toBeGreaterThan(0);
      const lines = JSON.stringify(logged, (_k, v: unknown) =>
        v instanceof Error
          ? Object.fromEntries(Object.getOwnPropertyNames(v).map((k) => [k, Reflect.get(v, k)]))
          : v,
      );
      expect(lines).not.toContain(id);
    } finally {
      await pool.end();
    }
  });

  it("a stored page outside the contract is a 500, no-store, with the fixed log line and nothing of the row", async () => {
    const id = mint();
    // A row as public_verification would return it, but with a JWS that is not three base64url parts.
    const row = {
      verification_id: "9c3e1f4a-2b5d-4c6e-8f70-112233445566",
      type: "notion.create_page",
      provider: "notion",
      verdict: "VERIFIED",
      since: "2026-12-24T12:00:00.000Z",
      checks: [
        { check: "row_secret_check", result: "pass", checked_at: "2026-12-24T12:00:03.120Z" },
      ],
      tier: "lite",
      object_sha256: sha("notion:row-secret"),
      kid: "lr-202612-feedbeef",
      jws: "row-secret-jws",
      published_at: "2026-12-25T10:00:00.000Z",
    };
    const db = { execute: () => Promise.resolve({ rows: [row] }) } as unknown as typeof pgx.app;
    const stubbed = createApp({
      db,
      roleGate: () => true,
      logger: { error: (...x: unknown[]) => void logged.push(x) },
    });
    const r = await get(id, stubbed);
    expect(r.status).toBe(500);
    expect(r.headers.get("Cache-Control")).toBe("no-store");
    const text = await r.text();
    expect(JSON.parse(text)).toMatchObject({ code: "internal" });
    expect(logged).toEqual([["public verification: the stored page does not match its contract"]]);
    const seen = text + JSON.stringify(logged);
    for (const value of [
      id,
      row.verification_id,
      row.object_sha256,
      row.kid,
      row.jws,
      "row_secret_check",
    ])
      expect(seen).not.toContain(value);
  });

  it("a stored time that is not a time takes the same fixed path, not the app's unhandled one", async () => {
    // Review nit at 962838f3: the page is built inside the route's own guard, so an invalid
    // published_at is the contract's 500 with its fixed line, never a thrown RangeError.
    const row = {
      verification_id: "9c3e1f4a-2b5d-4c6e-8f70-112233445566",
      type: "notion.create_page",
      provider: "notion",
      verdict: "VERIFIED",
      since: "2026-12-24T12:00:00.000Z",
      checks: [{ check: "title", result: "pass", checked_at: "2026-12-24T12:00:03.120Z" }],
      tier: "lite",
      object_sha256: sha("notion:row-secret"),
      kid: "lr-202612-feedbeef",
      jws: "aaaa.bbbb.cccc",
      published_at: "not a time",
    };
    const db = { execute: () => Promise.resolve({ rows: [row] }) } as unknown as typeof pgx.app;
    const stubbed = createApp({
      db,
      roleGate: () => true,
      logger: { error: (...x: unknown[]) => void logged.push(x) },
    });
    const r = await get(mint(), stubbed);
    expect(r.status).toBe(500);
    expect(r.headers.get("Cache-Control")).toBe("no-store");
    expect(logged).toEqual([["public verification: the stored page does not match its contract"]]);
  });
});
