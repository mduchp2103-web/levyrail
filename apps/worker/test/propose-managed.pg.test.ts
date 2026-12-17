// REAL POSTGRES: the managed proposal script (LEV-005, docs/lev-005/spec-managed-propose-script.md
// §4). Tenants A and B, a site each, the worker's runtime role, an in-memory CMS behind the reader
// interface. The script's core takes the database and the reader; the command around it is
// checked for its arguments and its output.
import { type CmsReader, cmsContentHash } from "@levyrail/contracts";
import { type Db, cmsDrafts, cmsSites, withOrg } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type ManagedArgs,
  type ManagedWiring,
  failureCode,
  parseManagedArgs,
  proposeManaged,
  runManagedPropose,
  workerWiring,
} from "../src/propose-managed.js";
import { type Tenant, tenant } from "../../../packages/db/test/action-fixtures.js";
import { createOrg } from "../../../packages/db/test/fixtures.js";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import { MemoryCms } from "./cms.js";

const TITLE = "A secret-looking title";
const CONTENT = "Body text that must never be printed";

describePg("propose-managed (LEV-005, real Postgres)", () => {
  let pgx: FreshPostgres;
  let db: Db;
  const ten = {} as Record<"A" | "B", Tenant>;
  let reads = 0;
  /** A's second site (hard rule 16: two sites), with free drafts of its own. */
  let siteA2 = "";
  let n = 0;
  const memory = new MemoryCms();
  const reader = (): CmsReader => ({
    readPost: (site, postId) => {
      reads++;
      return memory.readPost(site, postId);
    },
  });
  const args = (t: Tenant, over: Partial<ManagedArgs> = {}): ManagedArgs => ({
    org: t.org,
    agent: t.agent,
    site: t.site,
    key: `demo-${String(n++)}`,
    title: TITLE,
    content: CONTENT,
    expiresInHours: 24,
    ...over,
  });
  const actionsOf = async (t: Tenant) =>
    (
      await queryRows<{ id: string }>(
        pgx.admin,
        sql`select id from actions where org_id = ${t.org}::uuid order by created_at`,
      )
    ).map((r) => r.id);
  const codeOf = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (e) {
      return failureCode(e);
    }
    throw new Error("the proposal succeeded");
  };

  beforeAll(async () => {
    pgx = await freshPostgres();
    db = pgx.worker;
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, k);
      ten[k] = await withOrg(pgx.app, org, (tx) => tenant(tx, k, 10, org));
    }
    siteA2 = await withOrg(pgx.app, ten.A.org, async (tx) => {
      const [s] = await tx
        .insert(cmsSites)
        .values({
          orgId: ten.A.org,
          kind: "wordpress",
          baseUrl: "https://a2.example",
          credentialRef: "WP_DEMO",
        }) // prettier-ignore
        .returning();
      const id = s?.id ?? "";
      for (let i = 0; i < 3; i++)
        await tx
          .insert(cmsDrafts)
          .values({ orgId: ten.A.org, siteId: id, postId: String(200 + i) });
      return id;
    });
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("a proposal for A: one line of ids, one action in A with no API key, B unchanged", async () => {
    const before = await actionsOf(ten.B);
    // The site's draft, read once: the action is bound to it (its version and digest).
    let draftReads = 0;
    const drafting = (): CmsReader => ({
      readPost: async (site, postId) => {
        draftReads++;
        return { ...(await memory.readPost(site, postId)), title: "Draft T", content: "Draft C" };
      },
    });
    const r = await proposeManaged(
      { db, reader: drafting, dailyActionLimit: 100 },
      args(ten.A, { key: "first" }),
    );
    expect(r).toMatchObject({ created: true, decision: expect.any(String) as string });
    expect(draftReads).toBe(1);
    const [row] = await queryRows<{
      api_key_id: string | null;
      hash: string;
      org: string;
      post: string;
      version: string;
      digest: string;
    }>(
      pgx.admin,
      sql`select api_key_id, snapshot_hash as hash, org_id::text as org, post_id as post,
                 draft_version as version, source_draft_digest as digest
            from actions where id = ${r.action_id}::uuid`,
    );
    expect(row?.api_key_id).toBeNull();
    expect(row?.org).toBe(ten.A.org);
    expect(row?.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(row?.post).toBe(r.post_id);
    expect(row?.version).toBe("2027-03-04T09:00:00");
    expect(row?.digest).toBe(cmsContentHash("Draft T", "Draft C"));
    expect(await actionsOf(ten.B)).toEqual(before);
    // The line printed holds ids, a decision and a flag only.
    const line = JSON.stringify(r);
    expect(Object.keys(r).sort()).toEqual(["action_id", "created", "decision", "post_id", "workflow_id"]); // prettier-ignore
    for (const s of [TITLE, CONTENT, "https://", "example"]) expect(line).not.toContain(s);
  });

  it("A's second site: the action and its post are that site's, not the first's", async () => {
    const r = await proposeManaged(
      { db, reader, dailyActionLimit: 100 },
      args(ten.A, { site: siteA2 }),
    );
    const [row] = await queryRows<{ site: string; post: string }>(
      pgx.admin,
      sql`select site_id::text as site, post_id as post from actions where id = ${r.action_id}::uuid`,
    );
    expect(row).toEqual({ site: siteA2, post: r.post_id });
    expect(Number(r.post_id)).toBeGreaterThanOrEqual(200);
  });

  it("replay: the same key gives the same ids and reads nothing; other content is a conflict", async () => {
    const a = args(ten.A);
    const first = await proposeManaged({ db, reader, dailyActionLimit: 100 }, a);
    const readsBefore = reads;
    const again = await proposeManaged({ db, reader, dailyActionLimit: 100 }, a);
    expect(again).toEqual({ ...first, created: false });
    expect(reads).toBe(readsBefore);
    const count = (await actionsOf(ten.A)).length;
    expect(
      await codeOf(
        proposeManaged({ db, reader, dailyActionLimit: 100 }, { ...a, content: "other" }),
      ),
    ).toBe("idempotency_conflict");
    expect((await actionsOf(ten.A)).length).toBe(count);
  });

  it("foreign or missing ids are not_found and write nothing in either tenant", async () => {
    const before = [await actionsOf(ten.A), await actionsOf(ten.B)];
    for (const over of [{ agent: ten.B.agent }, { site: ten.B.site }, { org: crypto.randomUUID() }])
      expect([
        over,
        await codeOf(proposeManaged({ db, reader, dailyActionLimit: 100 }, args(ten.A, over))),
      ]).toEqual([over, "not_found"]);
    expect([await actionsOf(ten.A), await actionsOf(ten.B)]).toEqual(before);
  });

  it("a kill switch on A refuses A's proposal and writes nothing; B still proposes", async () => {
    const set = (state: "on" | "off") =>
      withOrg(
        pgx.app,
        ten.A.org,
        (tx) =>
        tx.execute(sql`select id from set_kill_switch('org', null, ${state}, ${ten.A.user}::uuid, 'test')`), // prettier-ignore
      );
    await set("on");
    try {
      const count = (await actionsOf(ten.A)).length;
      expect(await codeOf(proposeManaged({ db, reader, dailyActionLimit: 100 }, args(ten.A)))).toBe(
        "kill_switch_active",
      );
      expect((await actionsOf(ten.A)).length).toBe(count);
      expect(
        (await proposeManaged({ db, reader, dailyActionLimit: 100 }, args(ten.B))).created,
      ).toBe(true);
    } finally {
      await set("off");
    }
  });

  it("a reader that throws is cms_unavailable, nothing is written, and no transaction is open during the read", async () => {
    const count = (await actionsOf(ten.A)).length;
    const [me] = await queryRows<{ who: string }>(db, sql`select session_user as who`);
    let openDuringRead = -1;
    const failing = (): CmsReader => ({
      readPost: async () => {
        const [r] = await queryRows<{ n: number }>(
          pgx.admin,
          sql`select count(*)::int as n from pg_stat_activity
               where usename = ${me?.who ?? ""} and state like 'idle in transaction%'
                 and datname = current_database()`,
        );
        openDuringRead = r?.n ?? -1;
        throw new Error("connection reset by https://a.example with password secret");
      },
    });
    const code = await codeOf(
      proposeManaged({ db, reader: failing, dailyActionLimit: 100 }, args(ten.A)),
    );
    expect(code).toBe("cms_unavailable");
    expect(openDuringRead).toBe(0);
    expect((await actionsOf(ten.A)).length).toBe(count);
  });

  it("arguments are checked before any connection; failures print one fixed line", () => {
    const good = [
      "--org", ten.A.org, "--agent", ten.A.agent, "--site", ten.A.site, "--key", "k1",
      "--title", TITLE, "--content-file", "/c.txt",
    ]; // prettier-ignore
    const file = () => CONTENT;
    expect(parseManagedArgs(good, file)).toMatchObject({ key: "k1", content: CONTENT, expiresInHours: 24 }); // prettier-ignore
    const replace = (flag: string, value: string) => {
      const a = [...good];
      a[a.indexOf(flag) + 1] = value;
      return a;
    };
    const bad = [
      replace("--org", "not-a-uuid"),
      replace("--agent", ten.A.agent.toUpperCase()),
      replace("--key", ""),
      replace("--key", "x".repeat(201)),
      replace("--key", "tab\there"),
      replace("--title", ""),
      replace("--title", "t".repeat(501)),
      [...good, "--expires-in-hours", "0"],
      [...good, "--expires-in-hours", "169"],
      [...good, "--expires-in-hours", "1.5"],
      [...good, "--org", ten.B.org],
      [...good, "--unknown", "x"],
      good.slice(0, -1),
    ];
    for (const a of bad) expect([a, failureCode(catching(() => parseManagedArgs(a, file)))]).toEqual([a, "invalid_arguments"]); // prettier-ignore
    expect(failureCode(catching(() => parseManagedArgs(good, () => "")))).toBe("invalid_arguments");
    expect(
      failureCode(
        catching(() =>
          parseManagedArgs(good, () => {
            throw new Error("ENOENT /c.txt");
          }),
        ),
      ),
    ).toBe("content_file_unreadable");
  });

  /** A command run with counted wiring; `connect` hands out the test's worker connection. */
  const command = async (
    argv: readonly string[],
    env: Record<string, string>,
    over: Partial<ManagedWiring> = {},
  ) => {
    const calls = { login: 0, connect: 0, end: 0 };
    const stdout: string[] = [];
    const stderr: string[] = [];
    const wiring: ManagedWiring = {
      readFile: () => CONTENT,
      login: async () => {
        calls.login++;
        return Promise.resolve(true);
      },
      connect: () => {
        calls.connect++;
        return {
          db,
          reader,
          end: async () => {
            calls.end++;
            return Promise.resolve();
          },
        };
      },
      ...over,
    };
    const code = await runManagedPropose(
      argv,
      env,
      { stdout: (l) => stdout.push(l), stderr: (l) => stderr.push(l) },
      wiring,
    );
    return { code, stdout, stderr, calls };
  };
  const argvOf = (t: Tenant, key: string) => [
    "--org", t.org, "--agent", t.agent, "--site", t.site, "--key", key,
    "--title", TITLE, "--content-file", "/c.txt",
  ]; // prettier-ignore
  const dev = { LEVYRAIL_ENV: "development", DATABASE_URL: "postgres://u:p@127.0.0.1:1/none" };

  it("the command: a bad argument or quota setting opens nothing and prints one fixed line", async () => {
    const bad = argvOf(ten.A, "c-bad");
    bad[1] = "x";
    const r = await command(bad, dev);
    expect([r.code, r.stdout, r.stderr]).toEqual([1, [], ["propose-managed failed: invalid_arguments"]]); // prettier-ignore
    expect(r.calls).toEqual({ login: 0, connect: 0, end: 0 });
    for (const q of ["", "-1", "1.5", "abc", "1000000"]) {
      const s = await command(argvOf(ten.A, "c-q"), { ...dev, LEVYRAIL_FREE_DAILY_ACTIONS: q });
      expect([q, s.code, s.stderr, s.calls.login]).toEqual([q, 1, ["propose-managed failed: ConfigError"], 0]); // prettier-ignore
    }
  });

  it("the command: a privileged login outside development is refused before the pool opens", async () => {
    const r = await command(
      argvOf(ten.A, "c-role"),
      { LEVYRAIL_ENV: "production", DATABASE_URL: process.env.DATABASE_URL ?? "" },
      { login: (u, m, s) => workerWiring.login(u, m, s) },
    );
    expect([r.code, r.stdout, r.stderr]).toEqual([1, [], ["propose-managed failed: RoleGuardError"]]); // prettier-ignore
    expect(r.calls.connect).toBe(0);
  });

  it("the command: success prints one JSON line of ids and closes the pool; the quota is the variable's", async () => {
    const before = (await actionsOf(ten.B)).length;
    const r = await command(argvOf(ten.B, "c-ok"), dev);
    expect([r.code, r.stderr, r.stdout.length]).toEqual([0, [], 1]);
    const line = JSON.parse(r.stdout[0] ?? "") as Record<string, unknown>;
    expect(Object.keys(line).sort()).toEqual(["action_id", "created", "decision", "post_id", "workflow_id"]); // prettier-ignore
    expect(line.created).toBe(true);
    expect(r.calls).toEqual({ login: 1, connect: 1, end: 1 });
    expect((await actionsOf(ten.B)).length).toBe(before + 1);
    // B has made actions today; a quota of 0 refuses the next one, and the pool is still closed.
    const q = await command(argvOf(ten.B, "c-zero"), { ...dev, LEVYRAIL_FREE_DAILY_ACTIONS: "0" });
    expect([q.code, q.stdout, q.stderr]).toEqual([1, [], ["propose-managed failed: quota_exceeded"]]); // prettier-ignore
    expect(q.calls.end).toBe(1);
    expect((await actionsOf(ten.B)).length).toBe(before + 1);
  });

  it("failure codes: a second open action on a post, and anything unknown, are fixed text", () => {
    const open = Object.assign(new Error("duplicate key"), { constraint: "actions_one_open_per_post" }); // prettier-ignore
    expect(failureCode(new Error("wrapped", { cause: open }))).toBe("action_already_open");
    expect(failureCode(new Error("https://a.example password=secret"))).toBe("error");
    expect(failureCode("a string")).toBe("error");
  });
});

function catching(f: () => unknown): unknown {
  try {
    f();
  } catch (e) {
    return e;
  }
  throw new Error("no error");
}
