// REAL POSTGRES: `listOwnedActions` (api-spec §4.8) under role levyrail_app. Two tenants, each
// with its own site, a real USD budget, a user and two agents; the first agent has a real and a
// sandbox key, the second a real key.
import { createRegistry, customAdapter, httpRequestAdapter } from "@levyrail/actions-core";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  ActionCursorError,
  type ActionListFilters,
  type Db,
  type RoutePrincipal,
  actionAgents,
  apiKeys,
  listOwnedActions,
  proposeGenericAction,
  withOrg,
} from "../src/index.js";
import { hex } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type DelegatedTenant, delegatedTenant } from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

const HOUR = 3_600_000;
type K = "A" | "B";
type Who = "real" | "sandbox" | "other";
interface World extends DelegatedTenant {
  key: Record<Who, string>;
  otherAgent: string;
  /** Action ids in the order they were proposed. */
  made: Record<Who, string[]>;
}

describePg("listOwnedActions (api-spec §4.8, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<K, World>;

  const principal = (k: K, who: Who | "person"): RoutePrincipal =>
    who === "person"
      ? { orgId: ten[k].org, userId: ten[k].user }
      : {
          orgId: ten[k].org,
          agentId: who === "other" ? ten[k].otherAgent : ten[k].agent,
          ...(who === "sandbox" ? { sandbox: true } : {}),
        };
  const propose = async (k: K, who: Who, type = "http.request") => {
    const p = principal(k, who);
    const out = await withOrg(app, ten[k].org, (tx) =>
      proposeGenericAction(
        tx,
        {
          orgId: p.orgId,
          agentId: p.agentId ?? "",
          ...(who === "sandbox" ? { sandbox: true } : {}),
        },
        {
          idempotencyKey: `l-${String(ten[k].made[who].length)}-${type}`,
          type,
          payload:
            type === "http.request"
              ? { method: "POST", url: "https://api.example.com/v1/orders", summary: "o" }
              : { text: "hello" },
          estimate: { amount_micros: "10", currency: "USD" },
          expiresAt: new Date(Math.floor(Date.now() / 1000) * 1000 + HOUR),
          maxExpiresAt: new Date(Date.now() + 24 * HOUR),
          registry: createRegistry([httpRequestAdapter, customAdapter]),
          refuseUnderKillSwitch: true,
          apiKeyId: ten[k].key[who],
          ...(who === "sandbox" ? { sandboxBudgetLimitMicros: 1_000_000n } : {}),
        },
        new Date(),
      ),
    );
    ten[k].made[who].push(out.actionId);
    return out.actionId;
  };
  /** Every page of a list, as ids, with the page sizes seen. */
  const all = async (
    k: K,
    who: Who | "person",
    limit: number,
    filters: ActionListFilters = {},
    first?: string,
  ) => {
    const ids: string[] = [];
    const sizes: number[] = [];
    let cursor = first;
    for (let guard = 0; guard < 50; guard++) {
      const page = await withOrg(app, ten[k].org, (tx) =>
        listOwnedActions(tx, principal(k, who), {
          limit,
          filters,
          ...(cursor === undefined ? {} : { cursor }),
        }),
      );
      ids.push(...page.rows.map((r) => r.id));
      sizes.push(page.rows.length);
      if (page.nextCursor === null) return { ids, sizes };
      cursor = page.nextCursor;
    }
    throw new Error("the list did not end");
  };
  /** The ids the database holds for a scope, newest first, ties by id: the expected order. */
  const stored = async (k: K, where: ReturnType<typeof sql>) =>
    (
      await queryRows<{ id: string }>(
        pgx.admin,
        sql`select id from actions where org_id = ${ten[k].org}::uuid and ${where}
            order by created_at desc, id desc`,
      )
    ).map((r) => r.id);

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const) {
      const t = await delegatedTenant(pgx, `Al${k}`, 1_000_000n);
      const [other] = await pgx.admin
        .insert(actionAgents)
        .values({ orgId: t.org, name: "second" })
        .returning({ id: actionAgents.id });
      const keyOf = async (tag: string, agentId: string, sandbox: boolean) => {
        const [row] = await pgx.admin
          .insert(apiKeys)
          .values({
            orgId: t.org,
            prefix: `lr_test_al${tag}0000${k.toLowerCase()}`,
            secretHash: hex(`al:${tag}:${k}`),
            scopes: ["actions:write"],
            agentId,
            sandbox,
          })
          .returning({ id: apiKeys.id });
        return row?.id ?? "";
      };
      const otherAgent = other?.id ?? "";
      ten[k] = {
        ...t,
        otherAgent,
        key: {
          real: t.keys[0],
          sandbox: await keyOf("s", t.agent, true),
          other: await keyOf("o", otherAgent, false),
        },
        made: { real: [], sandbox: [], other: [] },
      };
      // Eight real (two of them custom), three sandbox and two of the second agent, interleaved.
      for (const who of ["real", "sandbox", "real", "other", "real", "sandbox"] as const)
        await propose(k, who);
      for (const who of ["real", "real", "other", "sandbox", "real"] as const)
        await propose(k, who);
      await propose(k, "real", "custom.send_note");
      await propose(k, "real", "custom.send_note");
    }
    // Ties: every action of A's first agent was created at the same instant, so only the id orders them.
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(
        sql`update actions set created_at = '2026-01-02 03:04:05.123456+00'
            where org_id = ${ten.A.org}::uuid and agent_id = ${ten.A.agent}::uuid`,
      );
    });
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("an agent key lists its own agent's actions of its own kind; a person the org's, both kinds; nothing of the other tenant", async () => {
    for (const k of ["A", "B"] as const) {
      const t = ten[k];
      const own = (who: Who) => [...t.made[who]].sort();
      expect((await all(k, "real", 100)).ids.sort()).toEqual(own("real"));
      expect((await all(k, "sandbox", 100)).ids.sort()).toEqual(own("sandbox"));
      expect((await all(k, "other", 100)).ids.sort()).toEqual(own("other"));
      expect((await all(k, "person", 100)).ids.sort()).toEqual(
        [...t.made.real, ...t.made.sandbox, ...t.made.other].sort(),
      );
      expect(t.made.real).toHaveLength(8);
      expect(t.made.sandbox).toHaveLength(3);
    }
    const ofA = new Set([...ten.A.made.real, ...ten.A.made.sandbox, ...ten.A.made.other]);
    for (const who of ["real", "sandbox", "other", "person"] as const)
      for (const id of (await all("B", who, 3)).ids) expect(ofA.has(id)).toBe(false);
  });

  it("pages are newest first with ties by id, never overlap or skip, and end with a null cursor", async () => {
    for (const k of ["A", "B"] as const) {
      const want = await stored(k, sql`true`);
      for (const limit of [1, 4, 5, 13, 100]) {
        const got = await all(k, "person", limit);
        expect(got.ids).toEqual(want);
        // Every page but the last is full; a page count that divides evenly ends without an empty page.
        expect(got.sizes).toEqual(
          Array.from({ length: Math.ceil(want.length / limit) }, (_x, i) =>
            Math.min(limit, want.length - i * limit),
          ),
        );
      }
      const real = await stored(k, sql`agent_id = ${ten[k].agent}::uuid and not sandbox`);
      expect((await all(k, "real", 2)).ids).toEqual(real);
    }
  });

  it("each filter narrows the list, and filters combine", async () => {
    const k = "A";
    const custom = await stored(k, sql`type = 'custom.send_note'`);
    expect(custom).toHaveLength(2);
    expect((await all(k, "person", 1, { type: "custom.send_note" })).ids).toEqual(custom);
    for (const [filters, where] of [
      [{ authorizationStatus: "PENDING" }, sql`authorization_status = 'PENDING'`],
      [{ authorizationStatus: "APPROVED" }, sql`authorization_status = 'APPROVED'`],
      [{ executionStatus: "NOT_STARTED" }, sql`execution_status = 'NOT_STARTED'`],
      [{ executionStatus: "SUCCEEDED" }, sql`execution_status = 'SUCCEEDED'`],
      [{ verificationStatus: "NOT_CHECKED" }, sql`verification_status = 'NOT_CHECKED'`],
      [{ executionMode: "delegated" }, sql`execution_mode = 'delegated'`],
      [{ executionMode: "managed" }, sql`execution_mode = 'managed'`],
      [
        { type: "http.request", executionMode: "delegated", authorizationStatus: "PENDING" },
        sql`type = 'http.request' and execution_mode = 'delegated' and authorization_status = 'PENDING'`,
      ],
    ] as const)
      expect((await all(k, "person", 3, filters)).ids, JSON.stringify(filters)).toEqual(
        await stored(k, where),
      );
    // A filter never widens the scope: the sandbox key still sees sandbox actions only.
    expect((await all(k, "sandbox", 2, { type: "http.request" })).ids.sort()).toEqual(
      [...ten.A.made.sandbox].sort(),
    );
  });

  it("a cursor of another tenant or kind only positions the read inside the caller's own rows", async () => {
    const page = (k: K, who: Who | "person") =>
      withOrg(app, ten[k].org, (tx) => listOwnedActions(tx, principal(k, who), { limit: 1 }));
    const ofA = new Set([...ten.A.made.real, ...ten.A.made.sandbox, ...ten.A.made.other]);
    const fromPerson = (await page("A", "person")).nextCursor ?? "";
    const fromReal = (await page("A", "real")).nextCursor ?? "";
    expect(fromPerson).toMatch(/^[A-Za-z0-9_-]{1,512}$/);
    // B with A's cursor: B's own rows only.
    for (const who of ["real", "sandbox", "person"] as const) {
      const got = await all("B", who, 2, {}, fromPerson);
      for (const id of got.ids) expect(ofA.has(id)).toBe(false);
    }
    // A's sandbox key with a cursor written for A's real key or A's person: sandbox rows only.
    for (const cursor of [fromPerson, fromReal]) {
      const got = await all("A", "sandbox", 2, {}, cursor);
      for (const id of got.ids) expect(ten.A.made.sandbox).toContain(id);
    }
  });

  it("a well-formed cursor that points outside the caller's rows gives the caller's own rows or none, never an error", async () => {
    const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
    const foreign = ten.B.made.real[0] ?? "";
    const unknown = "00000000-0000-4000-8000-00000000dead";
    for (const id of [foreign, unknown]) {
      // Far in the future: everything the caller has comes after it, whatever the id is.
      const future = await all("A", "person", 5, {}, b64(["9999-01-01 00:00:00+00", id]));
      expect(future.ids).toEqual(await stored("A", sql`true`));
      // Far in the past: an empty last page.
      const past = await all("A", "person", 5, {}, b64(["1999-01-01 00:00:00+00", id]));
      expect(past).toEqual({ ids: [], sizes: [0] });
    }
    // At the tie itself, an existing foreign id and a missing one position alike: by value only.
    const tie = "2026-01-02 03:04:05.123456+00";
    const at = async (id: string) => (await all("A", "real", 3, {}, b64([tie, id]))).ids;
    const below = (id: string) =>
      [...ten.A.made.real]
        .filter((x) => x < id)
        .sort()
        .reverse();
    expect(await at(foreign)).toEqual(below(foreign));
    expect(await at(unknown)).toEqual(below(unknown));
  });

  it("refuses a cursor it did not write and a limit outside 1 to 100, before any read", async () => {
    const list = (limit: number, cursor?: string) =>
      withOrg(app, ten.A.org, (tx) =>
        listOwnedActions(tx, principal("A", "person"), {
          limit,
          ...(cursor === undefined ? {} : { cursor }),
        }),
      );
    const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
    for (const cursor of [
      "x",
      b64({}),
      b64(["2026-01-02 03:04:05+00"]),
      b64(["2026-01-02 03:04:05+00", "not-a-uuid"]),
      b64(["now(); drop table actions", ten.A.made.real[0]]),
      b64(["2026-01-02T03:04:05Z", ten.A.made.real[0]]),
      b64([1, 2]),
      // The right shape with a value that is no moment: Postgres would refuse it mid-transaction.
      b64(["2026-13-45 99:00:00+00", ten.A.made.real[0]]),
      b64(["2026-02-30 10:00:00+00", ten.A.made.real[0]]),
      b64(["2026-01-02 24:00:00+00", ten.A.made.real[0]]),
      b64(["2026-01-02 03:04:60+00", ten.A.made.real[0]]),
      b64(["0000-01-01 00:00:00+00", ten.A.made.real[0]]),
    ])
      await expect(list(5, cursor), cursor).rejects.toBeInstanceOf(ActionCursorError);
    for (const limit of [0, -1, 101, 1.5, Number.NaN])
      await expect(list(limit)).rejects.toBeInstanceOf(RangeError);
    expect((await list(100)).rows).toHaveLength(13);
  });

  it("an agency's person lists the agency's own actions, not those of its client org that RLS lets it see", async () => {
    const agency = await createOrg(pgx.admin, "AlAgency", "platform");
    await pgx.admin.execute(
      sql`update organizations set parent_org_id = ${agency}::uuid where id = ${ten.A.org}::uuid`,
    );
    const seen = await withOrg(app, agency, async (tx) => ({
      // RLS alone shows the agency its client's rows: the list must not rely on it.
      visible: (await queryRows<{ n: string }>(tx, sql`select count(*)::text as n from actions`))[0]
        ?.n,
      listed: (
        await listOwnedActions(tx, { orgId: agency, userId: ten.A.user }, { limit: 100 })
      ).rows.map((r) => r.id),
    }));
    expect(seen).toEqual({ visible: "13", listed: [] });
  });
});
