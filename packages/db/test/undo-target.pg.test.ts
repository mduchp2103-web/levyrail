// REAL POSTGRES: the known target of an undo (ADR-020 §2.2 item 5, §3.1; §5 test 11a, managed
// part) and the stop of 0147 (§2.1). The target is the `rest_readback` row that the original's
// latest verification event cites: the read must name the post and give its version, status and
// content hash. Two tenants, each with two sites; the read is of the credential's org only.
import { randomBytes } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type CheckOutcome,
  type Db,
  MIGRATIONS_FOLDER,
  idempotencyKeys,
  jobs,
  readUndoTarget,
  recordVerification,
  withOrg,
} from "../src/index.js";
import * as schema from "../src/schema.js";
import { T0, hex } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";
import { type Action, HOUR, type UndoTenant, undoFixtures } from "./undo-fixtures.js";

const url = process.env.DATABASE_URL ?? "";
const T1 = new Date(T0.getTime() + 1000);
const CONTENT = "c".repeat(64);
const rest = (
  result: CheckOutcome["result"],
  evidence: Record<string, unknown>,
  checkedAt = T1,
): CheckOutcome => ({
  check: "rest_readback",
  result,
  evidence,
  checkedAt,
});
const read = (over: Record<string, unknown> = {}) => ({
  request: { method: "GET", path: "posts/1", context: "edit" },
  post_id: "1",
  fetched_at: T1.toISOString(),
  status: "publish",
  modified_gmt: "2027-03-04T09:00:00",
  content_hash: CONTENT,
  expected_content_hash: CONTENT,
  checks: { post_id: true, published: true, content: true },
  ...over,
});
const page = (result: CheckOutcome["result"]): CheckOutcome => ({
  check: "public_url",
  result,
  ...(result === "pass" ? { addressClass: "public" as const } : {}),
  evidence: { url: "https://alpha.example/p/1" },
  checkedAt: T1,
});

