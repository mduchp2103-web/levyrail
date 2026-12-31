// REAL POSTGRES: the three routes of ADR-004d (docs/api-spec-v1.md §4.4a) under role levyrail_app. Two
// tenants, each with two agents' keys. A person with the role `owner` sees the budget blocks and the held
// costs, settles one and clears another; everybody else is refused and nothing changes.
import { randomUUID } from "node:crypto";
import {
  ClearBudgetBlockResponse,
  OpenBudget,
  SettleHeldCostResponse,
} from "@levyrail/contracts/api";
import {
  actions,
  costReservations,
  createApiKey,
  modelOperations,
  startCall,
  withOrg,
} from "@levyrail/db";
import { sql } from "drizzle-orm";
import type { PgTransactionConfig } from "drizzle-orm/pg-core";
import { afterAll, beforeAll, expect, it } from "vitest";
import { T0, hex } from "../../../packages/db/test/action-fixtures.js";
import {
  type DelegatedTenant,
  delegatedTenant,
} from "../../../packages/db/test/delegated-fixtures.js";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import {
  SESSION_COOKIE,
  csrfToken,
  newSessionSecret,
  sealSession,
} from "../src/auth/session-cookie.js";
import { createApp } from "../src/index.js";
import { PEPPER } from "./actions-harness.js";
import { awaitSafeWindow } from "./auth/window-guard.js";

const SECRET = "s".repeat(40);
const OPEN = "/v1/budget/open";
const NOTE = "Read on the provider's invoice.";
type K = "A" | "B";

interface Person {
  cookie: string;
  csrf: string;
  user: string;
  org: string;
}

