// REAL POSTGRES: migration 0145 (ADR-020 §2.1, §2.4 first bullet; §5 tests 1, 2, 3 (the
// proposer part), 8 and 11 (database part); §6 item 1). An undo is an actions row that names its
// original:
// - same org for both references (cross-tenant reference otherwise);
// - both columns are immutable;
// - a person's key is `user:<proposed_by_user_id>:…`, an agent's never starts with `user:`, and
//   the migration stops on a stored `user:` key.
// The checks against the original and the live-undo index (0146) are in undo-original.
// Two tenants, each with two sites, in every test.
import { randomBytes } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, MIGRATIONS_FOLDER, actions, idempotencyKeys, withOrg } from "../src/index.js";
import * as schema from "../src/schema.js";
import { T0, action, hex, tenant, workflow } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";
import { CROSS, HOUR, type UndoTenant, undoFixtures } from "./undo-fixtures.js";

const url = process.env.DATABASE_URL ?? "";

describePg("undo columns and key namespace (0145, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<string, UndoTenant>;
  const { key, undoTenant, read, cmsOriginal, cmsUndoValues, cmsUndo, delegated } = undoFixtures(
    () => pgx,
  );

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"]) ten[k] = await undoTenant(k);
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("test 1: an undo stores the action it names and its proposer; a person's key is namespaced", async () => {
    for (const k of ["A", "B"]) {
      const t = ten[k] as UndoTenant;
      const o = await cmsOriginal(t, "SUCCEEDED");
      const u = await cmsUndo(t, o);
      expect([u.undoesActionId, u.proposedByUserId, u.authorizationStatus]).toEqual([
        o.id,
        null,
        "PENDING",
      ]);
      // A person's undo of a delegated original: the agent's key and the person's key both
      // exist, in different namespaces.
      const d = await delegated(t, {}, "succeeded");
      const p = await delegated(t, {
        undoesActionId: d.id,
        proposedByUserId: t.user,
        idempotencyKey: `user:${t.user}:${d.idempotencyKey}`,
      });
      expect([p.undoesActionId, p.proposedByUserId, p.idempotencyKey]).toEqual([
        d.id,
        t.user,
        `user:${t.user}:${d.idempotencyKey}`,
      ]);
      // A forward action has neither column.
      expect([o.undoesActionId, o.proposedByUserId, d.undoesActionId]).toEqual([null, null, null]);
    }
  });

  it("test 2: an undo naming another org's action, an agency's client action or no action is a cross-tenant reference", async () => {
    const A = ten.A as UndoTenant;
    const B = ten.B as UndoTenant;
    const oA = await cmsOriginal(A, "SUCCEEDED");
    const oB = await cmsOriginal(B, "SUCCEEDED");
    for (const [t, o] of [
      [A, oB],
      [B, oA],
    ] as const) {
      // Every scope column of the undo is the caller's own; only the reference is foreign.
      const own = { workflowId: null, siteId: null, postId: null, draftVersion: null };
      const values = {
        ...cmsUndoValues(t, o, own),
        agentId: t.agent,
        apiKeyId: null,
        targetKind: "generic",
        sourceDraftDigest: null,
      };
      await expectDbError(
        withOrg(app, t.org, (tx) => tx.insert(actions).values(values)),
        CROSS("undoes_action_id"),
      );
      // The owner, without row-level security, is refused the same way.
      await expectDbError(
        pgx.admin.insert(actions).values({ ...values, idempotencyKey: key("x") }),
        CROSS("undoes_action_id"),
      );
      // An id that names no action.
      await expectDbError(
        withOrg(app, t.org, (tx) =>
          tx
            .insert(actions)
            .values({ ...values, idempotencyKey: key("x"), undoesActionId: crypto.randomUUID() }),
        ),
        CROSS("undoes_action_id"),
      );
    }
    // An agency names its client's action: no parent-org exception (0110).
    const agency = await createOrg(pgx.admin, "Agency", "platform");
    const client = await createOrg(pgx.admin, "Client", "seller", agency);
    const tA = await withOrg(app, agency, (tx) => tenant(tx, "Agency", 1, agency));
    const tC = await withOrg(app, client, (tx) => tenant(tx, "Client", 1, client));
    const oC = await withOrg(app, client, async (tx) =>
      action(tx, tC, await workflow(tx, tC, "wc"), "ac"),
    );
    await expectDbError(
      pgx.admin.insert(actions).values({
        orgId: agency,
        type: "http.request",
        agentId: tA.agent,
        idempotencyKey: "agency-undo",
        fingerprint: hex("agency-undo"),
        targetKind: "generic",
        executionMode: "delegated",
        snapshotSchema: "levyrail.action.v1",
        snapshotHash: hex("agency-undo"),
        expiresAt: new Date(T0.getTime() + HOUR),
        undoesActionId: oC.id,
      }),
      CROSS("undoes_action_id"),
    );
  });

  it("test 3 (proposer part): a user of another org is a cross-tenant reference", async () => {
    for (const [k, other] of [
      ["A", "B"],
      ["B", "A"],
    ] as const) {
      const t = ten[k] as UndoTenant;
      const d = await delegated(t, {}, "succeeded");
      const u = (ten[other] as UndoTenant).user;
      await expectDbError(
        delegated(t, {
          undoesActionId: d.id,
          proposedByUserId: u,
          idempotencyKey: `user:${u}:${key("k")}`,
        }),
        CROSS("proposed_by_user_id"),
      );
      // The org's own user is accepted.
      const ok = await delegated(t, {
        undoesActionId: d.id,
        proposedByUserId: t.user,
        idempotencyKey: `user:${t.user}:${key("k")}`,
      });
      expect(ok.proposedByUserId).toBe(t.user);
    }
  });

  it("test 8: undoes_action_id and proposed_by_user_id cannot be changed after insert", async () => {
    for (const k of ["A", "B"]) {
      const t = ten[k] as UndoTenant;
      const d = await delegated(t, {}, "succeeded");
      const d2 = await delegated(t, {}, "succeeded");
      const u = await delegated(t, {
        undoesActionId: d.id,
        proposedByUserId: t.user,
        idempotencyKey: `user:${t.user}:${key("k")}`,
      });
      const fwd = await delegated(t);
      const changes: [string, Partial<typeof actions.$inferInsert>][] = [
        [u.id, { undoesActionId: d2.id }],
        [u.id, { undoesActionId: null }],
        [u.id, { proposedByUserId: t.user2 }],
        [u.id, { proposedByUserId: null }],
        [fwd.id, { undoesActionId: d2.id }],
      ];
      for (const [id, set] of changes) {
        // The runtime role has no UPDATE right on actions at all.
        await expectDbError(
          withOrg(app, t.org, (tx) => tx.update(actions).set(set).where(eq(actions.id, id))),
          /permission denied for table actions/,
        );
        // The owner, pretending to be the event trigger, is refused as well.
        await expectDbError(
          pgx.admin.transaction(async (tx) => {
            await tx.execute(sql`select set_config('levyrail.action_apply', ${id}, true)`);
            await tx.update(actions).set(set).where(eq(actions.id, id));
          }),
          /state changes only through action_events/,
        );
      }
      const after = await read(u.id);
      expect([after.undoesActionId, after.proposedByUserId]).toEqual([d.id, t.user]);
      expect((await read(fwd.id)).undoesActionId).toBeNull();
    }
  });

  it("test 11: the key and proposed_by_user_id must agree on the `user:` namespace", async () => {
    const NS = /actions_idempotency_key_namespace/;
    for (const k of ["A", "B"]) {
      const t = ten[k] as UndoTenant;
      const d = await delegated(t, {}, "succeeded");
      // An agent's key may not start with `user:`, on an undo or on a forward action.
      await expectDbError(
        delegated(t, { undoesActionId: d.id, idempotencyKey: `user:${t.user}:k` }),
        NS,
      );
      await expectDbError(delegated(t, { idempotencyKey: `user:${key("k")}` }), NS);
      await expectDbError(delegated(t, { idempotencyKey: "user:" }), NS);
      // A person's key must carry that person's own prefix.
      for (const bad of [
        key("k"),
        `user:${t.user2}:${key("k")}`,
        `user:${t.user}${key("k")}`,
        `user:${t.user}`,
        `xuser:${t.user}:${key("k")}`,
      ])
        await expectDbError(
          delegated(t, { undoesActionId: d.id, proposedByUserId: t.user, idempotencyKey: bad }),
          NS,
        );
      // Keys that merely contain `user:` are an agent's ordinary keys.
      for (const fine of [`xuser:${key("k")}`, `User:${key("k")}`, `a-user:${key("k")}`])
        expect((await delegated(t, { idempotencyKey: fine })).idempotencyKey).toBe(fine);
      const ok = await delegated(t, {
        undoesActionId: d.id,
        proposedByUserId: t.user2,
        idempotencyKey: `user:${t.user2}:${d.idempotencyKey}`,
      });
      expect(ok.proposedByUserId).toBe(t.user2);
    }
  });

  it("a forward action has no proposer: a person proposes only an undo", async () => {
    for (const k of ["A", "B"]) {
      const t = ten[k] as UndoTenant;
      await expectDbError(
        delegated(t, { proposedByUserId: t.user, idempotencyKey: `user:${t.user}:${key("f")}` }),
        /actions_proposer_only_on_undo/,
      );
    }
  });

  it("the catalog: the same-org trigger runs after the visibility check", async () => {
    const names = (
      await queryRows<{ name: string }>(
        pgx.admin,
        sql`select tgname::text as name from pg_trigger
             where tgrelid = 'public.actions'::regclass and not tgisinternal
               and (tgtype & 2) = 2 and (tgtype & 4) = 4
             order by tgname collate "C"`,
      )
    ).map((r) => r.name);
    const at = (x: string) => names.indexOf(x);
    expect(at("actions_policy_current")).toBeGreaterThanOrEqual(0);
    expect(at("actions_same_org_undo")).toBeGreaterThan(at("actions_policy_current"));
    // Both references go through the shared same-org check (rule 2).
    const [def] = await queryRows<{ def: string }>(
      pgx.admin,
      sql`select pg_get_triggerdef(oid) as def from pg_trigger
           where tgrelid = 'public.actions'::regclass and tgname = 'actions_same_org_undo'`,
    );
    expect(def?.def).toBe(
      "CREATE TRIGGER actions_same_org_undo BEFORE INSERT ON public.actions FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('undoes_action_id:actions', 'proposed_by_user_id:users')",
    );
  });
});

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