describePg("the known target of an undo (real Postgres)", () => {
  let pgx: FreshPostgres;
  const fx = undoFixtures(() => pgx);
  const ten = {} as Record<"A" | "B", UndoTenant>;

  beforeAll(async () => {
    pgx = await freshPostgres();
    ten.A = await fx.undoTenant("TgA");
    ten.B = await fx.undoTenant("TgB");
  });
  afterAll(async () => {
    await pgx.close();
  });

  /**
   * A verify job of the action, claimed now; then the run with these checks. A read's `post_id`
   * "1" stands for the action's own post (the fixture's post ids differ per workflow).
   */
  const verify = async (t: UndoTenant, a: Action, given: readonly CheckOutcome[]) => {
    const actionId = a.id;
    const checks = given.map((c) =>
      c.check === "rest_readback" && c.evidence["post_id"] === "1"
        ? { ...c, evidence: { ...c.evidence, post_id: a.postId } }
        : c,
    );
    const [j] = await withOrg(pgx.worker, t.org, (tx) =>
      tx.insert(jobs).values({ orgId: t.org, kind: "verify", actionId, runAfter: T0 }).returning(),
    );
    const got = await queryRows<{ job_id: string; claim_token: string }>(
      pgx.worker,
      sql`select job_id, claim_token from claim_jobs(50, ${T0.toISOString()}::timestamptz, 60, array['verify'])`,
    );
    const mine = got.find((r) => r.job_id === j?.id);
    if (mine === undefined) throw new Error("the job was not claimed");
    const job = { jobId: mine.job_id, claimToken: mine.claim_token, orgId: t.org, actionId };
    return withOrg(pgx.worker, t.org, (tx) => recordVerification(tx, job, checks, T1));
  };
  const target = (t: UndoTenant, actionId: string) =>
    withOrg(pgx.app, t.org, (tx) => readUndoTarget(tx, t.org, actionId));

  it("a VERIFIED original: its read's version, status and content hash; another org reads nothing", async () => {
    const a = await fx.cmsOriginal(ten.A, "SUCCEEDED");
    const b = await fx.cmsOriginal(ten.B, "SUCCEEDED");
    expect(await verify(ten.A, a, [rest("pass", read()), page("pass")])).toBe("VERIFIED");
    const v2 = read({ modified_gmt: "2027-03-04T10:00:00", content_hash: "d".repeat(64) });
    expect(await verify(ten.B, b, [rest("pass", v2), page("pass")])).toBe("VERIFIED");
    expect(await target(ten.A, a.id)).toEqual({
      status: "publish",
      modifiedGmt: "2027-03-04T09:00:00",
      contentHash: CONTENT,
    });
    expect(await target(ten.B, b.id)).toMatchObject({ modifiedGmt: "2027-03-04T10:00:00" });
    // The credential's org names the other org's action: nothing, also under B's session.
    expect(await target(ten.B, a.id)).toBeNull();
    expect(
      await withOrg(pgx.app, ten.B.org, (tx) => readUndoTarget(tx, ten.A.org, a.id)),
    ).toBeNull();
    // The org filter itself, not only RLS: a connection that sees every org (the table owner)
    // still finds nothing of A's action for B's org (an agency session bound to another client
    // sees more than one org, §2.1).
    expect(await readUndoTarget(pgx.admin, ten.B.org, a.id)).toBeNull();
    expect(await readUndoTarget(pgx.admin, ten.A.org, a.id)).not.toBeNull();
  });

  it("a FAILED verification whose read named the post is still a known target (§2.2)", async () => {
    const a = await fx.cmsOriginal(ten.A, "SUCCEEDED");
    const changed = read({
      content_hash: "e".repeat(64),
      checks: { post_id: true, published: true, content: false },
    });
    expect(await verify(ten.A, a, [rest("fail", changed), page("pass")])).toBe("FAILED");
    expect(await target(ten.A, a.id)).toEqual({
      status: "publish",
      modifiedGmt: "2027-03-04T09:00:00",
      contentHash: "e".repeat(64),
    });
  });

  it("no known target (test 11a, managed): no verification, a failed read, another post, no version", async () => {
    const none = await fx.cmsOriginal(ten.A, "SUCCEEDED");
    expect(await target(ten.A, none.id)).toBeNull();
    const cases: Record<string, unknown>[] = [
      // the reader failed: no status, no version, no checks
      { request: read().request, post_id: "1", fetched_at: T1.toISOString(), error: "read_failed" },
      read({ checks: { post_id: false, published: true, content: true } }),
      read({ modified_gmt: undefined }),
      read({ modified_gmt: "" }),
      read({ modified_gmt: 1 }),
      read({ status: undefined }),
      read({ content_hash: undefined }),
      read({ checks: undefined }),
      // the read named another post than the action's
      read({ post_id: "999" }),
      // the read found the post in another state: unpublishing it is no reverse (default deny)
      read({ status: "draft", checks: { post_id: true, published: false, content: true } }),
      read({ status: "private", checks: { post_id: true, published: false, content: true } }),
      read({ status: "trash", checks: { post_id: true, published: true, content: true } }),
    ];
    for (const [i, ev] of cases.entries()) {
      // Alternate the tenants (each has 12 drafts).
      const t = i % 2 === 0 ? ten.A : ten.B;
      const a = await fx.cmsOriginal(t, "SUCCEEDED");
      const r = "error" in ev || ev["checks"] === undefined ? "unknown" : "fail";
      await verify(t, a, [rest(r, ev), page("pass")]);
      expect(await target(t, a.id)).toBeNull();
    }
  });

  it("an erased org has no known target (ADR-010): the reverse could not be verified", async () => {
    const e = await fx.undoTenant("TgE");
    const a = await fx.cmsOriginal(e, "SUCCEEDED");
    const b = await fx.cmsOriginal(ten.B, "SUCCEEDED");
    expect(await verify(e, a, [rest("pass", read()), page("pass")])).toBe("VERIFIED");
    expect(await verify(ten.B, b, [rest("pass", read()), page("pass")])).toBe("VERIFIED");
    expect(await target(e, a.id)).not.toBeNull();
    await pgx.adminPool.query(
      `with p as (insert into people (id, email) values (gen_random_uuid(), 'gone-' || $1 || '@example.test') returning id),
            r as (insert into erasure_requests (id, person_id, org_ids, email_sha256, requested_by, reason, counts)
                  select gen_random_uuid(), p.id, array[$1]::uuid[], $2, 'op', 'asked', '{}'::jsonb from p returning id)
       insert into org_content_erasures (org_id, erased_at, erasure_request_id)
       select $1::uuid, now(), r.id from r`,
      [e.org, "ef".repeat(32)],
    );
    expect(await target(e, a.id)).toBeNull();
    // Another org is not affected.
    expect(await target(ten.B, b.id)).not.toBeNull();
  });

  it("the latest verification decides: a later run with no usable read leaves no known target", async () => {
    const a = await fx.cmsOriginal(ten.A, "SUCCEEDED");
    // The first run's usable read is stamped later than the second run's failed one, so only the
    // event's own cited rows (not the newest read of the action) can leave no target.
    const later = new Date(T1.getTime() + 60_000);
    expect(await verify(ten.A, a, [rest("pass", read(), later), page("unknown")])).toBe("UNKNOWN");
    expect(await target(ten.A, a.id)).not.toBeNull();
    const failed = {
      request: read().request,
      post_id: "1",
      fetched_at: T1.toISOString(),
      error: "read_failed",
    };
    await verify(ten.A, a, [rest("unknown", failed), page("unknown")]);
    expect(await target(ten.A, a.id)).toBeNull();
  });

  it("only the latest run's own read counts: an earlier failed read does not hide a later good one", async () => {
    const a = await fx.cmsOriginal(ten.B, "SUCCEEDED");
    const failed = {
      request: read().request,
      post_id: "1",
      fetched_at: T1.toISOString(),
      error: "read_failed",
    };
    await verify(ten.B, a, [rest("unknown", failed), page("unknown")]);
    expect(await target(ten.B, a.id)).toBeNull();
    expect(await verify(ten.B, a, [rest("pass", read()), page("pass")])).toBe("VERIFIED");
    expect(await target(ten.B, a.id)).toMatchObject({ modifiedGmt: "2027-03-04T09:00:00" });
  });

  it("a run that cites two reads of the post has no known target: no rule picks one", async () => {
    const a = await fx.cmsOriginal(ten.B, "SUCCEEDED");
    const other = read({ modified_gmt: "2027-03-04T09:00:05" });
    await verify(ten.B, a, [rest("pass", read()), rest("pass", other), page("pass")]);
    expect(await target(ten.B, a.id)).toBeNull();
  });
});

