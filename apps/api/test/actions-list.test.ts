// `GET /v1/actions` (api-spec §4.8) over HTTP. PGlite, all migrations. Tenants A and B, each with
// its own site, one agent with a real and a sandbox key, a person's key, a real USD budget.
import { ListActionsResponse } from "@levyrail/contracts/api";
import { budgets, createApiKey, insertPolicyVersion, withOrg } from "@levyrail/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/index.js";
import { HOUR, PEPPER, T0, call, setupActions } from "./actions-harness.js";

let t: Awaited<ReturnType<typeof setupActions>>;
let app: ReturnType<typeof createApp>;
type Who = "real" | "sandbox" | "human";
let keys: Record<"A" | "B", Record<Who | "noRead", string>>;
/** Action ids per tenant and kind, in the order proposed. */
const made = { A: { real: [], sandbox: [] }, B: { real: [], sandbox: [] } } as Record<
  "A" | "B",
  Record<"real" | "sandbox", string[]>
>;

const json = async (r: Response) => (await r.json()) as Record<string, unknown>;
const list = (key: string, query = "") => call(app, "GET", `/v1/actions${query}`, key);
/** Every page of a list: the rows in order. */
const all = async (key: string, query: string) => {
  const rows: ListActionsResponse["data"] = [];
  let cursor: string | null = null;
  for (let guard = 0; guard < 50; guard++) {
    const sep = query === "" ? "?" : "&";
    const r = await list(key, cursor === null ? query : `${query}${sep}cursor=${cursor}`);
    expect(r.status).toBe(200);
    const page = ListActionsResponse.parse(await r.json());
    rows.push(...page.data);
    if (page.next_cursor === null) return rows;
    cursor = page.next_cursor;
  }
  throw new Error("the list did not end");
};
const ids = (rows: { action_id: string }[]) => rows.map((r) => r.action_id);

beforeAll(async () => {
  t = await setupActions();
  app = createApp({
    db: t.db,
    apiKey: { pepper: PEPPER },
    logger: { error: () => undefined },
    cmsReader: t.cms,
    now: () => T0,
    sandboxBudgetLimitMicros: 600_000n,
  });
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
    const agentKey = async (sandbox: boolean, scopes = ["actions:write", "actions:read"]) =>
      (
        await createApiKey(t.db, o.org, scopes as ("actions:write" | "actions:read")[], {
          pepper: PEPPER,
          agentId: o.agent,
          sandbox,
        })
      ).key;
    keys[k] = {
      real: await agentKey(false),
      sandbox: await agentKey(true),
      human: await t.humanKey(o),
      noRead: await agentKey(false, ["actions:write"]),
    };
    // Three real (one http.request, which waits for approval) and two sandbox actions.
    for (const [kind, type] of [
      ["real", "custom.send_note"],
      ["sandbox", "custom.send_note"],
      ["real", "http.request"],
      ["real", "custom.send_note"],
      ["sandbox", "custom.send_note"],
    ] as const) {
      const r = await call(
        app,
        "POST",
        "/v1/actions",
        keys[k][kind],
        {
          type,
          payload:
            type === "http.request"
              ? { method: "POST", url: "https://api.example.com/v1/orders", summary: "o" }
              : { text: "hello" },
          estimate: { amount_micros: "1000", currency: "USD" },
          expires_at: new Date(T0.getTime() + HOUR).toISOString(),
        },
        `l-${String(made[k][kind].length)}-${kind}`,
      );
      expect(r.status).toBe(201);
      made[k][kind].push(String((await json(r)).action_id));
    }
  }
});
afterAll(async () => {
  await t.client.close();
});

