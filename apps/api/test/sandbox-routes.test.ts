// ADR-014 §2.2 to §2.5 over HTTP: the key's kind reaches every agent route of the action API from
// the credential. PGlite, all migrations. Tenants A and B, each with its own site, one agent with
// a real and a sandbox key, a person's key, a real USD budget.
import {
  actions,
  budgets,
  cmsDrafts,
  costReservations,
  createApiKey,
  insertPolicyVersion,
  withOrg,
  workflows,
} from "@levyrail/db";
import { readFileSync } from "node:fs";
import { loadTokenKeys } from "@levyrail/actions-core";
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AGENT_KEY_SCOPES } from "../src/auth/api-keys.js";
import { createApp } from "../src/index.js";
import { HOUR, PEPPER, T0, call, setupActions } from "./actions-harness.js";

const SB_LIMIT = 600_000n;
const TOKEN_KEYS = loadTokenKeys({
  LEVYRAIL_TOKEN_KEYS: `k1=${Buffer.alloc(32, 1).toString("base64url")}`,
  LEVYRAIL_TOKEN_ACTIVE_KID: "k1",
});

let t: Awaited<ReturnType<typeof setupActions>>;
let app: ReturnType<typeof createApp>;
type Org = typeof t.A;
type Kind = "real" | "sandbox";
let keys: Record<"A" | "B", Record<Kind | "human", string>>;

const appWith = (sandboxBudgetLimitMicros?: bigint) =>
  createApp({
    db: t.db,
    apiKey: { pepper: PEPPER },
    logger: { error: () => undefined },
    cmsReader: t.cms,
    now: () => T0,
    tokenKeys: TOKEN_KEYS,
    ...(sandboxBudgetLimitMicros === undefined ? {} : { sandboxBudgetLimitMicros }),
  });

beforeEach(async () => {
  t = await setupActions();
  app = appWith(SB_LIMIT);
  keys = {} as typeof keys;
  for (const [k, o] of [
    ["A", t.A],
    ["B", t.B],
  ] as const) {
    await t.db.insert(budgets).values({ orgId: o.org, currency: "USD", limitMicros: 5_000_000n });
    await withOrg(t.db, o.org, (tx) =>
      insertPolicyVersion(tx, {
        orgId: o.org,
        document: {
          schema: "levyrail.policy.v1",
          default: "REQUIRE_APPROVAL",
          rules: [{ id: "allow-custom", effect: "ALLOW", when: { action_type: ["custom.*"] } }],
        },
        documentHash: "a".repeat(64),
        createdByUserId: o.user,
      }),
    );
    const agentKey = async (sandbox: boolean) =>
      (
        await createApiKey(
          t.db,
          o.org,
          ["workflows:write", "actions:write", "actions:read", "receipts:read"],
          { pepper: PEPPER, agentId: o.agent, sandbox },
        )
      ).key;
    keys[k] = {
      real: await agentKey(false),
      sandbox: await agentKey(true),
      human: await t.humanKey(o),
    };
  }
});
afterEach(async () => {
  await t.client.close();
});

const json = async (r: Response) => (await r.json()) as Record<string, unknown>;
const propose = (key: string, idem: string, over: Record<string, unknown> = {}) =>
  call(
    app,
    "POST",
    "/v1/actions",
    key,
    {
      type: "custom.send_note",
      payload: { text: "hello" },
      estimate: { amount_micros: "250000", currency: "USD" },
      expires_at: new Date(T0.getTime() + HOUR).toISOString(),
      ...over,
    },
    idem,
  );