describePg("what waits for an owner in the budget (§4.4a, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: ReturnType<typeof createApp>;
  const ten = {} as Record<K, DelegatedTenant>;
  const owner = {} as Record<K, Person>;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: SECRET },
    });
    for (const k of ["A", "B"] as const) {
      ten[k] = await delegatedTenant(pgx, k, 1_000_000n);
      owner[k] = await signIn(ten[k], "owner");
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  const signIn = async (t: DelegatedTenant, role: string): Promise<Person> => {
    const [user, personId, id] = [randomUUID(), randomUUID(), randomUUID()];
    const { secret, secretHash } = newSessionSecret();
    await pgx.admin.execute(
      sql`insert into people (id, email) values (${personId}::uuid, ${`w-${id.slice(0, 8)}@example.com`})`,
    );
    await pgx.admin.execute(
      sql`insert into users (id, org_id, display_name, person_id, role) values (${user}::uuid, ${t.org}::uuid, ${role}, ${personId}::uuid, ${role})`,
    );
    await pgx.admin.execute(sql`
      insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
      select ${id}::uuid, ${t.org}::uuid, ${user}::uuid, ${personId}::uuid, ${secretHash}, ${"0".repeat(64)},
             x.c, x.c + interval '8 hours' from (select clock_timestamp() as c) x`);
    return {
      cookie: `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}`,
      csrf: csrfToken(SECRET, id),
      user,
      org: t.org,
    };
  };
  const call = (p: Person, method: string, path: string, body?: unknown, on = app) =>
    on.request(path, {
      method,
      headers: {
        Cookie: p.cookie,
        "X-CSRF-Token": p.csrf,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const code = async (r: Response) => ((await r.json()) as { code: string }).code;
  const settle = (p: Person, op: string, decision: string, note = NOTE) =>
    call(p, "POST", `/v1/budget/held/${op}/settle`, { decision, note });
  const clear = (p: Person, block: string, note = NOTE) =>
    call(p, "POST", `/v1/budget/blocks/${block}/clear`, { note });
  const open = async (p: Person, query = "") => {
    const r = await call(p, "GET", `${OPEN}${query}`);
    expect(r.status).toBe(200);
    expect(r.headers.get("Cache-Control")).toBe("no-store");
    return OpenBudget.parse(await r.json());
  };
  /** A held action of the tenant: its call started and nothing was reported. */
  const held = (k: K, cap: bigint, started = true) =>
    withOrg(pgx.app, ten[k].org, async (tx) => {
      const key = `open${String(++n)}`;
      const [a] = await tx
        .insert(actions)
        .values({
          orgId: ten[k].org,
          type: "http.request",
          agentId: ten[k].agent,
          idempotencyKey: key,
          fingerprint: hex(key),
          targetKind: "generic",
          executionMode: "delegated",
          snapshotSchema: "levyrail.action.v1",
          snapshotHash: hex(`snap:${key}`),
          expiresAt: new Date(T0.getTime() + 3_600_000),
        })
        .returning();
      const [op] = await tx
        .insert(modelOperations)
        .values({
          orgId: ten[k].org,
          kind: "action",
          actionId: a?.id ?? "",
          currency: "USD",
          costCapMicros: cap,
        })
        .returning();
      await tx.insert(costReservations).values({
        orgId: ten[k].org,
        budgetId: ten[k].budget,
        operationId: op?.id ?? "",
        amountMicros: cap,
        expiresAt: new Date(Date.now() + 3_600_000),
      });
      if (started) await startCall(tx, op?.id ?? "");
      return { op: op?.id ?? "", action: a?.id ?? "" };
    });
  /** The report of an action, as report_execution_result gives it to the cost axis. */
  const report = (k: K, op: string, amount: string) =>
    withOrg(pgx.admin, ten[k].org, (tx) =>
      tx.execute(
        sql`select * from record_reported_usage(${op}::uuid, ${JSON.stringify([
          { provider: "acme-llm", provider_request_id: `r${String(++n)}`, amount_micros: amount },
        ])}::jsonb)`,
      ),
    );
  const written = async () =>
    JSON.stringify(
      await queryRows(
        pgx.admin,
        sql`select (select count(*) from cost_events) as c, (select count(*) from cost_entries) as e,
                   (select count(*) from budget_events) as b`,
      ),
    );

  it("an owner sees the held cost, settles it, and gets the stored answer again; another decision is 409", async () => {
    const h = await held("A", 700n);
    expect(await open(owner.A)).toMatchObject({
      blocks: [],
      held: [
        {
          operation_id: h.op,
          action_id: h.action,
          action_type: "http.request",
          currency: "USD",
          sandbox: false,
          held_micros: "700",
          metered: null,
          reason: "no_cost_reported",
        },
      ],
      next_cursor: null,
    });
    expect(await open(owner.B)).toEqual({ blocks: [], held: [], next_cursor: null });
    const r = await settle(owner.A, h.op, "charged_at_cap");
    expect(r.status).toBe(200);
    const first = SettleHeldCostResponse.parse(await r.json());
    expect(first).toMatchObject({
      operation_id: h.op,
      decision: "charged_at_cap",
      cost_status: "metered",
      note: NOTE,
      decided_by_user_id: owner.A.user,
    });
    const before = await written();
    const again = await settle(owner.A, h.op.toUpperCase(), "charged_at_cap", "another note");
    expect([again.status, await again.json()]).toEqual([200, first]);
    const other = await settle(owner.A, h.op, "not_charged");
    expect([other.status, await code(other)]).toEqual([409, "cost_already_settled"]);
    expect(await written()).toBe(before);
    expect((await open(owner.A)).held).toEqual([]);

    const free = await held("A", 5n);
    expect(await (await settle(owner.A, free.op, "not_charged")).json()).toMatchObject({
      decision: "not_charged",
      cost_status: "released",
    });
  });

  it("a report that came first is 409 for either decision; an open execution is 409 execution_open", async () => {
    const h = await held("A", 700n);
    await report("A", h.op, "30");
    for (const d of ["not_charged", "charged_at_cap"]) {
      const r = await settle(owner.A, h.op, d);
      expect([r.status, await code(r)]).toEqual([409, "cost_already_settled"]);
    }
    const waiting = await held("A", 700n, false);
    const early = await settle(owner.A, waiting.op, "not_charged");
    expect([early.status, await code(early)]).toEqual([409, "execution_open"]);
    const running = await held("A", 700n);
    const status = (s: string) =>
      pgx.admin.transaction(async (tx) => {
        await tx.execute(sql`set local session_replication_role = replica`);
        await tx.execute(
          sql`update actions set execution_status = ${s} where id = ${running.action}::uuid`,
        );
      });
    await status("DISPATCHING");
    expect((await open(owner.A)).held).toEqual([]);
    const r = await settle(owner.A, running.op, "not_charged");
    expect([r.status, await code(r)]).toEqual([409, "execution_open"]);
    await status("UNKNOWN");
    expect((await settle(owner.A, running.op, "not_charged")).status).toBe(200);
  });

  it("two overages are two blocks; the budget opens with the second clearing; a repeat is the stored one", async () => {
    const [x, y] = [await held("A", 10n), await held("A", 10n)];
    await report("A", x.op, "11");
    await report("A", y.op, "11");
    const { blocks } = await open(owner.A);
    expect(blocks.map((b) => [b.operation_id, b.action_id, b.reason])).toEqual([
      [x.op, x.action, "overage"],
      [y.op, y.action, "overage"],
    ]);
    const r = await clear(owner.A, blocks[0]?.block_id ?? "");
    expect(r.status).toBe(200);
    const first = ClearBudgetBlockResponse.parse(await r.json());
    expect(first).toMatchObject({
      note: NOTE,
      cleared_by_user_id: owner.A.user,
      budget_open: false,
    });
    const again = await clear(owner.A, blocks[0]?.block_id ?? "", "again");
    expect([again.status, await again.json()]).toEqual([200, first]);
    expect(await (await clear(owner.A, blocks[1]?.block_id ?? "")).json()).toMatchObject({
      budget_open: true,
    });
    expect((await open(owner.A)).blocks).toEqual([]);
    expect(await (await call(owner.A, "GET", "/v1/budget?currency=USD")).json()).toMatchObject({
      blocked: false,
    });
  });

  it("only an owner of the org: an admin, another org's owner, a key, no CSRF header and a bad body change nothing", async () => {
    const h = await held("A", 10n);
    const over = await held("A", 10n);
    await report("A", over.op, "11");
    const block = (await open(owner.A)).blocks[0]?.block_id ?? "";
    const before = await written();
    for (const role of ["admin", "approver", "viewer"]) {
      const p = await signIn(ten.A, role);
      for (const r of [
        await call(p, "GET", OPEN),
        await settle(p, h.op, "not_charged"),
        await clear(p, block),
      ]) {
        expect(r.status).toBe(403);
        expect(await r.json()).toMatchObject({ code: "insufficient_role", required_role: "owner" });
      }
    }
    for (const r of [
      await settle(owner.B, h.op, "not_charged"),
      await clear(owner.B, block),
      await settle(owner.A, randomUUID(), "not_charged"),
      await clear(owner.A, randomUUID()),
      await settle(owner.A, "x", "not_charged"),
      await clear(owner.A, "x"),
    ])
      expect([r.status, await code(r)]).toEqual([404, "not_found"]);
    const noCsrf = { ...owner.A, csrf: "" };
    for (const r of [await settle(noCsrf, h.op, "not_charged"), await clear(noCsrf, block)])
      expect([r.status, await code(r)]).toEqual([403, "csrf_failed"]);
    const keyed = (path: string, method: string) =>
      app.request(path, {
        method,
        headers: {
          Authorization: "Bearer lr_test_aaaaaaaa_nope",
          "Content-Type": "application/json",
        },
        ...(method === "GET"
          ? {}
          : { body: JSON.stringify({ decision: "not_charged", note: NOTE }) }),
      });
    expect((await keyed(OPEN, "GET")).status).toBe(401);
    expect((await keyed(`/v1/budget/held/${h.op}/settle`, "POST")).status).toBe(401);
    for (const r of [
      await settle(owner.A, h.op, "charged"),
      await settle(owner.A, h.op, "not_charged", " \u00a0 "),
      await clear(owner.A, block, ""),
      await call(owner.A, "POST", `/v1/budget/held/${h.op}/settle`, {
        decision: "not_charged",
        note: NOTE,
        org_id: ten.B.org,
      }),
    ])
      expect([r.status, await code(r)]).toEqual([400, "validation_failed"]);
    expect(await written()).toBe(before);
    expect((await clear(owner.A, block)).status).toBe(200);
    expect((await settle(owner.A, h.op, "not_charged")).status).toBe(200);
  });

  it("a real key of the org is refused, an agent's and an owner's own; nothing is written", async () => {
    const h = await held("A", 10n);
    const before = await written();
    const agent = await createApiKey(pgx.admin, ten.A.org, ["actions:write", "receipts:read"], {
      pepper: PEPPER,
      agentId: ten.A.agent,
    });
    const human = await createApiKey(pgx.admin, ten.A.org, ["approvals:decide"], {
      pepper: PEPPER,
      userId: owner.A.user,
    });
    for (const [key, want] of [
      [agent.key, "wrong_principal_kind"],
      [human.key, "session_required"],
    ] as const)
      for (const [method, path, body] of [
        ["GET", OPEN, undefined],
        ["POST", `/v1/budget/held/${h.op}/settle`, { decision: "not_charged", note: NOTE }],
        ["POST", `/v1/budget/blocks/${randomUUID()}/clear`, { note: NOTE }],
      ] as const) {
        const r = await app.request(path, {
          method,
          headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        expect([r.status, await code(r)]).toEqual([403, want]);
      }
    expect(await written()).toBe(before);
    expect((await settle(owner.A, h.op, "not_charged")).status).toBe(200);
  });

  it("the owner of a sibling client, and of the account above, reach nothing of a client (rule 16)", async () => {
    const h = await held("A", 10n);
    const over = await held("A", 10n);
    await report("A", over.op, "11");
    const block = (await open(owner.A)).blocks[0]?.block_id ?? "";
    // A and B become two clients of one account, and the account has an owner of its own.
    const account = randomUUID();
    await pgx.admin.execute(
      sql`insert into organizations (id, name, kind) values (${account}::uuid, 'Agency', 'platform')`,
    );
    await pgx.admin.execute(
      sql`update organizations set parent_org_id = ${account}::uuid
           where id in (${ten.A.org}::uuid, ${ten.B.org}::uuid)`,
    );
    const above = await signIn({ ...ten.A, org: account }, "owner");
    const before = await written();
    for (const p of [owner.B, above]) {
      expect(await open(p)).toMatchObject({ blocks: [], held: [] });
      for (const r of [await settle(p, h.op, "not_charged"), await clear(p, block)])
        expect([r.status, await code(r)]).toEqual([404, "not_found"]);
    }
    expect(await written()).toBe(before);
    expect((await clear(owner.A, block)).status).toBe(200);
    expect((await settle(owner.A, h.op, "not_charged")).status).toBe(200);
  });

  it("the held costs come in pages, oldest first; a bad limit or cursor is 400", async () => {
    const made: string[] = [];
    for (let i = 0; i < 5; i++) made.push((await held("B", 10n)).op);
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: OpenBudget = await open(
        owner.B,
        `?limit=2${cursor === null ? "" : `&cursor=${cursor}`}`,
      );
      seen.push(...page.held.map((h) => h.operation_id));
      cursor = page.next_cursor;
    } while (cursor !== null);
    expect(seen).toEqual(made);
    const forged = (at: string) =>
      `?cursor=${Buffer.from(JSON.stringify([at, randomUUID()])).toString("base64url")}`;
    for (const q of [
      "?limit=0",
      "?limit=101",
      "?cursor=eA",
      "?limit=1&limit=2",
      "?org=1",
      forged("2026-99-99T99:99:99.999999Z"),
      forged("2026-02-31T00:00:00.000000Z"),
      forged("2026-02-28T24:00:00.000000Z"),
      forged("0000-01-01T00:00:00.000000Z"),
    ])
      expect((await call(owner.B, "GET", `${OPEN}${q}`)).status).toBe(400);
  });

  it("a lock that is not free in time is 503 with Retry-After for both decisions; nothing is written", async () => {
    const [h, over] = [await held("B", 10n), await held("B", 10n)];
    await report("B", over.op, "25");
    const block = (await open(owner.B)).blocks[0]?.block_id ?? "";
    const before = await written();
    // The app's transactions give up on a lock after 200 ms (in production, after the pool's limit).
    const db = new Proxy(pgx.app, {
      get: (t, p) =>
        p === "transaction"
          ? (body: Parameters<typeof t.transaction>[0], config?: PgTransactionConfig) =>
              t.transaction(async (tx) => {
                await tx.execute(sql`set local lock_timeout = '200ms'`);
                return body(tx);
              }, config)
          : (Reflect.get(t, p, t) as unknown),
    });
    const hurried = createApp({
      db,
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: SECRET },
    });
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`select 1 from budgets where id = ${ten.B.budget}::uuid for update`);
      for (const [path, body] of [
        [`held/${h.op}/settle`, { decision: "not_charged", note: NOTE }],
        [`blocks/${block}/clear`, { note: NOTE }],
      ] as const) {
        const r = await call(owner.B, "POST", `/v1/budget/${path}`, body, hurried);
        expect([r.status, r.headers.get("Retry-After"), await code(r)], path).toEqual([
          503,
          "1",
          "service_unavailable",
        ]);
      }
    });
    expect(await written()).toBe(before);
    expect((await clear(owner.B, block)).status).toBe(200);
  });

  it("each route counts the session's limit once: the third call is 429, another org's session is not limited", async () => {
    const limited = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: SECRET },
      rateLimit: {
        keyPerMinute: 2,
        ipPerMinute: 100_000,
        ipHashKey: "k".repeat(40),
        socketAddress: () => "203.0.113.9",
      },
    });
    const none = randomUUID();
    await awaitSafeWindow();
    for (const [method, path, body] of [
      ["GET", OPEN, undefined],
      ["POST", `/v1/budget/held/${none}/settle`, {}],
      ["POST", `/v1/budget/blocks/${none}/clear`, {}],
    ] as const) {
      const [mine, other] = [await signIn(ten.A, "owner"), await signIn(ten.B, "owner")];
      const answers: number[] = [];
      for (let i = 0; i < 3; i++)
        answers.push((await call(mine, method, path, body, limited)).status);
      expect(answers.slice(0, 2), path).not.toContain(429);
      expect(answers[2], path).toBe(429);
      expect((await call(other, method, path, body, limited)).status, path).not.toBe(429);
    }
  });
});
