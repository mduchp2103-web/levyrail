// REAL POSTGRES: the managed proposal script (LEV-005, docs/lev-005/spec-managed-propose-script.md
// §4). Tenants A and B, a site each, the worker's runtime role, an in-memory CMS behind the reader
// interface. The script's core takes the database and the reader; the command around it is
// checked for its arguments and its output.
import type { CmsReader } from "@levyrail/contracts";
import { type Db, withOrg } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type ManagedArgs,
  failureCode,
  parseManagedArgs,
  proposeManaged,
  runManagedPropose,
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
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("a proposal for A: one line of ids, one action in A with no API key, B unchanged", async () => {
    const before = await actionsOf(ten.B);
    const r = await proposeManaged({ db, reader }, args(ten.A, { key: "first" }));
    expect(r).toMatchObject({ created: true, decision: expect.any(String) as string });
    const [row] = await queryRows<{ api_key_id: string | null; hash: string; org: string }>(
      pgx.admin,
      sql`select api_key_id, snapshot_hash as hash, org_id::text as org from actions where id = ${r.action_id}::uuid`,
    );
    expect(row?.api_key_id).toBeNull();
    expect(row?.org).toBe(ten.A.org);
    expect(row?.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(await actionsOf(ten.B)).toEqual(before);
    // The line printed holds ids, a decision and a flag only.
    const line = JSON.stringify(r);
    expect(Object.keys(r).sort()).toEqual(["action_id", "created", "decision", "post_id", "workflow_id"]); // prettier-ignore
    for (const s of [TITLE, CONTENT, "https://", "example"]) expect(line).not.toContain(s);
  });

  it("replay: the same key gives the same ids and reads nothing; other content is a conflict", async () => {
    const a = args(ten.A);
    const first = await proposeManaged({ db, reader }, a);
    const readsBefore = reads;
    const again = await proposeManaged({ db, reader }, a);
    expect(again).toEqual({ ...first, created: false });
    expect(reads).toBe(readsBefore);
    const count = (await actionsOf(ten.A)).length;
    expect(await codeOf(proposeManaged({ db, reader }, { ...a, content: "other" }))).toBe(
      "idempotency_conflict",
    );
    expect((await actionsOf(ten.A)).length).toBe(count);
  });

  it("foreign or missing ids are not_found and write nothing in either tenant", async () => {
    const before = [await actionsOf(ten.A), await actionsOf(ten.B)];
    for (const over of [{ agent: ten.B.agent }, { site: ten.B.site }, { org: crypto.randomUUID() }])
      expect([over, await codeOf(proposeManaged({ db, reader }, args(ten.A, over)))]).toEqual([
        over,
        "not_found",
      ]);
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
      expect(await codeOf(proposeManaged({ db, reader }, args(ten.A)))).toBe("kill_switch_active");
      expect((await actionsOf(ten.A)).length).toBe(count);
      expect((await proposeManaged({ db, reader }, args(ten.B))).created).toBe(true);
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
               where usename = ${me?.who ?? ""} and state like 'idle in transaction%'`,
        );
        openDuringRead = r?.n ?? -1;
        throw new Error("connection reset by https://a.example with password secret");
      },
    });
    const code = await codeOf(proposeManaged({ db, reader: failing }, args(ten.A)));
    expect(code).toBe("cms_unavailable");
    expect(openDuringRead).toBe(0);
    expect((await actionsOf(ten.A)).length).toBe(count);
  });

  it("arguments are checked before any connection; failures print one fixed line", async () => {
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
    // The command: a bad argument fails before it connects (the database here does not exist).
    const lines: string[] = [];
    const io = { stdout: (l: string) => lines.push(l), stderr: (l: string) => lines.push(l) };
    const env = { LEVYRAIL_ENV: "development", DATABASE_URL: "postgres://u:p@127.0.0.1:1/none" };
    const started = Date.now();
    expect(await runManagedPropose(replace("--org", "x"), env, io)).toBe(1);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(lines).toEqual(["propose-managed failed: invalid_arguments"]);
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