const proposed = async (key: string, idem: string) => {
  const r = await propose(key, idem);
  expect(r.status).toBe(201);
  return String((await json(r)).action_id);
};
/** Reserved micro-units on the org's real and sandbox USD budgets, and the sandbox limit. */
const held = async (o: Org) => {
  const rows = await t.db.select().from(budgets).where(eq(budgets.orgId, o.org));
  const sum = async (id: string | undefined) =>
    id === undefined
      ? null
      : (await t.db.select().from(costReservations).where(eq(costReservations.budgetId, id)))
          .reduce((n, r) => n + r.amountMicros, 0n)
          .toString();
  const real = rows.find((b) => !b.sandbox);
  const sb = rows.find((b) => b.sandbox);
  return {
    real: await sum(real?.id),
    sandbox: await sum(sb?.id),
    limit: sb?.limitMicros.toString() ?? null,
  };
};
const count = async (table: typeof actions | typeof workflows | typeof costReservations) =>
  (await t.db.select({ n: sql<number>`count(*)::int` }).from(table))[0]?.n;
/** The generic 404 of the action routes, as a string to compare whole. */
const notFoundOf = async (r: Response) => {
  expect(r.status).toBe(404);
  const b = await json(r);
  delete b.request_id;
  delete b.instance;
  return JSON.stringify(b);
};

