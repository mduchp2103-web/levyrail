// REAL POSTGRES: migration 0187, the closed set of an endpoint's event types (ADR-028 §2.2, #2452
// part B). A BEFORE INSERT OR UPDATE OF event_types trigger refuses a type off the list, `*` and
// `webhook.ping` (23514); a row of the old shape stays readable, and the updates that never write
// its types (the switch of 0124, the automatic stop of 0136, an erasure) still go through. Two
// orgs, A and B, each with its own user and endpoints.
import { randomBytes } from "node:crypto";
import { WEBHOOK_EVENT_TYPES } from "@levyrail/contracts/api";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  kekFromBytes,
  registerWebhookEndpoint,
  setWebhookEndpointActive,
  withOrg,
} from "../src/index.js";
import { createOrg, createUser } from "./fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

const kek = kekFromBytes(randomBytes(32));

/** The SQLSTATE of a refused statement, from anywhere in Drizzle's cause chain. */
async function sqlState(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (err) {
    for (let e: unknown = err; e instanceof Error; e = e.cause) {
      const code = (e as { code?: unknown }).code;
      if (typeof code === "string") return code;
    }
    throw err;
  }
  throw new Error("expected the statement to be refused");
}

describePg("webhook endpoint event types: the closed set (0187, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const org = { A: "", B: "" };
  const user = { A: "", B: "" };
  let n = 0;

  const register = (o: "A" | "B", types: readonly string[]) =>
    withOrg(app, org[o], (tx) =>
      registerWebhookEndpoint(
        tx,
        kek,
        org[o],
        `https://hooks-${o}-${String((n += 1))}.example/h`,
        types,
        user[o],
      ),
    );
  const typesOf = async (id: string) =>
    (
      await queryRows<{ t: string[] }>(
        pgx.admin,
        sql`select event_types as t from webhook_endpoints where id = ${id}::uuid`,
      )
    )[0]?.t;
  /** An endpoint of the old shape: its types written with the triggers off, as before 0187. */
  const oldShape = async (id: string, types: string[]) =>
    pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(
        sql`update webhook_endpoints set event_types = ${`{${types.map((t) => `"${t}"`).join(",")}}`}::text[] where id = ${id}::uuid`,
      );
    });

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const o of ["A", "B"] as const) {
      org[o] = await createOrg(pgx.admin, o);
      user[o] = await createUser(pgx.admin, org[o]);
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("the list is WEBHOOK_EVENT_TYPES of the contracts, in the same order", async () => {
    const [r] = await queryRows<{ t: string[] }>(pgx.admin, sql`select webhook_event_types() as t`);
    expect(r?.t).toEqual([...WEBHOOK_EVENT_TYPES]);
  });

  it("each org registers any subset of the list; the rows keep exactly their types", async () => {
    const a = await register("A", [...WEBHOOK_EVENT_TYPES]);
    const b = await register("B", ["kill_switch.changed", "action.execution"]);
    expect(await typesOf(a.id)).toEqual([...WEBHOOK_EVENT_TYPES]);
    expect(await typesOf(b.id)).toEqual(["kill_switch.changed", "action.execution"]);
  });

  it("`*`, `webhook.ping`, an unknown type, a NULL element or a mix are refused with 23514, in either org", async () => {
    for (const o of ["A", "B"] as const)
      for (const types of [
        ["*"],
        ["webhook.ping"],
        ["com.levyrail.test"],
        ["action.execution", "payment.settled"],
        ["ACTION.EXECUTION"],
        ["action.execution "],
      ])
        expect(await sqlState(register(o, types))).toBe("23514");
    const [nul] = await queryRows<{ n: number }>(
      pgx.admin,
      sql`select count(*)::int as n from webhook_endpoints where org_id in (${org.A}::uuid, ${org.B}::uuid)
            and not (event_types <@ webhook_event_types())`,
    );
    expect(nul?.n).toBe(0);
    // a NULL element, through the table itself as the owner (the TS wrapper takes strings only)
    const e = await register("A", ["action.execution"]);
    expect(
      await sqlState(
        pgx.admin.execute(
          sql`update webhook_endpoints set event_types = array['action.execution', null]::text[]
               where id = ${e.id}::uuid`,
        ),
      ),
    ).toBe("23514");
  });

  it("writing the types of an existing row to one off the list is refused before any other guard", async () => {
    const e = await register("B", ["action.execution"]);
    expect(
      await sqlState(
        pgx.admin.execute(
          sql`update webhook_endpoints set event_types = '{*}' where id = ${e.id}::uuid`,
        ),
      ),
    ).toBe("23514");
    expect(await typesOf(e.id)).toEqual(["action.execution"]);
  });

  it("a row of the old shape stays readable and is switched off and on, while the other org is untouched", async () => {
    const a = await register("A", ["action.execution"]);
    const b = await register("B", ["action.execution"]);
    await oldShape(a.id, ["*"]);
    expect(await typesOf(a.id)).toEqual(["*"]);
    expect(
      await withOrg(app, org.A, (tx) => setWebhookEndpointActive(tx, a.id, user.A, false)),
    ).toBe(true);
    expect(
      await withOrg(app, org.A, (tx) => setWebhookEndpointActive(tx, a.id, user.A, true)),
    ).toBe(true);
    expect(await typesOf(a.id)).toEqual(["*"]);
    expect(await typesOf(b.id)).toEqual(["action.execution"]);
  });

  it("an erasure of an org with an endpoint of the old shape goes through, and the other org's endpoint is untouched", async () => {
    const extra = await createOrg(pgx.admin, "E");
    const extraUser = await createUser(pgx.admin, extra);
    const a = await withOrg(app, extra, (tx) =>
      registerWebhookEndpoint(
        tx,
        kek,
        extra,
        "https://hooks-erase.example/h",
        ["action.execution"],
        extraUser,
      ),
    );
    const b = await register("B", ["action.execution"]);
    await oldShape(a.id, ["*", "webhook.ping"]);
    // the org's one person, the owner who made the endpoint (a shared account is never erased)
    const [p] = await queryRows<{ person: string }>(
      pgx.admin,
      sql`select person_id as person from users where id = ${extraUser}::uuid`,
    );
    const person = p?.person ?? "";
    await pgx.admin.execute(
      sql`select * from set_account_lock(${extra}::uuid, 'on', 'ops', 'erasure')`,
    );
    await pgx.admin.execute(
      sql`select * from erase_account(${person}::uuid, 'operator one', 'customer request', false)`,
    );
    const [row] = await queryRows<{ url: string; active: boolean; t: string[] }>(
      pgx.admin,
      sql`select url, active, event_types as t from webhook_endpoints where id = ${a.id}::uuid`,
    );
    expect(row?.url).toBe(`https://erased.invalid/${a.id}`);
    expect(row?.active).toBe(false);
    expect(row?.t).toEqual(["*", "webhook.ping"]);
    const [other] = await queryRows<{ url: string; active: boolean }>(
      pgx.admin,
      sql`select url, active from webhook_endpoints where id = ${b.id}::uuid`,
    );
    expect(other?.url.startsWith("https://hooks-B-")).toBe(true);
    expect(other?.active).toBe(true);
  });

  it("no role may call the list function; the trigger runs for everyone", async () => {
    const rows = await queryRows<{ role: string; run: boolean }>(
      pgx.admin,
      sql`select r.rolname::text as role, has_function_privilege(r.oid, 'webhook_event_types()', 'EXECUTE') as run
            from pg_roles r
           where r.rolname in ('levyrail_app', 'levyrail_auth', 'levyrail_ops', 'levyrail_worker')`,
    );
    expect(rows).toHaveLength(4);
    expect(rows.filter((r) => r.run)).toEqual([]);
  });
});