describePg("0147 stops on a stored `user:` idempotency key (real Postgres)", () => {
  /** A copy of the migrations folder that stops before `tag`. */
  const migrationsBefore = (tag: string): string => {
    const dir = mkdtempSync(join(tmpdir(), "mig-"));
    cpSync(MIGRATIONS_FOLDER, dir, { recursive: true });
    const file = join(dir, "meta", "_journal.json");
    const journal = JSON.parse(readFileSync(file, "utf8")) as { entries: { tag: string }[] };
    const at = journal.entries.findIndex((e) => e.tag === tag);
    if (at < 0) throw new Error(`no migration ${tag}`);
    journal.entries = journal.entries.slice(0, at);
    writeFileSync(file, JSON.stringify(journal));
    return dir;
  };
  const BEFORE = migrationsBefore("0147_undo_key_stop");
  const storedKey = (orgId: string, k: string) => ({
    orgId,
    key: k,
    method: "POST",
    path: "/v1/actions",
    fingerprint: hex(k),
    state: "completed",
    responseStatus: 201,
    responseBody: {},
    expiresAt: new Date(Date.now() + 48 * HOUR),
  });

  /** A database just before 0147 with orgs A and B and `keys` stored in B; the migration's error. */
  const upgrade = async (keys: string[]) => {
    const name = `levyrail_test_${randomBytes(6).toString("hex")}`;
    const root = new pg.Client({ connectionString: url });
    await root.connect();
    await root.query(`create database ${name}`);
    await root.end();
    const dbUrl = new URL(url);
    dbUrl.pathname = `/${name}`;
    const pool = new pg.Pool({ connectionString: dbUrl.toString(), max: 2 });
    pool.on("error", () => undefined);
    const admin = drizzle(pool, { schema }) as unknown as Db;
    try {
      await migrate(admin as never, { migrationsFolder: BEFORE });
      const orgs = [await createOrg(admin, "A"), await createOrg(admin, "B")];
      await admin.insert(idempotencyKeys).values(storedKey(orgs[0] ?? "", "agent-key"));
      for (const k of keys) await admin.insert(idempotencyKeys).values(storedKey(orgs[1] ?? "", k));
      try {
        await migrate(admin as never, { migrationsFolder: MIGRATIONS_FOLDER });
        return null;
      } catch (e) {
        const out: string[] = [];
        for (let x: unknown = e; x instanceof Error; x = x.cause) out.push(x.message);
        return out.join(" <- ");
      }
    } finally {
      await pool.end();
      const c = new pg.Client({ connectionString: url });
      await c.connect();
      await c.query(`drop database ${name} with (force)`);
      await c.end();
    }
  };

  it("migrates when no key starts with `user:`", async () => {
    expect(await upgrade(["User:1", "xuser:1"])).toBeNull();
  });

  it("stops on an idempotency_keys row whose key starts with `user:`", async () => {
    expect(await upgrade(["user:legacy", "user:other"])).toMatch(
      /0147: 2 idempotency_keys rows have a key that starts with user:/,
    );
  });
});
