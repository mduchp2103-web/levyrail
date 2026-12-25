// REAL POSTGRES: verification_publications (migration 0185; ADR-032 §3.6a, test item 17's database
// parts, issue #2348) under role levyrail_app. Every case makes its own two tenants (A, B), each
// with its own site, agent, user, keys and connector accounts. Verifications are decided by the
// worker's own function and signed through the writer of 0163 with real Ed25519 keys, so the JWS
// the public read serves verifies offline.
import { createHash, generateKeyPairSync, randomBytes, sign, verify } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  VerificationPublicationError,
  publicVerification,
  setVerificationPublication,
  verificationPublications,
  verificationSignature,
  withOrg,
} from "../src/index.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";
import { type Org, verificationWorld } from "./verification-fixtures.js";

interface State {
  is_public: boolean;
  public_id: string | null;
  /** As text, to the microsecond. */
  occurred_at: string;
}
interface Read {
  check: string;
  result: "pass" | "fail" | "unknown";
  code: string | null;
  evidence: Record<string, unknown>;
  checked_at: string;
}
interface Key {
  kid: string;
  iss: string;
  priv: KeyObject;
  pub: KeyObject;
}
const mint = () => randomBytes(16).toString("base64url");
const b64u = (b: Uint8Array | string) => Buffer.from(b).toString("base64url");
const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const pass = (check = "title"): Read => ({
  check,
  result: "pass",
  code: null,
  evidence: { title_sha256: "x" },
  checked_at: "2026-12-24T12:00:03.120Z",
});
const ALLOWLIST = [
  "checks",
  "jws",
  "kid",
  "object_sha256",
  "provider",
  "published_at",
  "since",
  "tier",
  "type",
  "verdict",
  "verification_id",
];
const PUBLICATION_TYPES = sql`('verify_only.published', 'verify_only.unpublished')`;

