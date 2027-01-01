// REAL POSTGRES: who may write verification evidence (migration 0107, ADR-015 §2.2 to §2.6).
// `levyrail_app` (the API) writes neither a row of evidence nor a verification event, by any
// statement, with or without a setting; `levyrail_worker` records through `record_verification`
// only. Two tenants throughout. Roles are cluster-wide: the logins made here carry a random
// suffix and are dropped after the test database.
import { randomBytes } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type CheckOutcome,
  type Db,
  ROLE_UNCHECKED,
  WORKER_ROLE_REFUSED,
  WORKER_ROLE_REQUIRED,
  actionEvents,
  actions,
  assertNotWorkerRole,
  assertWorkerRole,
  costReservations,
  insertPolicyVersion,
  jobs,
  recordVerification,
  verificationResults,
  withOrg,
} from "../src/index.js";
import * as schema from "../src/schema.js";
import {
  T0,
  type Tenant,
  action,
  authorize,
  failure,
  hex,
  move,
  queue,
  tenant,
  workflow,
} from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

type K = "A" | "B";
interface Held {
  jobId: string;
  claimToken: string;
  orgId: string;
  actionId: string;
}
const T1 = new Date(T0.getTime() + 1000);
const PASSWORD = "worker-role-test-password";
const RECORD = "public.record_verification(uuid, uuid, jsonb, timestamptz)";
const checks = (last: CheckOutcome["result"] = "pass"): CheckOutcome[] => [
  { check: "rest_readback", result: "pass", evidence: { status: "publish" }, checkedAt: T1 },
  {
    check: "public_url",
    result: last,
    ...(last === "pass" ? { addressClass: "public" as const } : {}),
    evidence: { url: "https://alpha.example/p/1" },
    checkedAt: T1,
  },
];
const DENIED_TABLE = /permission denied for table verification_results/;
const DENIED_FUNCTION = /permission denied for function record_verification/;
const WRITER_ONLY = /a verification event is written by record_verification only/;