describePg("0145 stops on a stored `user:` key (real Postgres)", () => {
  const BEFORE = migrationsBefore("0145_undo_columns");

  /** A completed idempotency key of `orgId`, as the API stores one. */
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

  /** A cms_post action as the migrations before 0145 store it (Drizzle would name its columns). */
  const oldAction = (
    tx: Db,
    t: Awaited<ReturnType<typeof tenant>>,
    w: { id: string; postId: string },
    k: string,
  ) =>
    tx.execute(sql`insert into actions (id, org_id, workflow_id, type, agent_id, idempotency_key,
        fingerprint, site_id, post_id, draft_version, source_draft_digest, snapshot_schema,
        snapshot_hash, expires_at)
      values (${crypto.randomUUID()}, ${t.org}, ${w.id}, 'cms.publish_post', ${t.agent}, ${k},
        ${hex(k)}, ${t.site}, ${w.postId}, '2027-03-04T09:00:00', ${hex("draft")},
        'levyrail.cms_publish.v1', ${hex(`snap:${k}`)}, ${new Date(T0.getTime() + HOUR).toISOString()})`);

  /**
   * A database just before 0145 with tenants A and B, each with an action and an idempotency
   * key; `seed` then adds what the case needs. Returns the error of migrating it, or null.
   */
  const upgrade = async (
    seed: (admin: Db, orgs: string[], ten: Awaited<ReturnType<typeof tenant>>[]) => Promise<void>,
    /** Opened after `seed`, before the migration; its result is called 300 ms into the migration. */
    meanwhile?: (dbUrl: string, orgs: string[]) => Promise<() => Promise<void>>,
  ) => {
    const name = `levyrail_test_${randomBytes(6).toString("hex")}`;
    const root = new pg.Client({ connectionString: url });
    await root.connect();
    await root.query(`create database ${name}`);
    await root.end();
    const dbUrl = new URL(url);
    dbUrl.pathname = `/${name}`;
    const pool = new pg.Pool({ connectionString: dbUrl.toString(), max: 3 });
    pool.on("error", () => undefined);
    const admin = drizzle(pool, { schema }) as unknown as Db;
    try {
      await migrate(admin as never, { migrationsFolder: BEFORE });
      const orgs: string[] = [];
      const tens = [];
      for (const k of ["A", "B"]) {
        const org = await createOrg(admin, k);
        const t = await withOrg(admin, org, (tx) => tenant(tx, k, 2, org));
        await withOrg(admin, org, async (tx) =>
          oldAction(tx, t, await workflow(tx, t, `w${k}`), `agent-key-${k}`),
        );
        await admin.insert(idempotencyKeys).values(storedKey(org, `agent-key-${k}`));
        orgs.push(org);
        tens.push(t);
      }
      await seed(admin, orgs, tens);
      const release = await meanwhile?.(dbUrl.toString(), orgs);
      let error: string | null = null;
      try {
        const run = migrate(admin as never, { migrationsFolder: MIGRATIONS_FOLDER });
        // Handled from the start: the migration can fail while `release` is still awaited (it
        // wakes on the commit before the commit's reply arrives); `await run` below rethrows it.
        run.catch(() => undefined);
        if (release !== undefined) {
          await new Promise((r) => setTimeout(r, 300));
          await release();
        }
        await run;
      } catch (e) {
        const out: string[] = [];
        for (let x: unknown = e; x instanceof Error; x = x.cause) out.push(x.message);
        error = out.join(" <- ");
      }
      const [col] = await queryRows<{ n: number }>(
        admin,
        sql`select count(*)::int as n from information_schema.columns
             where table_name = 'actions' and column_name = 'undoes_action_id'`,
      );
      return { error, migrated: col?.n === 1 };
    } finally {
      await pool.end();
      const c = new pg.Client({ connectionString: url });
      await c.connect();
      await c.query(`drop database ${name} with (force)`);
      await c.end();
    }
  };

  it("migrates a database whose keys only contain `user:` elsewhere", async () => {
    const r = await upgrade(async (admin, orgs, tens) => {
      for (const [i, t] of tens.entries())
        await withOrg(admin, orgs[i] ?? "", async (tx) =>
          oldAction(tx, t, await workflow(tx, t, "wx"), "xuser:1"),
        );
      await admin.insert(idempotencyKeys).values(storedKey(orgs[1] ?? "", "User:1"));
    });
    expect(r).toEqual({ error: null, migrated: true });
  });

  it("stops, and changes nothing, on an actions row whose key starts with `user:`", async () => {
    const r = await upgrade(async (admin, orgs, tens) => {
      const t = tens[1];
      if (t === undefined) throw new Error("no tenant");
      await withOrg(admin, orgs[1] ?? "", async (tx) =>
        oldAction(tx, t, await workflow(tx, t, "wx"), "user:legacy"),
      );
    });
    expect(r.migrated).toBe(false);
    expect(r.error).toMatch(
      /0145: 1 actions and 0 idempotency_keys rows have a key that starts with user:/,
    );
  });

  it("stops, and changes nothing, on an idempotency_keys row whose key starts with `user:`", async () => {
    const r = await upgrade(async (admin, orgs) => {
      await admin.insert(idempotencyKeys).values(storedKey(orgs[0] ?? "", "user:legacy"));
    });
    expect(r.migrated).toBe(false);
    expect(r.error).toMatch(
      /0145: 0 actions and 1 idempotency_keys rows have a key that starts with user:/,
    );
  });

  it("waits for a key being claimed while it counts, then stops on it (the lock)", async () => {
    let claim: pg.Client | undefined;
    const r = await upgrade(
      () => Promise.resolve(),
      async (dbUrl, orgs) => {
        // A request claims a `user:` key in a transaction still open when the migration starts.
        claim = new pg.Client({ connectionString: dbUrl });
        claim.on("error", () => undefined);
        await claim.connect();
        await claim.query("begin");
        await claim.query(
          `insert into idempotency_keys (org_id, key, method, path, fingerprint, state, expires_at)
           values ($1, 'user:claimed', 'POST', '/v1/actions', $2, 'in_flight', now() + interval '1 day')`,
          [orgs[1], hex("user:claimed")],
        );
        return async () => {
          await claim?.query("commit");
        };
      },
    );
    await claim?.end();
    expect(r.migrated).toBe(false);
    expect(r.error).toMatch(
      /0145: 0 actions and 1 idempotency_keys rows have a key that starts with user:/,
    );
  });
});