describe("GET /v1/actions", () => {
  it("an agent key lists its own kind, a person both kinds with each row labelled, nobody the other tenant", async () => {
    for (const k of ["A", "B"] as const) {
      const real = await all(keys[k].real, "");
      const sand = await all(keys[k].sandbox, "");
      const person = await all(keys[k].human, "");
      expect(ids(real).sort()).toEqual([...made[k].real].sort());
      expect(ids(sand).sort()).toEqual([...made[k].sandbox].sort());
      expect(real.every((r) => !r.sandbox)).toBe(true);
      expect(sand.every((r) => r.sandbox)).toBe(true);
      expect(person.map((r) => `${r.action_id}:${String(r.sandbox)}`).sort()).toEqual(
        [
          ...made[k].real.map((id) => `${id}:false`),
          ...made[k].sandbox.map((id) => `${id}:true`),
        ].sort(),
      );
    }
    const ofA = new Set([...made.A.real, ...made.A.sandbox]);
    for (const who of ["real", "sandbox", "human"] as const)
      for (const id of ids(await all(keys.B[who], "?limit=1"))) expect(ofA.has(id)).toBe(false);
  });

  it("each row is the body of GET /v1/actions/{id}, newest first", async () => {
    const rows = await all(keys.A.human, "");
    for (const row of rows) {
      const one = await call(app, "GET", `/v1/actions/${row.action_id}`, keys.A.human);
      expect(await json(one)).toEqual(row);
    }
    // Proposed one after the other under one clock: newest first is the reverse of ties by id.
    expect(ids(rows)).toEqual([...ids(rows)].sort().reverse());
  });

  it("pages by limit and cursor without overlap or skip; the default page holds them all here", async () => {
    const whole = ids(await all(keys.A.human, ""));
    expect(whole).toHaveLength(5);
    for (const limit of [1, 2, 5, 100])
      expect(ids(await all(keys.A.human, `?limit=${String(limit)}`))).toEqual(whole);
    const first = ListActionsResponse.parse(await (await list(keys.A.human, "?limit=2")).json());
    expect(first.data).toHaveLength(2);
    expect(first.next_cursor).toMatch(/^[A-Za-z0-9_-]{1,512}$/);
    const last = ListActionsResponse.parse(await (await list(keys.A.human, "?limit=5")).json());
    expect(last.next_cursor).toBeNull();
    // A's cursor in B's hands, and a person's in the sandbox key's: own rows only.
    const cursor = first.next_cursor ?? "";
    for (const id of ids(await all(keys.B.human, `?cursor=${cursor}`)))
      expect([...made.B.real, ...made.B.sandbox]).toContain(id);
    for (const id of ids(await all(keys.A.sandbox, `?cursor=${cursor}`)))
      expect(made.A.sandbox).toContain(id);
  });

  it("filters by the fields of §4.8, alone and together, inside the caller's scope", async () => {
    const http = made.A.real[1];
    expect(ids(await all(keys.A.human, "?type=http.request"))).toEqual([http]);
    expect(ids(await all(keys.A.human, "?authorization_status=PENDING"))).toEqual([http]);
    expect(ids(await all(keys.A.sandbox, "?type=http.request"))).toEqual([]);
    expect(
      ids(
        await all(keys.A.human, "?type=custom.send_note&execution_mode=delegated&limit=1"),
      ).sort(),
    ).toEqual([made.A.real[0], made.A.real[2], ...made.A.sandbox].sort());
    expect(ids(await all(keys.A.human, "?execution_mode=managed"))).toEqual([]);
    expect(ids(await all(keys.A.human, "?execution_status=SUCCEEDED"))).toEqual([]);
    expect(ids(await all(keys.A.human, "?verification_status=NOT_CHECKED"))).toHaveLength(5);
  });

  it("refuses what §4.8 does not name with 400 validation_failed, and a scope parameter is one of those", async () => {
    const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
    for (const query of [
      "?limit=0",
      "?limit=101",
      "?limit=abc",
      "?limit=1.5",
      "?limit=01",
      "?limit=",
      "?authorization_status=pending",
      "?execution_status=DONE",
      "?verification_status=OK",
      "?execution_mode=robot",
      "?type=NotAType",
      "?cursor=",
      "?cursor=x",
      "?cursor=has%20space",
      `?cursor=${b64(["2026-13-45 99:00:00+00", made.A.real[0]])}`,
      `?cursor=${b64(["2026-01-02 03:04:05+00"])}`,
      "?limit=1&limit=2",
      `?org_id=${t.B.org}`,
      `?agent_id=${t.B.agent}`,
      `?site_id=${t.A.sites[0] ?? ""}`,
      "?sandbox=true",
      "?state=PENDING",
    ]) {
      const r = await list(keys.A.human, query);
      expect(r.status, query).toBe(400);
      expect((await json(r)).code, query).toBe("validation_failed");
    }
  });

  it("needs actions:read and a credential", async () => {
    const forbidden = await list(keys.A.noRead);
    expect(forbidden.status).toBe(403);
    expect((await json(forbidden)).code).toBe("forbidden_scope");
    expect((await app.request("/v1/actions")).status).toBe(401);
  });

  // Last: it adds actions to B.
  it("a page without a limit holds 25", async () => {
    for (let n = 0; n < 21; n++) {
      const r = await call(
        app,
        "POST",
        "/v1/actions",
        keys.B.real,
        {
          type: "custom.send_note",
          payload: { text: "hello" },
          estimate: { amount_micros: "1000", currency: "USD" },
          expires_at: new Date(T0.getTime() + HOUR).toISOString(),
        },
        `more-${String(n)}`,
      );
      expect(r.status).toBe(201);
    }
    const page = ListActionsResponse.parse(await (await list(keys.B.human)).json());
    expect(page.data).toHaveLength(25);
    expect(page.next_cursor).not.toBeNull();
    expect(await all(keys.B.human, "")).toHaveLength(26);
    // A is as it was.
    expect(await all(keys.A.human, "")).toHaveLength(5);
  });
});