describePg("verification_publications (0185, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  let w: ReturnType<typeof verificationWorld>;
  let live: Key;
  let doomed: Key;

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
    app = pgx.app;
    w = verificationWorld(pgx, "Vp");
    live = await addKey("https://levyrail.test");
    doomed = await addKey("https://doomed.test");
  });
  afterAll(async () => {
    await pgx.close();
  });

  /** The worker's claim of the read job of a new verification of `t`. */
  const claimed = async (t: Org, over: Parameters<typeof w.create>[1] = {}) => {
    const { id } = await w.create(t, over);
    const job = (await w.claim()).find((r) => r.verification_id === id);
    return { id, job: job?.job_id ?? "", token: job?.claim_token ?? "" };
  };
  const record = (
    v: { job: string; token: string },
    reads: Read[],
    verdict: string,
    code: string | null,
    failed: string | null = null,
  ) =>
    queryRows(
      pgx.worker,
      sql`select * from record_verification_read(${v.job}::uuid, ${v.token}::uuid, ${JSON.stringify(reads)}::jsonb,
            ${verdict}, ${code}, ${failed}, ${verdict === "VERIFIED" ? "reported" : null}, 'page-1')`,
    );
  /** Signs a decided verification through 0163's writer, as the worker does: header.payload. */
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
  /** A decided verification of `t`; signed with `key` unless it is null. */
  const decided = async (
    t: Org,
    verdict = "VERIFIED",
    o: { key?: Key | null; tier?: string } = {},
  ) => {
    const v = await claimed(t, o.tier === undefined ? {} : { tier: o.tier });
    if (verdict === "VERIFIED") await record(v, [pass(), pass("page_found")], verdict, null);
    else if (verdict === "MISMATCH")
      await record(v, [{ ...pass(), result: "fail", code: "title" }], verdict, "title", "title");
    else if (verdict === "NOT_FOUND") await record(v, [], verdict, "page_not_found");
    else if (verdict === "PENDING") await record(v, [pass()], verdict, "pending");
    else await record(v, [], verdict, "no_credential");
    const key = o.key === undefined ? live : o.key;
    if (key !== null) await signWith(v.id, key);
    return v.id;
  };
  /** A VERIFIED, signed verification: eligible. */
  const eligible = (t: Org, key: Key = live) => decided(t, "VERIFIED", { key });
  /** A re-check of a full VERIFIED verification (the scheduler's row, as the owner), VERIFIED and signed. */
  const recheck = async (t: Org) => {
    const orig = await decided(t, "VERIFIED", { tier: "full" });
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
          values (gen_random_uuid(), ${t.org}::uuid, ${id}::uuid, now(), now())`,
    );
    const job = (await w.claim()).find((r) => r.verification_id === id);
    await record({ job: job?.job_id ?? "", token: job?.claim_token ?? "" }, [pass()], "VERIFIED", null); // prettier-ignore
    await signWith(id, live);
    return id;
  };
  /** The publication, in the session of `t`'s org, as `user` (default: `t`'s own user). */
  const set = async (
    t: Org,
    id: string,
    isPublic: boolean,
    publicId: string | null = mint(),
    user = t.user,
  ): Promise<State> => {
    const [r] = await withOrg(app, t.org, (tx) =>
      queryRows<State>(
        tx,
        sql`select is_public, public_id, occurred_at::text as occurred_at
              from set_verification_publication(${id}::uuid, ${user}::uuid, ${isPublic}, ${publicId})`,
      ),
    );
    if (r === undefined) throw new Error("no row");
    return r;
  };
  /** The public read: no org in the session, as the public route calls it. */
  const read = (publicId: string) =>
    queryRows<Record<string, unknown>>(app, sql`select * from public_verification(${publicId})`);
  const rowsOf = (id: string) =>
    queryRows<{ public: boolean; public_id: string | null }>(
      pgx.admin,
      sql`select public, public_id from verification_publications where verification_id = ${id}::uuid order by seq`,
    );
  const eventsOf = (id: string) =>
    queryRows<{ type: string; data: unknown }>(
      pgx.admin,
      sql`select type, data from verification_events where verification_id = ${id}::uuid
            and type in `
        .append(PUBLICATION_TYPES)
        .append(sql` order by occurred_at, id`),
    );
  const erase = (org: string) =>
    pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(
        sql`insert into org_content_erasures (org_id, erased_at, erasure_request_id)
            values (${org}::uuid, now(), gen_random_uuid())`,
      );
    });
  /** A public row put there with the triggers off: the read's own gate must still hide it. */
  const force = async (t: Org, id: string) => {
    const pid = mint();
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(
        sql`insert into verification_publications (id, org_id, verification_id, public, public_id, actor_user_id)
            values (gen_random_uuid(), ${t.org}::uuid, ${id}::uuid, true, ${pid}, ${t.user}::uuid)`,
      );
    });
    return pid;
  };

  it("publish, read, publish again, withdraw, withdraw again, publish anew: the latest row stands, each with its event", async () => {
    const [a, b] = await w.pair();
    const id = await eligible(a);
    const other = await eligible(b);
    const [id1, id2, id3] = [mint(), mint(), mint()];
    // Never published: a withdrawal writes nothing and answers with the clock of the call.
    const before = Date.now();
    const none = await set(a, id, false);
    expect(none).toMatchObject({ is_public: false, public_id: null });
    expect(Date.parse(none.occurred_at)).toBeGreaterThanOrEqual(before - 60_000);
    expect(await rowsOf(id)).toEqual([]);
    expect(await eventsOf(id)).toEqual([]);

    const first = await set(a, id, true, id1);
    expect(first).toMatchObject({ is_public: true, public_id: id1 });
    expect(await eventsOf(id)).toEqual([
      { type: "verify_only.published", data: { public: true, public_id: id1 } },
    ]);
    // The public read: exactly the allowlist, its values, and a JWS that verifies offline.
    const [page] = await read(id1);
    expect(Object.keys(page ?? {}).sort()).toEqual(ALLOWLIST);
    const signed = await withOrg(app, a.org, (tx) => verificationSignature(tx, id));
    const jws = String(page?.["jws"]);
    const [h, p, s] = jws.split(".");
    const payload = JSON.parse(Buffer.from(p ?? "", "base64url").toString("utf8")) as Record<
      string,
      unknown
    >;
    expect(page).toEqual({
      verification_id: id,
      type: "notion.create_page",
      provider: "notion",
      verdict: "VERIFIED",
      since: payload["since"],
      checks: [
        { check: "page_found", result: "pass", checked_at: "2026-12-24T12:00:03.120Z" },
        { check: "title", result: "pass", checked_at: "2026-12-24T12:00:03.120Z" },
      ],
      tier: "lite",
      object_sha256: sha("notion:page-1"),
      kid: live.kid,
      jws: signed?.jws,
      published_at: page?.["published_at"],
    });
    expect(payload["checks"]).toEqual(page?.["checks"]);
    expect(payload["object_sha256"]).toBe(page?.["object_sha256"]);
    expect(
      verify(
        null,
        Buffer.from(`${h ?? ""}.${p ?? ""}`),
        live.pub,
        Buffer.from(s ?? "", "base64url"),
      ),
    ).toBe(true);
    const [at] = await queryRows<{ ok: boolean }>(
      pgx.admin,
      sql`select (select published_at from public_verification(${id1})) = ${first.occurred_at}::timestamptz as ok`,
    );
    expect(at?.ok).toBe(true);

    // A second click does not rotate the link: the standing row comes back, nothing is written.
    expect(await set(a, id, true, id2)).toEqual(first);
    expect(await read(id2)).toEqual([]);
    expect(await rowsOf(id)).toEqual([{ public: true, public_id: id1 }]);
    expect(await eventsOf(id)).toHaveLength(1);

    const gone = await set(a, id, false);
    expect(gone).toMatchObject({ is_public: false, public_id: null });
    expect(await read(id1)).toEqual([]);
    // Withdrawn twice: nothing more is written, and the time is the withdrawal's.
    expect(await set(a, id, false)).toEqual(gone);
    expect(await rowsOf(id)).toHaveLength(2);
    expect((await eventsOf(id)).map((e) => e.data)).toEqual([
      { public: true, public_id: id1 },
      { public: false, public_id: null },
    ]);

    // Published again: a new id; the old one never comes back, for this verification or another.
    expect(await set(a, id, true, id3)).toMatchObject({ is_public: true, public_id: id3 });
    expect((await read(id3))[0]?.["verification_id"]).toBe(id);
    expect(await read(id1)).toEqual([]);
    expect((await eventsOf(id)).map((e) => e.type)).toEqual([
      "verify_only.published",
      "verify_only.unpublished",
      "verify_only.published",
    ]);
    await expectDbError(set(b, other, true, id1), /verification_publications_public_id_unique/);
    await expectDbError(
      set(a, id, false).then(() => set(a, id, true, id1)),
      /public_id_unique/,
    );
    // B's verification is untouched by all of it, and has its own link.
    expect(await rowsOf(other)).toEqual([]);
    expect(await eventsOf(other)).toEqual([]);
    const bId = mint();
    await set(b, other, true, bId);
    expect((await read(bId))[0]?.["verification_id"]).toBe(other);
  });

  it("only an eligible verification is published: each other verdict, a re-check and an unsigned one are not_publishable and write nothing", async () => {
    const [a, b] = await w.pair();
    for (const t of [a, b]) {
      const cases: Record<string, string> = {
        MISMATCH: await decided(t, "MISMATCH"),
        NOT_FOUND: await decided(t, "NOT_FOUND"),
        PENDING: await decided(t, "PENDING"),
        UNVERIFIABLE: await decided(t, "UNVERIFIABLE"),
        "a re-check": await recheck(t),
        "unsigned (signature pending)": await decided(t, "VERIFIED", { key: null }),
        "still reading": (await claimed(t)).id,
      };
      for (const [name, id] of Object.entries(cases)) {
        await expectDbError(set(t, id, true), /^not_publishable: /).catch((e: unknown) => {
          throw new Error(`${name}: ${String(e)}`);
        });
        expect(await rowsOf(id)).toEqual([]);
        expect(await eventsOf(id)).toEqual([]);
        // A withdrawal of one never published is a plain answer and writes nothing.
        expect(await set(t, id, false)).toMatchObject({ is_public: false, public_id: null });
        // A public row forced in past the triggers shows nothing: the read has the gate.
        expect(await read(await force(t, id))).toEqual([]);
      }
      // The verification a re-check repeats is itself publishable.
      const [orig] = await queryRows<{ id: string }>(
        pgx.admin,
        sql`select rechecks_of as id from verifications where id = ${cases["a re-check"] ?? ""}::uuid`,
      );
      expect(await set(t, orig?.id ?? "", true)).toMatchObject({ is_public: true });
    }
  });

  it("a revoked kid: the page becomes a miss, and nothing signed only by it is published", async () => {
    const [a, b] = await w.pair();
    const shown = await eligible(a, doomed);
    const later = await eligible(a, doomed);
    const kept = await eligible(b);
    const [pa, pb] = [mint(), mint()];
    await set(a, shown, true, pa);
    await set(b, kept, true, pb);
    expect(await read(pa)).toHaveLength(1);
    await queryRows(
      pgx.admin,
      sql`select revoke_receipt_signing_key(${doomed.kid}, 'compromised')`,
    );
    expect(await read(pa)).toEqual([]);
    await expectDbError(set(a, later, true), /^not_publishable: /);
    // true on a published one that became ineligible is not_publishable too; false still ends it.
    await expectDbError(set(a, shown, true), /^not_publishable: /);
    expect(await rowsOf(later)).toEqual([]);
    expect(await set(a, shown, false)).toMatchObject({ is_public: false });
    expect((await read(pb))[0]?.["kid"]).toBe(live.kid);
  });

  it("a revoked and an active kid on one verification: the page serves the newest signature under a key that is not revoked, under the same id", async () => {
    const [a] = await w.pair();
    const old = await addKey("https://old.test");
    const id = await eligible(a, old);
    const pid = mint();
    await set(a, id, true, pid);
    expect((await read(pid))[0]?.["kid"]).toBe(old.kid);
    // a later signature under another key, as a re-sign after a revocation stores it (ADR-018a
    // §2.5, §2.7); today's queue signs a verification once, so the row is put in as the owner
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(
        sql`insert into verification_signatures (id, org_id, verification_id, kid, payload, payload_sha256, signature, signed_at)
            select gen_random_uuid(), org_id, verification_id, ${live.kid}, payload, payload_sha256, signature,
                   signed_at + interval '1 second'
              from verification_signatures where verification_id = ${id}::uuid and kid = ${old.kid}`,
      );
    });
    expect((await read(pid))[0]?.["kid"]).toBe(live.kid);
    await queryRows(pgx.admin, sql`select revoke_receipt_signing_key(${old.kid}, 'compromised')`);
    // still eligible through the active key: the same public id, the active signature
    const after = await read(pid);
    expect(after).toHaveLength(1);
    expect(after[0]?.["kid"]).toBe(live.kid);
    expect(await rowsOf(id)).toEqual([{ public: true, public_id: pid }]);
  });

  it("an erased org has no public verification: the link dies and no new one is made", async () => {
    const [a, b] = await w.pair();
    const id = await eligible(a);
    const fresh = await eligible(a);
    const other = await eligible(b);
    const [pa, pb] = [mint(), mint()];
    await set(a, id, true, pa);
    await set(b, other, true, pb);
    await erase(a.org);
    expect(await read(pa)).toEqual([]);
    await expectDbError(set(a, id, true), /^not_publishable: /);
    await expectDbError(set(a, fresh, true), /^not_publishable: /);
    expect(await rowsOf(fresh)).toEqual([]);
    expect((await read(pb))[0]?.["verification_id"]).toBe(other);
  });

  it("concurrent publications of one verification write one row and one event: every caller gets the same id", async () => {
    const [a, b] = await w.pair();
    for (const t of [a, b]) {
      const id = await eligible(t);
      const ids = Array.from({ length: 8 }, mint);
      const got = await Promise.all(ids.map((pid) => set(t, id, true, pid)));
      const rows = await rowsOf(id);
      expect(rows).toHaveLength(1);
      expect(new Set(got.map((g) => g.public_id))).toEqual(new Set([rows[0]?.public_id]));
      expect(await eventsOf(id)).toHaveLength(1);
      const off = await Promise.all(ids.map(() => set(t, id, false)));
      expect(await rowsOf(id)).toHaveLength(2);
      expect(await eventsOf(id)).toHaveLength(2);
      expect(new Set(off.map((g) => g.occurred_at)).size).toBe(1);
    }
  });

  it("the row and its event commit together: a failed event leaves no row", async () => {
    const [a, b] = await w.pair();
    const id = await eligible(a);
    const other = await eligible(b);
    await pgx.admin
      .execute(sql`create function test_refuse_event() returns trigger language plpgsql as $$
      begin raise exception 'test: the event is refused'; end $$`);
    await pgx.admin
      .execute(sql`create trigger test_refuse_event before insert on verification_events
      for each row when (new.type in ('verify_only.published', 'verify_only.unpublished'))
      execute function test_refuse_event()`);
    try {
      await expectDbError(set(a, id, true), /the event is refused/);
      await expectDbError(set(b, other, true), /the event is refused/);
    } finally {
      await pgx.admin.execute(sql`drop trigger test_refuse_event on verification_events`);
      await pgx.admin.execute(sql`drop function test_refuse_event()`);
    }
    expect(await rowsOf(id)).toEqual([]);
    expect(await rowsOf(other)).toEqual([]);
    // And a caller's transaction that rolls back takes both with it.
    await expectDbError(
      withOrg(app, a.org, async (tx) => {
        await tx.execute(
          sql`select * from set_verification_publication(${id}::uuid, ${a.user}::uuid, true, ${mint()})`,
        );
        throw new Error("rolled back");
      }),
      /rolled back/,
    );
    expect(await rowsOf(id)).toEqual([]);
    expect(await eventsOf(id)).toEqual([]);
    await set(a, id, true);
    expect(await rowsOf(id)).toHaveLength(1);
    expect(await eventsOf(id)).toHaveLength(1);
  });

  it("two tenants: another org's verification is verification_not_found, its rows are unseen, and the id format is checked", async () => {
    const [a, b] = await w.pair();
    const id = await eligible(a);
    const other = await eligible(b);
    const pa = mint();
    await set(a, id, true, pa);
    // B's session, B's user, A's verification: the same answer as an unknown one, for both verbs.
    for (const isPublic of [true, false]) {
      await expectDbError(set(b, id, isPublic), /^verification_not_found: no such verification$/);
      await expectDbError(
        set(b, crypto.randomUUID(), isPublic),
        /^verification_not_found: no such verification$/,
      );
    }
    // A's session with B's user (an id from a request body would do this), or no user.
    await expectDbError(set(a, id, false, null, b.user), /not a user of the organization/);
    await expectDbError(
      withOrg(app, a.org, (tx) =>
        tx.execute(sql`select * from set_verification_publication(${id}::uuid, null, false, null)`),
      ),
      /not a user of the organization/,
    );
    // No org in the session at all.
    await expectDbError(
      app.execute(
        sql`select * from set_verification_publication(${id}::uuid, ${a.user}::uuid, false, null)`,
      ),
      /not a user of the organization/,
    );
    expect(await rowsOf(id)).toEqual([{ public: true, public_id: pa }]);
    expect(await eventsOf(id)).toHaveLength(1);
    // Each org reads its own rows only.
    const seen = (t: Org) =>
      withOrg(app, t.org, (tx) =>
        tx
          .select({ verification: verificationPublications.verificationId })
          .from(verificationPublications),
      );
    expect(await seen(a)).toEqual([{ verification: id }]);
    expect(await seen(b)).toEqual([]);
    // B's own link shows B's verification, never A's.
    const pb = mint();
    await set(b, other, true, pb);
    expect((await read(pb)).map((r) => r["verification_id"])).toEqual([other]);
    expect(await seen(b)).toEqual([{ verification: other }]);
    // The id: 22 base64url characters whose last one is A, Q, g or w.
    const fresh = await eligible(b);
    for (const bad of [
      null,
      "",
      "short",
      `${mint()}A`,
      `${mint().slice(0, 21)}B`,
      `${"!".repeat(21)}A`,
    ])
      await expectDbError(set(b, fresh, true, bad), /^public_id_invalid: /);
    expect(await rowsOf(fresh)).toEqual([]);
    for (const bad of [
      "",
      "x",
      `${pa}x`,
      pa.toLowerCase() === pa ? pa.toUpperCase() : pa.toLowerCase(),
    ])
      expect(await read(bad)).toEqual([]);
  });

  it("an agency does not publish for its client: the verification is of exactly the session's org", async () => {
    const [client, agency] = await w.pair();
    await pgx.admin.execute(
      sql`update organizations set parent_org_id = ${agency.org}::uuid where id = ${client.org}::uuid`,
    );
    const id = await eligible(client);
    await expectDbError(set(agency, id, true), /^verification_not_found: /);
    const pid = mint();
    await set(client, id, true, pid);
    await expectDbError(set(agency, id, false), /^verification_not_found: /);
    expect((await read(pid))[0]?.["verification_id"]).toBe(id);
  });

  it("the table is written by the function only: no direct write for the app, append-only for the owner, and the gates hold for the owner too", async () => {
    const [a, b] = await w.pair();
    const id = await eligible(a);
    const plain = await decided(b, "MISMATCH");
    const pa = mint();
    await set(a, id, true, pa);
    const insert = (db: Db, t: Org, verificationId: string, user: string, pid: string | null) =>
      db.insert(verificationPublications).values({
        orgId: t.org,
        verificationId,
        public: pid !== null,
        publicId: pid,
        actorUserId: user,
      });
    await expectDbError(
      withOrg(app, a.org, (tx) => insert(tx, a, id, a.user, mint())),
      /permission denied for table verification_publications/,
    );
    await expectDbError(
      withOrg(app, a.org, (tx) => tx.update(verificationPublications).set({ public: false })),
      /permission denied for table verification_publications/,
    );
    await expectDbError(
      withOrg(app, a.org, (tx) => tx.delete(verificationPublications)),
      /permission denied for table verification_publications/,
    );
    await expectDbError(
      withOrg(app, a.org, (tx) => tx.execute(sql`select verification_publishable(${id}::uuid)`)),
      /permission denied for function verification_publishable/,
    );
    // The owner: no update, no delete, no truncate; an ineligible verification, another org's
    // verification or user refuse.
    await expectDbError(
      pgx.admin.update(verificationPublications).set({ publicId: mint() }),
      /append-only/,
    );
    await expectDbError(pgx.admin.delete(verificationPublications), /append-only/);
    await expectDbError(pgx.admin.execute(sql`truncate verification_publications`), /append-only/);
    await expectDbError(insert(pgx.admin, b, plain, b.user, mint()), /^not_publishable: /);
    await expectDbError(
      insert(pgx.admin, b, id, b.user, mint()),
      /cross-tenant reference: verification_id/,
    );
    await expectDbError(
      insert(pgx.admin, a, id, b.user, null),
      /cross-tenant reference: actor_user_id/,
    );
    // A row that is public has an id, and a withdrawal has none.
    await expectDbError(
      insert(pgx.admin, a, id, a.user, "not-an-id"),
      /verification_publications_public_id/,
    );
    await expectDbError(
      pgx.admin.insert(verificationPublications).values({
        orgId: a.org,
        verificationId: id,
        public: false,
        publicId: mint(),
        actorUserId: a.user,
      }),
      /verification_publications_public_id/,
    );
    // The time is the database's, whatever the writer supplies.
    await pgx.admin.insert(verificationPublications).values({
      orgId: a.org,
      verificationId: id,
      public: false,
      publicId: null,
      actorUserId: a.user,
      occurredAt: new Date("2001-01-01T00:00:00Z"),
    });
    const [last] = await queryRows<{ recent: boolean }>(
      pgx.admin,
      sql`select occurred_at > now() - interval '1 minute' as recent
            from verification_publications where verification_id = ${id}::uuid order by seq desc limit 1`,
    );
    expect(last?.recent).toBe(true);
    expect(await read(pa)).toEqual([]);
  });

  it("public_verification and set_verification_publication are granted to levyrail_app only, as public_receipt_action; the helpers to no role", async () => {
    const [a] = await w.pair();
    const id = await eligible(a);
    const pa = mint();
    await set(a, id, true, pa);
    // The grants themselves (levyrail_worker holds levyrail_app's rights by membership, 0107, as
    // it does for public_receipt_action).
    const grantees = await queryRows<{ f: string; who: string }>(
      pgx.admin,
      sql`select p.oid::regprocedure::text as f,
                 coalesce(string_agg(coalesce(r.rolname::text, 'public'), ',' order by 1)
                            filter (where x.grantee is distinct from p.proowner), '') as who
            from pg_proc p
            left join lateral aclexplode(p.proacl) x on true
            left join pg_roles r on r.oid = x.grantee
           where p.proname in ('public_verification', 'set_verification_publication',
                               'verification_publishable', 'stamp_verification_publication',
                               'public_receipt_action')
           group by p.oid order by 1`,
    );
    expect(grantees).toEqual([
      { f: "public_receipt_action(text)", who: "levyrail_app" },
      { f: "public_verification(text)", who: "levyrail_app" },
      { f: "set_verification_publication(uuid,uuid,boolean,text)", who: "levyrail_app" },
      { f: "stamp_verification_publication()", who: "" },
      { f: "verification_publishable(uuid)", who: "" },
    ]);
    const rows = await queryRows<{ f: string; r: string; ok: boolean }>(
      pgx.admin,
      sql`select f, r, has_function_privilege(r, f, 'execute') as ok
            from unnest(array['public_verification(text)', 'set_verification_publication(uuid,uuid,boolean,text)',
                              'verification_publishable(uuid)', 'stamp_verification_publication()']) f,
                 unnest(array['levyrail_auth', 'levyrail_ops', 'public']) r`,
    );
    expect(rows.filter((x) => x.ok)).toEqual([]);
    expect(await read(pa)).toHaveLength(1);
  });

  it("a sandbox key makes no verification, so publishing has no sandbox case (0151's guard, §3.6a)", async () => {
    const [a, b] = await w.pair();
    for (const t of [a, b]) {
      const key = await w.key(t, { agent: t.agent, sandbox: true });
      await expectDbError(w.create(t, { key }), /sandbox_not_verifiable/);
    }
  });

  it("the TypeScript wrappers: setVerificationPublication, publicVerification and the error codes", async () => {
    const [a, b] = await w.pair();
    const id = await eligible(a);
    const bad = await decided(a, "NOT_FOUND");
    const on = await withOrg(app, a.org, (tx) =>
      setVerificationPublication(tx, { verificationId: id, userId: a.user, public: true }),
    );
    expect(on.public).toBe(true);
    expect(on.publicId).toMatch(/^[A-Za-z0-9_-]{21}[AQgw]$/);
    const page = await publicVerification(app, on.publicId ?? "");
    expect(page).toMatchObject({
      verificationId: id,
      type: "notion.create_page",
      provider: "notion",
      verdict: "VERIFIED",
      tier: "lite",
      objectSha256: sha("notion:page-1"),
      signature: { kid: live.kid },
      checks: [
        { check: "page_found", result: "pass", checkedAt: "2026-12-24T12:00:03.120Z" },
        { check: "title", result: "pass", checkedAt: "2026-12-24T12:00:03.120Z" },
      ],
    });
    expect(page?.publishedAt.getTime()).toBe(on.occurredAt.getTime());
    expect(Object.keys(page ?? {}).sort()).toEqual([
      "checks",
      "objectSha256",
      "provider",
      "publishedAt",
      "signature",
      "since",
      "tier",
      "type",
      "verdict",
      "verificationId",
    ]);
    expect(await publicVerification(app, "short")).toBeNull();
    expect(await publicVerification(app, mint())).toBeNull();
    const code = (p: Promise<unknown>) =>
      p.then(
        () => "none",
        (e: unknown) => (e instanceof VerificationPublicationError ? e.code : String(e)),
      );
    expect(
      await code(
        withOrg(app, b.org, (tx) =>
          setVerificationPublication(tx, { verificationId: id, userId: b.user, public: true }),
        ),
      ),
    ).toBe("verification_not_found");
    expect(
      await code(
        withOrg(app, a.org, (tx) =>
          setVerificationPublication(tx, { verificationId: bad, userId: a.user, public: true }),
        ),
      ),
    ).toBe("not_publishable");
    const off = await withOrg(app, a.org, (tx) =>
      setVerificationPublication(tx, { verificationId: id, userId: a.user, public: false }),
    );
    expect(off).toMatchObject({ public: false, publicId: null });
    expect(await publicVerification(app, on.publicId ?? "")).toBeNull();
  });
});