describePg("only the worker's role records a verification (0107, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  let worker: Db;
  let dbName: string;
  const ten = {} as Record<K, Tenant>;
  const roles: string[] = [];
  const pools: pg.Pool[] = [];
  let n = 0;

  const dbUrl = (user?: string): string => {
    const u = new URL(process.env.DATABASE_URL ?? "");
    u.pathname = `/${dbName}`;
    if (user !== undefined) {
      u.username = user;
      u.password = PASSWORD;
    }
    return u.toString();
  };
  /** A pool of its own; `role` is set on every connection, `user` logs in as that role. */
  const pool = (opts: { role?: string; user?: string }): pg.Pool => {
    const p = new pg.Pool({ connectionString: dbUrl(opts.user), max: 2 });
    p.on("error", () => undefined);
    if (opts.role !== undefined)
      p.on("connect", (c) => {
        void c.query(`set role ${opts.role ?? ""}`);
      });
    pools.push(p);
    return p;
  };
  /** A `LOGIN NOINHERIT` role that is a member of `group` and starts in it, as the migrate job makes. */
  const login = async (name: string, group: string): Promise<string> => {
    const role = `wr_${randomBytes(4).toString("hex")}_${name}`;
    roles.push(role);
    await pgx.admin.execute(
      sql.raw(`create role ${role} login noinherit password '${PASSWORD}' in role ${group}`),
    );
    await pgx.admin.execute(sql.raw(`alter role ${role} set role = '${group}'`));
    return role;
  };

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    worker = pgx.worker;
    const [d] = await queryRows<{ name: string }>(pgx.admin, sql`select current_database() name`);
    dbName = d?.name ?? "";
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, k);
      ten[k] = await withOrg(app, org, (tx) => tenant(tx, k, 20, org));
    }
  });
  afterAll(async () => {
    for (const p of pools) await p.end();
    await pgx.close(); // drops the database first: a role that owns nothing there can be dropped
    const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await c.connect();
    for (const r of roles) await c.query(`drop role if exists ${r}`);
    await c.end();
  });

  /** An action of tenant `k` with execution SUCCEEDED and a verify job claimed at T0. */
  const ready = async (k: K, db: Db = app): Promise<Held> => {
    const t = ten[k];
    const actionId = await withOrg(db, t.org, async (tx) => {
      const name = `wr${String(++n)}`;
      const a = await action(tx, t, await workflow(tx, t, name), name);
      await authorize(tx, t, a);
      await queue(tx, t, a);
      await move(tx, t.org, a.id, "execution", "QUEUED", "DISPATCHING");
      await move(tx, t.org, a.id, "execution", "DISPATCHING", "SUCCEEDED");
      return a.id;
    });
    const [j] = await withOrg(db, t.org, (tx) =>
      tx.insert(jobs).values({ orgId: t.org, kind: "verify", actionId, runAfter: T0 }).returning(),
    );
    const got = await queryRows<{ job_id: string; claim_token: string }>(
      db,
      sql`select job_id, claim_token from claim_jobs(50, ${T0.toISOString()}::timestamptz, 60, array['verify'])`,
    );
    const mine = got.find((r) => r.job_id === j?.id);
    if (mine === undefined) throw new Error("the job was not claimed");
    return { jobId: mine.job_id, claimToken: mine.claim_token, orgId: t.org, actionId };
  };
  /** What the database holds about the verification of one action (read by the owner). */
  const stored = async (actionId: string) => {
    const rows = await pgx.admin
      .select()
      .from(verificationResults)
      .where(eq(verificationResults.actionId, actionId));
    const events = await pgx.admin
      .select()
      .from(actionEvents)
      .where(and(eq(actionEvents.actionId, actionId), eq(actionEvents.axis, "verification")));
    const [a] = await pgx.admin.select().from(actions).where(eq(actions.id, actionId));
    return { rows: rows.length, events: events.length, status: a?.verificationStatus };
  };
  const NOTHING = { rows: 0, events: 0, status: "NOT_CHECKED" };
  const rowValues = (job: Held) => ({
    orgId: job.orgId,
    actionId: job.actionId,
    jobId: job.jobId,
    check: "rest_readback",
    result: "pass",
    evidence: { status: "publish" },
    checkedAt: T1,
  });
  const eventSelect = (job: Held) => sql`
    insert into action_events (id, org_id, action_id, axis, from_status, to_status, actor_kind,
                               source, occurred_at)
    select gen_random_uuid(), ${job.orgId}::uuid, ${job.actionId}::uuid, 'verification',
           'NOT_CHECKED', 'VERIFIED', 'system', 'verifier', ${T1.toISOString()}::timestamptz`;
  /** Every direct way in, as `db` in the job's own org: each is refused and nothing is stored. */
  const directWays = async (db: Db, p: pg.Pool, job: Held) => {
    const inOrg = <T>(f: (tx: Db) => Promise<T>) => withOrg(db, job.orgId, f);
    await expectDbError(
      inOrg((tx) => tx.insert(verificationResults).values(rowValues(job))),
      DENIED_TABLE,
    );
    await expectDbError(
      inOrg((tx) =>
        tx.execute(sql`
          insert into verification_results (id, org_id, action_id, job_id, "check", result,
                                            evidence, checked_at)
          select gen_random_uuid(), ${job.orgId}::uuid, ${job.actionId}::uuid, ${job.jobId}::uuid,
                 'rest_readback', 'pass', '{}'::jsonb, ${T1.toISOString()}::timestamptz`),
      ),
      DENIED_TABLE,
    );
    const event = (tx: Db) =>
      move(tx, job.orgId, job.actionId, "verification", "NOT_CHECKED", "VERIFIED");
    await expectDbError(inOrg(event), WRITER_ONLY);
    await expectDbError(
      inOrg((tx) => tx.execute(eventSelect(job))),
      WRITER_ONLY,
    );
    // The rule trusts no setting: any role can set a custom one.
    for (const name of ["levyrail.verifier", "app.verifier", "app.record_verification"])
      await expectDbError(
        inOrg(async (tx) => {
          await tx.execute(sql`select set_config(${name}, 'on', true)`);
          await event(tx);
        }),
        WRITER_ONLY,
      );
    // COPY: the table privilege for the rows; for the events PostgreSQL itself refuses COPY FROM
    // to a role that row-level security applies to, before any data is read.
    for (const [text, refusal] of [
      ["copy verification_results from stdin", DENIED_TABLE],
      ["copy action_events from stdin", /COPY FROM not supported with row-level security/],
    ] as const)
      expect(await failure(p.query(text))).toMatch(refusal);
    expect(await stored(job.actionId)).toEqual(NOTHING);
  };

  it("levyrail_app writes no evidence row and no verification event by any statement, and cannot run the function (each tenant)", async () => {
    const p = pool({ role: "levyrail_app" });
    for (const k of ["A", "B"] as const) {
      // The guard is no wider than the verification axis: the authorization and execution
      // events of the set-up were written by this role.
      const job = await ready(k);
      const [made] = await pgx.admin.select().from(actions).where(eq(actions.id, job.actionId));
      expect([made?.authorizationStatus, made?.executionStatus]).toEqual([
        "AUTHORIZED",
        "SUCCEEDED",
      ]);
      await directWays(app, p, job);
      await expectDbError(
        withOrg(app, job.orgId, (tx) => recordVerification(tx, job, checks(), T1)),
        DENIED_FUNCTION,
      );
      expect(await stored(job.actionId)).toEqual(NOTHING);
    }
  });

  it("levyrail_worker records through the function, and has no direct way in either (each tenant)", async () => {
    const p = pool({ role: "levyrail_worker" });
    for (const k of ["A", "B"] as const) {
      // The worker's role does everything the app's role does (membership): the whole set-up.
      const job = await ready(k, worker);
      await directWays(worker, p, job);
      expect(
        await withOrg(worker, job.orgId, (tx) => recordVerification(tx, job, checks(), T1)),
      ).toBe("VERIFIED");
      expect(await stored(job.actionId)).toEqual({ rows: 2, events: 1, status: "VERIFIED" });
    }
    const failed = await ready("A", worker);
    expect(
      await withOrg(worker, failed.orgId, (tx) =>
        recordVerification(tx, failed, checks("fail"), T1),
      ),
    ).toBe("FAILED");
    const unknown = await ready("B", worker);
    expect(
      await withOrg(worker, unknown.orgId, (tx) =>
        recordVerification(tx, unknown, checks("unknown"), T1),
      ),
    ).toBe("UNKNOWN");
    // B's job from A's session: the function reads the org from the job, the session sees nothing.
    const other = await ready("B", worker);
    await withOrg(worker, ten.A.org, (tx) => recordVerification(tx, other, checks(), T1));
    const seen = await withOrg(worker, ten.A.org, (tx) =>
      tx.select().from(verificationResults).where(eq(verificationResults.actionId, other.actionId)),
    );
    expect(seen).toEqual([]);
  });

  it("the login the migrate job makes for the worker records; the API's login does not", async () => {
    const workerLogin = await login("worker", "levyrail_worker");
    const apiLogin = await login("api", "levyrail_app");
    const asWorker = drizzle(pool({ user: workerLogin }), { schema });
    const asApi = drizzle(pool({ user: apiLogin }), { schema });
    const job = await ready("A", asWorker);
    await expectDbError(
      withOrg(asApi, job.orgId, (tx) => recordVerification(tx, job, checks(), T1)),
      DENIED_FUNCTION,
    );
    await expectDbError(
      withOrg(asApi, job.orgId, (tx) =>
        move(tx, job.orgId, job.actionId, "verification", "NOT_CHECKED", "VERIFIED"),
      ),
      WRITER_ONLY,
    );
    // A NOINHERIT member of levyrail_app cannot become the worker's role.
    await expectDbError(asApi.execute(sql`set role levyrail_worker`), /permission denied/);
    expect(
      await withOrg(asWorker, job.orgId, (tx) => recordVerification(tx, job, checks(), T1)),
    ).toBe("VERIFIED");
  });

  it("catalog: the group role, its one privilege of its own, and the trigger (ADR-015 §2.5)", async () => {
    const [role] = await queryRows<Record<string, unknown>>(
      pgx.admin,
      sql`select rolcanlogin, rolsuper, rolbypassrls, rolcreatedb, rolcreaterole, rolreplication,
                 rolinherit, rolconfig,
                 (select array_agg(g.rolname::text order by 1) from pg_auth_members m
                    join pg_roles g on g.oid = m.roleid where m.member = r.oid) as groups,
                 (select count(*)::int from pg_shdepend d
                   where d.refclassid = 'pg_authid'::regclass and d.refobjid = r.oid
                     and d.deptype = 'o') as owned
            from pg_roles r where rolname = 'levyrail_worker'`,
    );
    expect(role).toEqual({
      rolcanlogin: false,
      rolsuper: false,
      rolbypassrls: false,
      rolcreatedb: false,
      rolcreaterole: false,
      rolreplication: false,
      rolinherit: true,
      rolconfig: null,
      groups: ["levyrail_app"],
      owned: 0,
    });
    // Every privilege granted to the role itself, on anything of this database.
    const own = await queryRows<{ what: string; privilege: string }>(
      pgx.admin,
      sql`select what, privilege from (
            select p.oid::regprocedure::text as what, a.privilege_type as privilege, a.grantee
              from pg_proc p, aclexplode(p.proacl) a
            union all
            select c.oid::regclass::text, a.privilege_type, a.grantee
              from pg_class c, aclexplode(c.relacl) a
            union all
            select 'column ' || c.oid::regclass::text, a.privilege_type, a.grantee
              from pg_attribute t join pg_class c on c.oid = t.attrelid, aclexplode(t.attacl) a
            union all
            select 'schema ' || n.nspname, a.privilege_type, a.grantee
              from pg_namespace n, aclexplode(n.nspacl) a
            union all
            select 'database', a.privilege_type, a.grantee
              from pg_database d, aclexplode(d.datacl) a where d.datname = current_database()
            union all
            select 'type ' || t.typname, a.privilege_type, a.grantee
              from pg_type t, aclexplode(t.typacl) a
          ) x where grantee = 'levyrail_worker'::regrole order by 1, 2`,
    );
    expect(own).toEqual([
      { what: "anchor_batch_input(uuid,uuid)", privilege: "EXECUTE" },
      { what: "anchor_job_input(uuid,uuid)", privilege: "EXECUTE" },
      { what: "anchor_next_nonce(uuid,uuid,text,bigint)", privilege: "EXECUTE" },
      { what: "anchor_timestamp_input(uuid,uuid)", privilege: "EXECUTE" },
      { what: "claim_anchor_jobs(integer,integer,text[])", privilege: "EXECUTE" },
      { what: "claim_confirmation_mail(text)", privilege: "EXECUTE" },
      { what: "claim_confirmation_sign_job(integer,integer)", privilege: "EXECUTE" },
      { what: "claim_evidence_pack_sign_job(integer,integer)", privilege: "EXECUTE" },
      { what: "claim_public_check(boolean,integer)", privilege: "EXECUTE" },
      { what: "claim_verification_job(integer,integer)", privilege: "EXECUTE" },
      { what: "claim_verification_sign_job(integer,integer)", privilege: "EXECUTE" },
      { what: "cms_site_secret_for(uuid)", privilege: "EXECUTE" },
      { what: "confirmation_sign_input(uuid,uuid)", privilege: "EXECUTE" },
      { what: "connector_secret_for(text)", privilege: "EXECUTE" },
      { what: "connector_secret_for(text,text)", privilege: "EXECUTE" },
      { what: "defer_anchor_job(uuid,uuid,timestamp with time zone)", privilege: "EXECUTE" },
      { what: "defer_job(uuid,uuid,timestamp with time zone)", privilege: "EXECUTE" },
      { what: "end_confirmation_sign_job(uuid,uuid)", privilege: "EXECUTE" },
      { what: "end_evidence_pack_sign_job(uuid,uuid)", privilege: "EXECUTE" },
      { what: "end_verification_sign_job(uuid,uuid)", privilege: "EXECUTE" },
      { what: "enqueue_anchor_timestamp(uuid,uuid,uuid)", privilege: "EXECUTE" },
      { what: "evidence_pack_sign_input(uuid,uuid,bytea,bytea)", privilege: "EXECUTE" },
      { what: "expire_public_checks(integer)", privilege: "EXECUTE" },
      { what: "finish_anchor_job(uuid,uuid)", privilege: "EXECUTE" },
      {
        what: "finish_confirmation_mail(uuid,integer,text,text,integer)",
        privilege: "EXECUTE",
      },
      {
        what: "note_site_read(uuid,uuid,boolean,timestamp with time zone,integer)",
        privilege: "EXECUTE",
      },
      { what: "queue_anchor_build()", privilege: "EXECUTE" },
      { what: "queue_weekly_report(uuid)", privilege: "EXECUTE" },
      { what: "receipt_sign_input(uuid,uuid)", privilege: "EXECUTE" },
      {
        what: "record_anchor_attempt(uuid,uuid,text,bytea,text,bigint,bigint,text,bigint)",
        privilege: "EXECUTE",
      },
      {
        what: "record_anchor_batch(uuid,uuid,timestamp with time zone,integer,bytea,jsonb,text[])",
        privilege: "EXECUTE",
      },
      {
        what: "record_anchor_state(uuid,uuid,text,text,uuid,text,boolean,jsonb,bigint)",
        privilege: "EXECUTE",
      },
      { what: "record_anchor_timestamp_attempt(uuid,uuid,bytea)", privilege: "EXECUTE" },
      {
        what: "record_confirmation_signature(uuid,uuid,bytea,bytea,text,bytea)",
        privilege: "EXECUTE",
      },
      {
        what: "record_evidence_pack(uuid,uuid,bytea,bytea,bytea,text,bytea)",
        privilege: "EXECUTE",
      },
      {
        what: "record_public_check(uuid,uuid,text,text,jsonb,timestamp with time zone)",
        privilege: "EXECUTE",
      },
      {
        what: "record_receipt_signature(uuid,uuid,bytea,bytea,text,bytea,timestamp with time zone)",
        privilege: "EXECUTE",
      },
      {
        what: "record_verification(uuid,uuid,jsonb,timestamp with time zone)",
        privilege: "EXECUTE",
      },
      {
        what: "record_verification_read(uuid,uuid,jsonb,text,text,text,text,text)",
        privilege: "EXECUTE",
      },
      {
        what: "record_verification_signature(uuid,uuid,bytea,bytea,text,bytea)",
        privilege: "EXECUTE",
      },
      { what: "release_confirmation_sign_job(uuid,uuid,integer)", privilege: "EXECUTE" },
      { what: "release_evidence_pack_sign_job(uuid,uuid,integer)", privilege: "EXECUTE" },
      { what: "release_verification_sign_job(uuid,uuid,integer)", privilege: "EXECUTE" },
      {
        what: "settle_anchor_timestamp(uuid,uuid,integer,text,text,bytea,timestamp with time zone,text)",
        privilege: "EXECUTE",
      },
      { what: "slack_installation_secret_for()", privilege: "EXECUTE" },
      { what: "stop_failing_webhook_endpoint(uuid)", privilege: "EXECUTE" },
      { what: "store_kill_switch_events(integer)", privilege: "EXECUTE" },
      { what: "verification_sign_input(uuid,uuid)", privilege: "EXECUTE" },
      { what: "weekly_report_orgs()", privilege: "EXECUTE" },
    ]);
    const can = await queryRows<{ role: string; run: boolean; row: boolean }>(
      pgx.admin,
      sql`select r.rolname::text as role,
                 has_function_privilege(r.oid, ${RECORD}, 'EXECUTE') as run,
                 has_table_privilege(r.oid, 'public.verification_results', 'INSERT') as row
            from pg_roles r where r.rolname in ('levyrail_app', 'levyrail_auth', 'levyrail_worker')
           order by 1`,
    );
    expect(can).toEqual([
      { role: "levyrail_app", run: false, row: false },
      { role: "levyrail_auth", run: false, row: false },
      { role: "levyrail_worker", run: true, row: false },
    ]);
    const [pub] = await queryRows<{ n: number }>(
      pgx.admin,
      sql`select count(*)::int as n from pg_proc p, aclexplode(p.proacl) a
           where p.oid = ${RECORD}::regprocedure and a.grantee = 0`,
    );
    expect(pub?.n).toBe(0);
    // A plain row trigger that runs before every other trigger of the table, as the caller.
    const triggers = await queryRows<{ name: string; definer: boolean; constraint: boolean }>(
      pgx.admin,
      sql`select t.tgname::text as name, p.prosecdef as definer, t.tgconstraint <> 0 as constraint
            from pg_trigger t join pg_proc p on p.oid = t.tgfoid
           where t.tgrelid = 'public.action_events'::regclass and not t.tgisinternal
             and (t.tgtype & 2) = 2 and (t.tgtype & 4) = 4 and (t.tgtype & 1) = 1
           order by t.tgname collate "C"`,
    );
    expect(triggers[0]).toEqual({
      name: "action_events_0_verification_writer",
      definer: false,
      constraint: false,
    });
  });

  it("catalog: no other function of the owner writes evidence, or an event of any axis but its own constant (ADR-015 §2.3)", async () => {
    const fns = await queryRows<{ name: string; src: string }>(
      pgx.admin,
      sql`select p.oid::regprocedure::text as name, p.prosrc as src from pg_proc p
           where p.pronamespace = 'public'::regnamespace and p.prokind in ('f', 'p')`,
    );
    expect(fns.length).toBeGreaterThan(50);
    const EVENT = /insert\s+into\s+(?:public\.)?"?action_events"?/g;
    // The one shape every function of today has: the axis is the fourth value, a constant.
    const CONSTANT =
      /^\s*\(\s*id\s*,\s*org_id\s*,\s*action_id\s*,\s*axis\b[^)]*\)\s*values\s*\(\s*[^,']+,\s*[^,']+,\s*[^,']+,\s*'(execution|authorization)'\s*,/;
    const offenders: string[] = [];
    let seen = 0;
    for (const f of fns) {
      if (f.name === "record_verification(uuid,uuid,jsonb,timestamp with time zone)") continue;
      const src = f.src
        .replace(/--[^\n]*/g, "")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .toLowerCase();
      if (/verification_results/.test(src) && /insert|copy|execute\s/.test(src)) {
        if (/insert\s+into\s+(?:public\.)?"?verification_results/.test(src) || /copy\s/.test(src))
          offenders.push(`${f.name}: writes verification_results`);
      }
      for (const m of src.matchAll(EVENT)) {
        seen++;
        if (!CONSTANT.test(src.slice(m.index + m[0].length)))
          offenders.push(`${f.name}: an action_events insert without a constant axis`);
      }
      // Dynamic SQL could hide either: no function builds a statement that names the tables.
      if (/execute\s+(format\s*\()?\s*'[^;]*(action_events|verification_results)/.test(src))
        offenders.push(`${f.name}: dynamic SQL on an evidence table`);
    }
    expect(offenders).toEqual([]);
    // The test reads something: the functions that move the execution and authorization axes.
    expect(seen).toBeGreaterThanOrEqual(5);
  });

  it("the three rules that name the app's role hold for the worker's role, under SET ROLE and under its login (ADR-015 §2.6)", async () => {
    const workerLogin = await login("rules", "levyrail_worker");
    const sessions: Db[] = [worker, drizzle(pool({ user: workerLogin }), { schema })];
    const [hold] = await queryRows<{ budget: string | null }>(
      pgx.admin,
      sql`select (select id from budgets where org_id = ${ten.B.org} limit 1) as budget`,
    );
    for (const db of sessions) {
      // check_action_policy_current: an action for an org the session cannot see is the
      // row-level-security error, whatever its policy version (no oracle on B's version).
      for (const version of [null, 9999]) {
        const result = await failure(
          withOrg(db, ten.A.org, (tx) =>
            tx.insert(actions).values({
              orgId: ten.B.org,
              workflowId: null,
              type: "custom.probe",
              targetKind: "generic",
              executionMode: "delegated",
              agentId: ten.A.agent,
              idempotencyKey: `wr-probe-${String(++n)}`,
              fingerprint: hex("probe"),
              snapshotSchema: "levyrail.action.v1",
              snapshotHash: hex("probe"),
              expiresAt: new Date(T0.getTime() + 3_600_000),
              policyVersion: version,
              policyDecision: "REQUIRE_APPROVAL",
            }),
          ),
        );
        expect(result).toMatch(/row-level security policy for table "actions"/);
      }
      // check_policy_own_org: a policy for another org, before any later rule speaks.
      const policy = await failure(
        withOrg(db, ten.A.org, (tx) =>
          insertPolicyVersion(tx, {
            orgId: ten.B.org,
            document: { version: 1, rules: [] },
            documentHash: hex("wr"),
            createdByUserId: ten.A.user,
          }),
        ),
      );
      expect(policy).toMatch(/row-level security policy for table "policies"/);
      // check_insert_visible: a hold in another org, before the budget rules speak.
      const reservation = await failure(
        withOrg(db, ten.A.org, (tx) =>
          tx.insert(costReservations).values({
            orgId: ten.B.org,
            budgetId: hold?.budget ?? "018f0000-0000-7000-8000-00000000000b",
            operationId: "018f0000-0000-7000-8000-00000000000c",
            amountMicros: 1n,
            expiresAt: new Date(T0.getTime() + 3_600_000),
          }),
        ),
      );
      expect(reservation).toMatch(/row-level security policy for table "cost_reservations"/);
    }
  });

  it("start-up questions on real connections: the worker must be the worker's role, nobody else may be", async () => {
    const workerLogin = await login("startw", "levyrail_worker");
    const apiLogin = await login("starta", "levyrail_app");
    const outcome = (check: Promise<void>) =>
      check.then(
        () => "ok",
        (e: unknown) => (e as Error).message,
      );
    // A superuser is a member of every role: the SET ROLE pools of the tests are asked only
    // whether their role in effect is the worker's.
    expect(await outcome(assertWorkerRole(pool({ role: "levyrail_worker" })))).toBe("ok");
    for (const role of ["levyrail_app", "levyrail_auth"])
      expect(await outcome(assertWorkerRole(pool({ role })))).toBe(WORKER_ROLE_REQUIRED);
    const cases: [string, string, string][] = [
      [workerLogin, "ok", WORKER_ROLE_REFUSED],
      [apiLogin, WORKER_ROLE_REQUIRED, "ok"],
    ];
    for (const [user, asWorker, asOther] of cases) {
      const p = pool({ user });
      expect(await outcome(assertWorkerRole(p))).toBe(asWorker);
      expect(await outcome(assertNotWorkerRole(p))).toBe(asOther);
    }
    // A login that is a member of the group but starts outside it: not the worker's role in
    // effect, and still refused for anybody else (it can SET ROLE into the group).
    const loose = `wr_${randomBytes(4).toString("hex")}_loose`;
    roles.push(loose);
    await pgx.admin.execute(
      sql.raw(
        `create role ${loose} login noinherit password '${PASSWORD}' in role levyrail_worker`,
      ),
    );
    const p = pool({ user: loose });
    expect(await outcome(assertWorkerRole(p))).toBe(WORKER_ROLE_REQUIRED);
    expect(await outcome(assertNotWorkerRole(p))).toBe(WORKER_ROLE_REFUSED);
    const dead = new pg.Pool({ connectionString: "postgres://x:y@127.0.0.1:1/none" });
    dead.on("error", () => undefined);
    expect(await outcome(assertWorkerRole(dead, 500))).toBe(ROLE_UNCHECKED);
    await dead.end();
  });
});
