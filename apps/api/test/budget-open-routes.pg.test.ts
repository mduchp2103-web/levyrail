// REAL POSTGRES, ADR-004d §2.2 (docs/api-spec-v1.md §4.4a), over HTTP: what waits for the owner, the
// settlement of a held cost and the clearing of a block. Two orgs (A, B), each with a real and a
// sandbox budget. The arithmetic and the races are tested in packages/db; here: who may, what is
// shown, each answer's code, and that nothing of a request names an org or a person.
import { randomUUID } from "node:crypto";
import { ClearedBudgetBlock, OpenBudget, SettledHeldCost } from "@levyrail/contracts/api";
import {
  actionAgents,
  actions,
  apiKeys,
  budgets,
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
import { createOrg } from "../../../packages/db/test/fixtures.js";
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
type Headers = Record<string, string>;
interface Org {
  id: string;
  agent: string;
  sandboxKey: string;
  budget: string;
  sandbox: string;
  owner: Headers;
  owner2: Headers;
  ownerUser: string;
}

describePg("what waits for the owner, over HTTP (ADR-004d, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: ReturnType<typeof createApp>;
  let a: Org;
  let b: Org;
  let n = 0;

  const signIn = async (org: string, role: string): Promise<{ user: string; headers: Headers }> => {
    const [person, user, id] = [randomUUID(), randomUUID(), randomUUID()];
    const { secret, secretHash } = newSessionSecret();
    await pgx.admin.execute(
      sql`insert into people (id, email) values (${person}::uuid, ${`p-${id}@example.com`})`,
    );
    await pgx.admin.execute(
      sql`insert into users (id, org_id, display_name, person_id, role)
          values (${user}::uuid, ${org}::uuid, ${role}, ${person}::uuid, ${role})`,
    );
    await pgx.admin.execute(sql`
      insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
      select ${id}::uuid, ${org}::uuid, ${user}::uuid, ${person}::uuid, ${secretHash}, ${"0".repeat(64)},
             t.c, t.c + interval '8 hours' from (select clock_timestamp() as c) t`);
    const headers = {
      Cookie: `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}`,
      "X-CSRF-Token": csrfToken(SECRET, id),
    };
    return { user, headers };
  };
  const make = async (k: string): Promise<Org> => {
    const id = await createOrg(pgx.admin, k);
    const [agent] = await pgx.admin
      .insert(actionAgents)
      .values({ orgId: id, name: "one" })
      .returning();
    const agentId = agent?.id ?? "";
    const [key] = await pgx.admin
      .insert(apiKeys)
      .values({
        orgId: id,
        prefix: `lr_test_open${k.toLowerCase()}000`,
        secretHash: hex(`open-${k}`),
        scopes: ["actions:write"],
        agentId,
        sandbox: true,
      })
      .returning();
    const [real, sand] = await pgx.admin
      .insert(budgets)
      .values(
        [false, true].map((sandbox) => ({
          orgId: id,
          currency: "USD",
          limitMicros: 10_000n,
          sandbox,
        })),
      )
      .returning();
    const [owner, owner2] = [await signIn(id, "owner"), await signIn(id, "owner")];
    return {
      id,
      agent: agentId,
      sandboxKey: key?.id ?? "",
      budget: real?.id ?? "",
      sandbox: sand?.id ?? "",
      owner: owner.headers,
      owner2: owner2.headers,
      ownerUser: owner.user,
    };
  };
  beforeAll(async () => {
    pgx = await freshPostgres();
    [a, b] = [await make("A"), await make("B")];
    app = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: SECRET },
    });
  });
  afterAll(async () => {
    await pgx.close();
  });

  /** A started delegated action of the org with a hold of `cap`: its operation and its action. */
  const held = (o: Org, cap: bigint, sandbox = false) =>
    withOrg(pgx.app, o.id, async (tx) => {
      const key = `open${String(++n)}`;
      const [x] = await tx
        .insert(actions)
        .values({
          orgId: o.id,
          sandbox,
          ...(sandbox ? { apiKeyId: o.sandboxKey } : {}),
          type: "http.request",
          agentId: o.agent,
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
          orgId: o.id,
          kind: "action",
          actionId: x?.id ?? "",
          currency: "USD",
          costCapMicros: cap,
        })
        .returning();
      await tx.insert(costReservations).values({
        orgId: o.id,
        budgetId: sandbox ? o.sandbox : o.budget,
        operationId: op?.id ?? "",
        amountMicros: cap,
        expiresAt: new Date(Date.now() + 3_600_000),
      });
      await startCall(tx, op?.id ?? "");
      return { op: op?.id ?? "", action: x?.id ?? "" };
    });
  /** The result report's own function, with the owner's rights as `report_execution_result` calls it. */
  const report = (o: Org, op: string, micros: string) =>
    withOrg(pgx.admin, o.id, (tx) =>
      queryRows(
        tx,
        sql`select * from record_reported_usage(${op}::uuid, ${JSON.stringify([
          { provider: "acme-llm", provider_request_id: `r${String(++n)}`, amount_micros: micros },
        ])}::jsonb)`,
      ),
    );
  /** Every row the two decisions may write or change, of both orgs. */
  const stored = async () =>
    JSON.stringify(
      await queryRows(
        pgx.admin,
        sql`select (select jsonb_agg(to_jsonb(x) order by x.id) from budgets x) as b,
                   (select count(*) from budget_events) as e, (select count(*) from cost_events) as c,
                   (select count(*) from cost_entries) as m`,
      ),
    );

  const list = async (headers: Headers, query = "") => {
    const res = await app.request(`/v1/budget/open${query}`, { headers });
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    return OpenBudget.parse(await res.json());
  };
  const post = (path: string, headers: Headers, body: unknown, on = app) =>
    on.request(`/v1/budget/${path}`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  const settle = (op: string, headers: Headers, decision = "not_charged", note = "no charge") =>
    post(`held/${op}/settle`, headers, { decision, note });
  const clear = (block: string, headers: Headers, note = "read it") =>
    post(`blocks/${block}/clear`, headers, { note });
  const refusal = async (res: Response) => [
    res.status,
    ((await res.json()) as { code: string }).code,
  ];

  const cursorAt = (day: string) =>
    `?cursor=${Buffer.from(JSON.stringify([`${day}T00:00:00.000000Z`, randomUUID()])).toString("base64url")}`;

  it("lists the held costs of the session's org only, real and sandbox, in pages; unknown is null", async () => {
    const mine = [await held(a, 100n), await held(a, 200n, true), await held(a, 300n)];
    const other = await held(b, 50n);
    const all = await list(a.owner);
    expect(all.blocks).toEqual([]);
    expect(all.held.data).toEqual(
      mine.map((h, i) => ({
        operation_id: h.op,
        action_id: h.action,
        action_type: "http.request",
        currency: "USD",
        sandbox: i === 1,
        held_micros: String((i + 1) * 100),
        metered: null,
        since: all.held.data[i]?.since,
        reason: "no_cost_reported",
      })),
    );
    expect(all.held.next_cursor).toBeNull();
    const seen: string[] = [];
    let query = "?limit=2";
    for (let i = 0; i < 3; i++) {
      const p = await list(a.owner, query);
      seen.push(...p.held.data.map((h) => h.operation_id));
      if (p.held.next_cursor === null) break;
      query = `?limit=2&cursor=${p.held.next_cursor}`;
    }
    expect(seen).toEqual(mine.map((h) => h.op));
    expect((await list(b.owner)).held.data.map((h) => h.operation_id)).toEqual([other.op]);
    for (const bad of [
      "?limit=0",
      "?limit=2&limit=3",
      "?cursor=AAAA",
      "?org_id=x",
      ...["2026-02-30", "0000-01-01"].map(cursorAt),
    ]) {
      const res = await app.request(`/v1/budget/open${bad}`, { headers: a.owner });
      expect(await refusal(res), bad).toEqual([400, "validation_failed"]);
    }
  });

  it("settles: the stored decision again is 200 with its first note, another decision 409", async () => {
    const [free, cap] = [await held(a, 40n), await held(a, 60n)];
    const first = await settle(free.op, a.owner, "not_charged", "nothing on the invoice");
    expect(first.status).toBe(200);
    const body = SettledHeldCost.parse(await first.json());
    expect(body).toMatchObject({
      operation_id: free.op,
      cost_status: "RELEASED",
      metered: null,
      note: "nothing on the invoice",
    });
    const again = await settle(free.op, a.owner2, "not_charged", "another note");
    expect([again.status, await again.json()]).toEqual([200, body]);
    expect(await refusal(await settle(free.op, a.owner, "charged_at_cap"))).toEqual([
      409,
      "cost_already_settled",
    ]);
    const charged = SettledHeldCost.parse(
      await (await settle(cap.op, a.owner, "charged_at_cap")).json(),
    );
    expect(charged).toMatchObject({
      cost_status: "METERED",
      metered: { amount_micros: "60", currency: "USD" },
    });
    const left = (await list(a.owner)).held.data.map((h) => h.operation_id);
    expect(left).not.toContain(free.op);
    expect(left).not.toContain(cap.op);
    const [event] = await queryRows<{ who: string }>(
      pgx.admin,
      sql`select actor_user_id as who from cost_events where operation_id = ${free.op}::uuid and actor_kind = 'user'`,
    );
    expect(event?.who).toBe(a.ownerUser);
  });

  it("a cost its report has set is 409, and an open execution is not settled", async () => {
    const [late, open] = [await held(a, 40n), await held(a, 40n)];
    await report(a, late.op, "7");
    for (const decision of ["not_charged", "charged_at_cap"])
      expect(await refusal(await settle(late.op, a.owner, decision))).toEqual([
        409,
        "cost_already_settled",
      ]);
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(
        sql`update actions set execution_status = 'DISPATCHING' where id = ${open.action}::uuid`,
      );
    });
    const before = await stored();
    expect(await refusal(await settle(open.op, a.owner))).toEqual([409, "execution_open"]);
    expect(await stored()).toBe(before);
    expect((await list(a.owner)).held.data.map((h) => h.operation_id)).not.toContain(open.op);
  });

  it("clears one block at a time: the budget is open after the last; a second clearing is the first one", async () => {
    // Both started before the first block: a blocked budget starts nothing.
    const ops = [await held(a, 10n), await held(a, 10n)];
    for (const o of ops) await report(a, o.op, "25");
    const { blocks } = await list(a.owner);
    expect(blocks.map((x) => [x.operation_id, x.action_id, x.sandbox])).toEqual(
      ops.map((o) => [o.op, o.action, false]),
    );
    expect((await list(b.owner)).blocks).toEqual([]);
    const [one, two] = blocks.map((x) => x.block_id) as [string, string];
    const first = ClearedBudgetBlock.parse(await (await clear(one, a.owner, "first")).json());
    expect(first).toMatchObject({ block_id: one, note: "first", budget_open: false });
    const second = ClearedBudgetBlock.parse(await (await clear(two, a.owner)).json());
    expect(second.budget_open).toBe(true);
    const again = await clear(one, a.owner2, "other words");
    expect(again.status).toBe(200);
    expect(ClearedBudgetBlock.parse(await again.json())).toEqual({ ...first, budget_open: true });
    expect((await list(a.owner)).blocks).toEqual([]);
  });

  it("only the signed-in owner of the org decides; every other caller is refused and nothing changes", async () => {
    const h = await held(b, 10n);
    const over = await held(b, 10n);
    await report(b, over.op, "25");
    const block = (await list(b.owner)).blocks[0]?.block_id ?? "";
    const before = await stored();
    const calls = async (x: Headers) => [
      await app.request("/v1/budget/open", { headers: x }),
      await settle(h.op, x),
      await clear(block, x),
    ];
    for (const role of ["admin", "approver", "viewer"]) {
      const { headers } = await signIn(b.id, role);
      for (const res of await calls(headers)) {
        expect(res.status, role).toBe(403);
        expect(await res.json()).toMatchObject({
          code: "insufficient_role",
          required_role: "owner",
        });
      }
    }
    const key = async (who: { agentId: string } | { userId: string }) => ({
      Authorization: `Bearer ${(await createApiKey(pgx.admin, b.id, ["actions:read"], { pepper: PEPPER, ...who })).key}`,
    });
    for (const [headers, code] of [
      [await key({ agentId: b.agent }), "wrong_principal_kind"],
      [await key({ userId: b.ownerUser }), "session_required"],
    ] as const)
      for (const res of await calls(headers)) expect(await refusal(res)).toEqual([403, code]);
    for (const res of await calls({})) expect(res.status).toBe(401);
    // The owner of another org, with this org's ids: the same bytes as for an id nobody has.
    const generic = await (await settle(randomUUID(), a.owner)).text();
    for (const res of [await settle(h.op, a.owner), await clear(block, a.owner)])
      expect([res.status, await res.text()]).toEqual([404, generic]);
    for (const id of ["x", h.op.toUpperCase()])
      expect((await settle(id, b.owner)).status).toBe(404);
    // Without the CSRF token, and with a body that names an org.
    const { Cookie = "" } = b.owner;
    expect(await refusal(await settle(h.op, { Cookie }))).toEqual([403, "csrf_failed"]);
    expect(await refusal(await clear(block, { Cookie }))).toEqual([403, "csrf_failed"]);
    const named = { decision: "not_charged", note: "n", org_id: b.id };
    expect(await refusal(await post(`held/${h.op}/settle`, b.owner, named))).toEqual([400, "validation_failed"]); // prettier-ignore
    expect(await refusal(await clear(block, b.owner, " "))).toEqual([400, "validation_failed"]);
    expect(await stored()).toBe(before);
  });

  it("a lock that is not free in time is a 503 to try again, for both; nothing is written", async () => {
    const h = await held(a, 10n);
    const over = await held(a, 10n);
    await report(a, over.op, "25");
    const block = (await list(a.owner)).blocks[0]?.block_id ?? "";
    const before = await stored();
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
      await tx.execute(sql`select 1 from budgets where id = ${a.budget}::uuid for update`);
      for (const [path, body] of [
        [`held/${h.op}/settle`, { decision: "not_charged", note: "n" }],
        [`blocks/${block}/clear`, { note: "n" }],
      ] as const) {
        const res = await post(path, a.owner, body, hurried);
        expect(res.headers.get("Retry-After"), path).toBe("1");
        expect(await refusal(res), path).toEqual([503, "service_unavailable"]);
      }
    });
    expect(await stored()).toBe(before);
    expect((await clear(block, a.owner)).status).toBe(200);
  });

  it("each route counts the per-session limit once: the third call is 429, and another org's is not", async () => {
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
    const calls = [
      (x: Headers) => limited.request("/v1/budget/open", { headers: x }),
      (x: Headers) => post(`held/${none}/settle`, x, {}, limited),
      (x: Headers) => post(`blocks/${none}/clear`, x, {}, limited),
    ];
    await awaitSafeWindow();
    for (const call of calls) {
      const [mine, other] = [await signIn(a.id, "owner"), await signIn(b.id, "owner")];
      const answers: number[] = [];
      for (let i = 0; i < 3; i++) answers.push((await call(mine.headers)).status);
      expect(answers.slice(0, 2)).not.toContain(429);
      expect(answers[2]).toBe(429);
      expect((await call(other.headers)).status).not.toBe(429);
    }
  });
});