describe("a sandbox key on the action routes", () => {
  it("its proposal is a sandbox action held on the sandbox budget with the server's limit; one Idempotency-Key gives two actions", async () => {
    for (const k of ["A", "B"] as const) {
      const o = t[k];
      const s = await proposed(keys[k].sandbox, "same");
      const [row] = await t.db.select().from(actions).where(eq(actions.id, s));
      expect([row?.orgId, row?.sandbox]).toEqual([o.org, true]);
      expect(await held(o)).toEqual({ real: "0", sandbox: "250000", limit: SB_LIMIT.toString() });
      const r = await proposed(keys[k].real, "same");
      expect(r).not.toBe(s);
      expect((await t.db.select().from(actions).where(eq(actions.id, r)))[0]?.sandbox).toBe(false);
      expect(await held(o)).toEqual({
        real: "250000",
        sandbox: "250000",
        limit: SB_LIMIT.toString(),
      });
      // Each key replays its own.
      expect((await json(await propose(keys[k].sandbox, "same"))).action_id).toBe(s);
      expect((await json(await propose(keys[k].real, "same"))).action_id).toBe(r);
      // The sandbox budget runs out like a real one: 2 x 250 000 fit in 600 000, the third not.
      await proposed(keys[k].sandbox, "second");
      const third = await propose(keys[k].sandbox, "third");
      expect([third.status, (await json(third)).code]).toEqual([409, "budget_exceeded"]);
      expect((await held(o)).real).toBe("250000");
    }
  });

  it("every type but http.request and custom.* is 422 sandbox_type_unsupported, a workflow too; nothing is written", async () => {
    for (const k of ["A", "B"] as const) {
      const o = t[k];
      // A real workflow and a real managed proposal under the keys the sandbox key will reuse.
      const w = await call(
        app,
        "POST",
        "/v1/workflows",
        keys[k].real,
        { site_id: o.sites[0] },
        "wf",
      );
      expect(w.status).toBe(201);
      const workflowId = String((await json(w)).workflow_id);
      const before = [await count(actions), await count(workflows), await count(costReservations)];
      const drafts = async () =>
        (await t.db.select().from(cmsDrafts)).filter((d) => d.assignedWorkflowId !== null).length;
      const taken = await drafts();
      const refused = async (r: Response) => {
        expect(r.status).toBe(422);
        expect((await json(r)).code).toBe("sandbox_type_unsupported");
      };
      for (const type of ["shopify.refund_order", "x402.payment", "cms.publish_post", "nope.x"])
        await refused(await propose(keys[k].sandbox, `t-${type}`, { type }));
      // The managed shape.
      await refused(
        await call(
          app,
          "POST",
          "/v1/actions",
          keys[k].sandbox,
          {
            workflow_id: workflowId,
            title: "t",
            content: "c",
            expires_at: new Date(T0.getTime() + HOUR).toISOString(),
          },
          "managed",
        ),
      );
      // A workflow: the real one's key (a replay for the real key) and a new key.
      for (const idem of ["wf", "wf-new"])
        await refused(
          await call(app, "POST", "/v1/workflows", keys[k].sandbox, { site_id: o.sites[0] }, idem),
        );
      expect([await count(actions), await count(workflows), await count(costReservations)]).toEqual(
        before,
      );
      expect(await drafts()).toBe(taken);
      // The real key is answered as before.
      const unknown = await propose(keys[k].real, "t-unknown", { type: "nope.x" });
      expect((await json(unknown)).code).toBe("unknown_action_type");
    }
  });

  it("a key gets the same 404 as for a missing action on every agent route of an action of the other kind or tenant; a person reads both", async () => {
    const real = await proposed(keys.A.real, "r");
    const sand = await proposed(keys.A.sandbox, "s");
    const missing = "00000000-0000-4000-8000-00000000dead";
    const routes: [string, (id: string) => string, unknown?][] = [
      ["GET", (id) => `/v1/actions/${id}`],
      ["GET", (id) => `/v1/actions/${id}/receipt`],
      ["POST", (id) => `/v1/actions/${id}/execution-token`, {}],
      [
        "POST",
        (id) => `/v1/actions/${id}/result`,
        { execution_token: "x".repeat(60), outcome: "succeeded", cost: { state: "unknown" } },
      ],
      ["POST", (id) => `/v1/actions/${id}/cancel`, {}],
    ];
    const states = () => t.db.select().from(actions).orderBy(actions.id);
    const before = JSON.stringify(await states(), (_k, v: unknown) =>
      typeof v === "bigint" ? v.toString() : v,
    );
    for (const [method, path, body] of routes) {
      const ask = (key: string, id: string) => call(app, method, path(id), key, body, "x1");
      const want = await notFoundOf(await ask(keys.A.real, missing));
      // The other kind, both ways.
      expect(await notFoundOf(await ask(keys.A.real, sand))).toBe(want);
      expect(await notFoundOf(await ask(keys.A.sandbox, real))).toBe(want);
      // The other tenant, with either kind of key.
      for (const id of [real, sand])
        for (const kind of ["real", "sandbox"] as const)
          expect(await notFoundOf(await ask(keys.B[kind], id))).toBe(want);
    }
    expect(
      JSON.stringify(await states(), (_k, v: unknown) =>
        typeof v === "bigint" ? v.toString() : v,
      ),
    ).toBe(before);
    // Its own kind is found, and a person of the org reads both kinds; B's person neither.
    for (const [key, id] of [
      [keys.A.real, real],
      [keys.A.sandbox, sand],
      [keys.A.human, real],
      [keys.A.human, sand],
    ] as const)
      expect((await call(app, "GET", `/v1/actions/${id}`, key)).status).toBe(200);
    for (const id of [real, sand])
      expect((await call(app, "GET", `/v1/actions/${id}`, keys.B.human)).status).toBe(404);
    // The token of each kind goes to its own key only.
    for (const [key, id] of [
      [keys.A.real, real],
      [keys.A.sandbox, sand],
    ] as const)
      expect(
        (await call(app, "POST", `/v1/actions/${id}/execution-token`, key, {}, "tok")).status,
      ).toBe(201);
  });

  it("sweep: every agent route of the OpenAPI document that takes an action id gives the other kind the 404 of a missing action", async () => {
    interface Operation {
      security?: Record<string, string[]>[];
      "x-levyrail-status"?: string;
    }
    const document = JSON.parse(
      readFileSync(new URL("../openapi.json", import.meta.url), "utf8"),
    ) as { paths: Record<string, Record<string, Operation>> };
    // What an agent key may hold: what the API issues and what the keys of this file hold.
    const agentScopes = new Set<string>([...AGENT_KEY_SCOPES, "workflows:write"]);
    // Read from the document: not planned, an action id in the path, open to an agent's scope.
    const routes = Object.entries(document.paths).flatMap(([path, operations]) =>
      /^\/v1\/actions\/\{id\}|\{action_id\}/.test(path)
        ? Object.entries(operations)
            .filter(
              ([, o]) =>
                o["x-levyrail-status"] !== "planned" &&
                (o.security ?? []).some((s) => (s.apiKey ?? []).some((x) => agentScopes.has(x))),
            )
            .map(([method]) => `${method.toUpperCase()} ${path}`)
        : [],
    );
    // The five of ADR-014 §2.3 are among them; a route added to the document later is swept unasked.
    expect(routes).toEqual(
      expect.arrayContaining([
        "GET /v1/actions/{id}",
        "GET /v1/actions/{id}/receipt",
        "POST /v1/actions/{id}/cancel",
        "POST /v1/actions/{id}/execution-token",
        "POST /v1/actions/{id}/result",
      ]),
    );
    // A body that passes the route's own checks for this action, so that only the lookup can refuse.
    const bodies: Record<string, (token: string) => unknown> = {
      "/v1/actions/{id}/result": (token) => ({
        execution_token: token,
        outcome: "succeeded",
        cost: { state: "unknown" },
      }),
    };
    const missing = "00000000-0000-4000-8000-00000000dead";
    const snapshot = async () =>
      JSON.stringify(await t.db.select().from(actions).orderBy(actions.id), (_k, v: unknown) =>
        typeof v === "bigint" ? v.toString() : v,
      );
    let n = 0;
    for (const route of routes) {
      const [method = "", path = ""] = route.split(" ");
      // Fresh actions per route and tenant, each with a token minted by its own key.
      const tokens = new Map<string, string>();
      const made = async (key: string) => {
        // A small hold, so that the sandbox budget of this file covers every route's actions.
        const p = await propose(key, `sw-${String(++n)}`, {
          estimate: { amount_micros: "1000", currency: "USD" },
        });
        expect(p.status).toBe(201);
        const id = String((await json(p)).action_id);
        const r = await call(app, "POST", `/v1/actions/${id}/execution-token`, key, {}, "mint");
        expect(r.status).toBe(201);
        tokens.set(id, String((await json(r)).execution_token));
        return id;
      };
      const of = {
        A: { real: await made(keys.A.real), sandbox: await made(keys.A.sandbox) },
        B: { real: await made(keys.B.real), sandbox: await made(keys.B.sandbox) },
      };
      const ask = (key: string, id: string, token = tokens.get(id) ?? "") => {
        const filled = path.replace(/\{(id|action_id)\}/, id);
        expect(filled, route).not.toMatch(/[{}]/);
        const body = method === "GET" ? undefined : (bodies[path]?.(token) ?? {});
        return call(app, method, filled, key, body, `sweep-${String(++n)}`);
      };
      const before = await snapshot();
      for (const [own, other] of [
        ["A", "B"],
        ["B", "A"],
      ] as const) {
        // A missing action, with a token that is valid for another one.
        const want = await notFoundOf(await ask(keys[own].real, missing, tokens.get(of[own].real)));
        const same = async (key: string, id: string) => {
          expect(await notFoundOf(await ask(key, id)), route).toBe(want);
        };
        // The other kind, both ways, each call carrying the action's own valid token.
        await same(keys[own].real, of[own].sandbox);
        await same(keys[own].sandbox, of[own].real);
        // The other tenant, with either kind of key.
        for (const kind of ["real", "sandbox"] as const) {
          await same(keys[other][kind], of[own].real);
          await same(keys[other][kind], of[own].sandbox);
        }
      }
      expect(await snapshot(), route).toBe(before);
      // The control: the same request from the action's own key is not that 404, so the refusals
      // above came from the lookup by kind and tenant and from nothing else.
      for (const o of ["A", "B"] as const)
        for (const kind of ["real", "sandbox"] as const)
          expect((await ask(keys[o][kind], of[o][kind])).status, route).not.toBe(404);
    }
  });

  it("without the server's limit a sandbox proposal fails closed: 500, nothing written, the real key still works", async () => {
    app = appWith();
    const before = await count(actions);
    const r = await propose(keys.A.sandbox, "no-limit");
    expect(r.status).toBe(500);
    expect(await count(actions)).toBe(before);
    expect(await held(t.A)).toEqual({ real: "0", sandbox: null, limit: null });
    expect((await propose(keys.A.real, "no-limit")).status).toBe(201);
  });
});
