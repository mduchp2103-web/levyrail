// The schema of a check of a public page without an account (ADR-038), beside two customer orgs:
// whose rows may be of its type, what of a row may change, and what the replaced functions do
// for it. Rows are written here by the owner; its own functions are in public-check.pg.test.ts.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  createPublicCheck,
  newPublicVerificationId,
  PUBLIC_CHECK_ACTOR,
  PUBLIC_CHECK_ORG,
  withOrg,
} from "../src/index.js";
import { describePg, type FreshPostgres, freshPostgres, queryRows } from "./pg.js";
import { H, H2, type Org, verificationWorld } from "./verification-fixtures.js";

const URL_ = "https://www.example.com/news/launch";

describePg("a check of a public page, the schema (ADR-038, real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: ReturnType<typeof verificationWorld>;
  let a: Org;
  let b: Org;
  beforeAll(async () => {
    pgx = await freshPostgres();
    w = verificationWorld(pgx, "public-check");
    [a, b] = await w.pair();
    // The first check makes what is missing: another first check, or a restore, may have made the rest.
    await pgx.admin.execute(sql`insert into organizations (id, kind, name, internal) values (${PUBLIC_CHECK_ORG}::uuid, 'platform', 'Levyrail public checks', true)`); // prettier-ignore
    await createPublicCheck(pgx.app, { verificationId: randomUUID(), publicId: newPublicVerificationId(), url: URL_, site: new URL(URL_).hostname, contains: "The library is open today", expectedSha256: H, secretSha256: H2 }); // prettier-ignore
  }, 60_000);
  afterAll(async () => {
    await pgx.close();
  });

  const publicId = () => randomBytes(16).toString("base64url");
  interface Row {
    org: string;
    user: string;
    type: string;
    url: string | null;
    publicId: string | null;
    secret: string | null;
    object: string | null;
    tier: string;
    provider: string;
    rechecks: string | null;
    external: string | null;
  }
  const insert = async (over: Partial<Row> = {}) => {
    const r: Row = { org: PUBLIC_CHECK_ORG, user: PUBLIC_CHECK_ACTOR, type: "web.page_contains", url: URL_, publicId: publicId(), secret: H2, object: null, tier: "lite", provider: "web", rechecks: null, external: null, ...over }; // prettier-ignore
    const id = randomUUID();
    await pgx.admin
      .execute(sql`insert into verifications (id, org_id, created_by_user_id, type, provider,
        object_id, since, tier, wait, idempotency_key, request_sha256, expected_sha256, payload, state, created_at,
        public_check_id, public_check_url, check_secret_sha256, rechecks_of, external)
      values (${id}::uuid, ${r.org}::uuid, ${r.user}::uuid, ${r.type}, ${r.provider}, ${r.object}, now(), ${r.tier}, 'sync',
        ${`user:${r.user}:${id}`}, ${H}, ${H}, '{"contains":"The library is open today"}'::jsonb, 'reading', now(),
        ${r.publicId}, ${r.url}, ${r.secret}, ${r.rechecks}::uuid, ${r.external}::jsonb)`);
    return { id, publicId: r.publicId ?? "" };
  };
  const refusal = async (p: Promise<unknown>): Promise<string> => {
    try {
      await p;
    } catch (e) {
      const c = ((e as { cause?: unknown }).cause ?? e) as { constraint?: string; message: string };
      return c.constraint ?? c.message;
    }
    return "accepted";
  };
  const decide = (id: string, verdict: string, code: string | null) =>
    pgx.admin
      .execute(sql`update verifications set state = 'done', verdict = ${verdict}, code = ${code},
      failed = ${verdict === "MISMATCH" ? code : null}, matched_by = 'reported', payload = null where id = ${id}::uuid`);
  /** Moves the row's birth; only the clock would do it. */
  const age = (id: string, days: number) =>
    pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(sql`update verifications set created_at = now() - make_interval(days => ${days}) where id = ${id}::uuid`); // prettier-ignore
    });
  const publishable = async (id: string) =>
    (await queryRows<{ ok: boolean }>(pgx.admin, sql`select verification_publishable(${id}::uuid) as ok`))[0]?.ok; // prettier-ignore
  const publish = (id: string, pid: string, org = PUBLIC_CHECK_ORG, user = PUBLIC_CHECK_ACTOR) =>
    pgx.admin
      .execute(sql`insert into verification_publications (id, org_id, verification_id, public, public_id, actor_user_id)
      values (gen_random_uuid(), ${org}::uuid, ${id}::uuid, true, ${pid}, ${user}::uuid)`);
  const core = (id: string) =>
    queryRows<{ doc: Record<string, unknown> }>(pgx.admin, sql`select verification_payload_core(${id}::uuid) as doc`); // prettier-ignore
  /** A key and a signature of the row (triggers off: what a signature needs is tested elsewhere). */
  const KEY = Buffer.alloc(32, 1);
  const KID = `lr-202612-${createHash("sha256").update(KEY).digest("hex").slice(0, 8)}`;
  const sign = (id: string) =>
    pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(sql`insert into receipt_signing_keys (kid, alg, crv, public_key, issuer, activated_at)
        values (${KID}, 'EdDSA', 'Ed25519', ${KEY}, 'https://levyrail.test', now()) on conflict do nothing`);
      await tx.execute(sql`insert into verification_signatures (id, org_id, verification_id, kid, payload, payload_sha256, signature, signed_at)
        values (gen_random_uuid(), ${PUBLIC_CHECK_ORG}::uuid, ${id}::uuid, ${KID}, '{}'::bytea, sha256('{}'::bytea), ${Buffer.alloc(64, 2)}, now())`);
    });

  it("has one organization with one user nobody can sign in as, out of the public numbers", async () => {
    const [org] = await queryRows(pgx.admin, sql`select kind::text, parent_org_id, holder_person_id, internal from organizations where id = ${PUBLIC_CHECK_ORG}::uuid`); // prettier-ignore
    expect(org).toEqual({ kind: "platform", parent_org_id: null, holder_person_id: null, internal: true }); // prettier-ignore
    const users = await queryRows(pgx.admin, sql`select id, person_id, role from users where org_id = ${PUBLIC_CHECK_ORG}::uuid`); // prettier-ignore
    expect(users).toEqual([{ id: PUBLIC_CHECK_ACTOR, person_id: null, role: "viewer" }]);
  });

  it("no other organization has a row of this type, and this one has no other", async () => {
    expect(await refusal(insert())).toBe("accepted");
    for (const t of [a, b])
      expect(await refusal(insert({ org: t.org, user: t.user }))).toBe("verifications_public_check"); // prettier-ignore
    expect(await refusal(insert({ org: a.org, user: a.user, type: "notion.create_page" }))).toBe("verifications_public_check"); // prettier-ignore
    expect(await refusal(insert({ type: "notion.create_page" }))).toBe("verifications_public_check"); // prettier-ignore
    // a customer's own create cannot name it
    await expect(w.create(a, { org: PUBLIC_CHECK_ORG })).rejects.toThrow();
  });

  it("has an address, an id and a secret of the right form, and no object", async () => {
    for (const over of [{ publicId: null }, { secret: null }, { publicId: "short" }, { secret: "x" }, { url: "http://www.example.com/" }, { url: "https://www.example.com:8443/" }, { url: `https://a.com/${"x".repeat(2048)}` }] as const) // prettier-ignore
      expect(await refusal(insert(over)), JSON.stringify(over).slice(0, 60)).toBe("verifications_public_check"); // prettier-ignore
    for (const over of [{ url: null }, { object: "x" }])
      expect(await refusal(insert(over))).toContain("has an address, and no object");
    // nor may it be a deeper check, a re-check, or carry a caller's id
    for (const [column, value] of [["tier", "full"], ["provider", "notion"], ["external", '{"source":"n8n"}']] as const) // prettier-ignore
      expect(await refusal(insert({ [column]: value })), column).toContain("has an address, and no object"); // prettier-ignore
    const one = await insert();
    expect(await refusal(insert({ publicId: one.publicId }))).toBe("verifications_public_check_id_unique"); // prettier-ignore
  });

  it("keeps its id and secret for good, and its address for 90 days", async () => {
    const { id } = await insert();
    const set = (column: string, value: string | null) =>
      refusal(pgx.admin.execute(sql`update verifications set `.append(sql.raw(column)).append(sql` = ${value} where id = ${id}::uuid`))); // prettier-ignore
    for (const [column, value] of [
      ["public_check_id", publicId()],
      ["check_secret_sha256", H],
      ["public_check_url", null],
      ["public_check_url", "https://b.example.com/"],
    ] as const)
      // prettier-ignore
      expect(await set(column, value), column).toContain("keeps its id and secret");
    await age(id, 89);
    expect(await set("public_check_url", null)).toContain("keeps its id and secret");
    await age(id, 90);
    expect(await set("public_check_url", "https://b.example.com/")).toContain("keeps its id");
    expect(await set("public_check_url", null)).toBe("accepted");
    expect(await set("public_check_url", URL_)).toContain("keeps its id and secret");
  });

  it("no customer sees it, and it sees no customer", async () => {
    const { id } = await insert();
    const own = await w.create(a);
    const seen = (org: string) =>
      withOrg(pgx.app, org, (tx) => queryRows<{ id: string }>(tx, sql`select id from verifications`)).then((r) => r.map((x) => x.id)); // prettier-ignore
    for (const t of [a, b]) expect(await seen(t.org)).not.toContain(id);
    expect(await seen(PUBLIC_CHECK_ORG)).not.toContain(own.id);
    for (const role of [pgx.app, pgx.worker])
      await expect(role.execute(sql`select * from public_check_refused_hosts`)).rejects.toThrow();
    await expect(pgx.app.execute(sql`select public_check_host_refused('example.com')`)).rejects.toThrow(); // prettier-ignore
  });

  it("its jobs are not handed out with the customers'", async () => {
    const { id } = await insert();
    const queued = await w.create(b);
    await pgx.admin
      .execute(sql`insert into verification_jobs (id, org_id, verification_id, run_after, created_at)
      values (gen_random_uuid(), ${PUBLIC_CHECK_ORG}::uuid, ${id}::uuid, now() - interval '1 hour', now())`);
    const got = (await w.claim()).map((j) => j.verification_id);
    expect(got).toContain(queued.id);
    expect(got).not.toContain(id);
  });

  it("is signed for the address as asked, and not once that is cleared", async () => {
    const { id } = await insert();
    await decide(id, "MISMATCH", "text");
    const [r] = await core(id);
    const [h] = await queryRows<{ h: string }>(pgx.admin, sql`select encode(sha256(convert_to(${`web:${URL_}`}, 'UTF8')), 'hex') as h`); // prettier-ignore
    expect(r?.doc).toMatchObject({ object_sha256: h?.h, provider: "web", type: "web.page_contains", since_by: "caller" }); // prettier-ignore
    await age(id, 91);
    await pgx.admin.execute(sql`update verifications set public_check_url = null where id = ${id}::uuid`); // prettier-ignore
    expect(await refusal(core(id))).toContain("the address of the check is cleared");
  });

  it("is public only when VERIFIED, signed, younger than 90 days and not refused", async () => {
    const c = await insert();
    expect(await refusal(publish(c.id, c.publicId))).toContain("not_publishable");
    await decide(c.id, "VERIFIED", null);
    expect(await refusal(publish(c.id, publicId())), "another id").toContain("not_publishable");
    expect(await refusal(publish(c.id, c.publicId, a.org, a.user)), "another org").not.toBe("accepted"); // prettier-ignore
    // The row stands before the signature; the page does not.
    expect(await refusal(publish(c.id, c.publicId))).toBe("accepted");
    expect(await publishable(c.id)).toBe(false);
    await sign(c.id);
    expect(await publishable(c.id)).toBe(true);
    for (const [host, stands] of [
      ["other.com", true],
      ["ample.com", true],
      ["example.com", false],
    ] as const) {
      // prettier-ignore
      await pgx.admin.execute(sql`insert into public_check_refused_hosts (host) values (${host})`);
      expect(await publishable(c.id), host).toBe(stands);
    }
    await pgx.admin.execute(sql`delete from public_check_refused_hosts`);
    await age(c.id, 89);
    expect(await publishable(c.id)).toBe(true);
    await age(c.id, 90);
    expect(await publishable(c.id)).toBe(false);

    const no = await insert();
    await decide(no.id, "MISMATCH", "text");
    expect(await refusal(publish(no.id, no.publicId))).toContain("not_publishable");
  });

  it("a customer's verification still needs its signature first", async () => {
    const own = await w.create(a);
    await decide(own.id, "VERIFIED", null);
    expect(await refusal(publish(own.id, publicId(), a.org, a.user))).toContain("not_publishable");
  });

  it("takes only names as refused hosts, without www.", async () => {
    for (const host of ["www.example.com", "com", "Example.com", "a b.com", "-a.com", "*.a.com"])
      expect(await refusal(pgx.admin.execute(sql`insert into public_check_refused_hosts (host) values (${host})`)), host).toBe("public_check_refused_hosts_form"); // prettier-ignore
  });
});
