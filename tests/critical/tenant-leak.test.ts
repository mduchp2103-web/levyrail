// FAILURE 2: data leaking between tenants. Real Postgres, two tenants, two sites.
// Every answer to a caller outside the resource's scope must be byte-identical to the answer for
// an id that does not exist (generic 404), and must change nothing.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { actions, approvals, jobs, policies } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { missingId, useApiFixture } from "./api-fixture.js";
import { describePg } from "../adversarial/fixture.js";
import { createOrg } from "../../packages/db/test/fixtures.js";
import { freshPostgres } from "../../packages/db/test/pg.js";
import {
  SESSION_COOKIE,
  csrfToken,
  newSessionSecret,
  sealSession,
} from "../../apps/api/src/auth/session-cookie.js";
import { createApp } from "../../apps/api/src/index.js";

type Fixture = ReturnType<ReturnType<typeof useApiFixture>>;
type Call = (f: Fixture, bearer: string, id: string, hash: string) => Promise<Response>;
const get =
  (path: (id: string) => string): Call =>
  (f, bearer, id) =>
    Promise.resolve(f.app.request(path(id), { headers: { Authorization: `Bearer ${bearer}` } }));

/** Routes with a path parameter that this file sweeps (OpenAPI path → request). */
const swept: Record<string, Call> = {
  "GET /v1/actions/{id}": get((id) => `/v1/actions/${id}`),
  "GET /v1/actions/{id}/receipt": get((id) => `/v1/actions/${id}/receipt`),
  "POST /v1/actions/{id}/cancel": (f, bearer, id) => Promise.resolve(f.cancel(bearer, id)),
  "POST /v1/approvals/{action_id}/decision": (f, bearer, id, hash) =>
    Promise.resolve(f.decide(bearer, id, hash)),
};
/** Tax-era routes, removed from the running API by LEV-005a (C2); they carry no action data. */
const archived = new Set(["GET /v1/receipts/{id}", "POST /v1/quotes/{id}/bind"]);
/** Session-only routes (a key is refused), swept in their own block below. */
const sweptBySession = new Set(["POST /v1/api-keys/{id}/revoke"]);

const spec = JSON.parse(
  readFileSync(new URL("../../apps/api/openapi.json", import.meta.url), "utf8"),
) as { paths: Record<string, Record<string, unknown>> };
const withParameter = Object.entries(spec.paths)
  .filter(([path]) => path.includes("{"))
  .flatMap(([path, item]) =>
    Object.keys(item)
      .filter((method) => ["get", "post", "put", "patch", "delete"].includes(method))
      .map((method) => `${method.toUpperCase()} ${path}`),
  );

describePg("tenant leak — every route with a path parameter", () => {
  const fixture = useApiFixture();

  it("the sweep table names only routes that exist in the OpenAPI document", () => {
    expect(withParameter).toEqual(expect.arrayContaining(Object.keys(swept)));
    expect(withParameter).toEqual(expect.arrayContaining([...sweptBySession]));
  });

  for (const route of withParameter.filter(
    (r) => !(r in swept) && !archived.has(r) && !sweptBySession.has(r),
  ))
    it.todo(`${route}: another tenant gets the same 404 as for a missing id (not swept yet)`);

  it.each(Object.keys(swept))(
    "%s: other tenant, parent agency and another agent get the 404 of a missing id",
    async (route) => {
      const f = fixture();
      const call = swept[route];
      if (!call) throw new Error("unreachable");
      const a = await f.prepare("A");
      const b = await f.prepare("B");
      const all = ["actions:read", "receipts:read", "actions:write", "workflows:write"] as const;
      const human = ["actions:read", "receipts:read", "approvals:decide"] as const;
      const isHumanRoute = route.includes("/decision");
      const outsiders = {
        "tenant B (own id works)": isHumanRoute
          ? await f.key(f.B.org, human, { userId: f.B.user })
          : await f.key(f.B.org, all, { agentId: f.B.agent }),
        "parent agency": await f.key(f.parentOrg, human, { userId: f.parentUser }),
      };
      const before = await f.pg.admin.select().from(actions);

      for (const [who, bearer] of Object.entries(outsiders)) {
        const absent = await call(f, bearer, missingId, a.snapshot_hash);
        const foreign = await call(f, bearer, a.action_id, a.snapshot_hash);
        expect(absent.status, who).toBe(404);
        expect(foreign.status, who).toBe(404);
        expect(await foreign.text(), who).toBe(await absent.text());
        expect(foreign.headers.get("content-type"), who).toBe(absent.headers.get("content-type"));
      }
      // The same key is not simply refused everywhere: on its own action it gets a real answer.
      const mine = await call(
        f,
        outsiders["tenant B (own id works)"],
        b.action_id,
        b.snapshot_hash,
      );
      expect(mine.status).not.toBe(404);

      const after = await f.pg.admin.select().from(actions);
      const untouched = (rows: typeof before) => rows.find((row) => row.id === a.action_id);
      expect(untouched(after)).toEqual(untouched(before));
      expect((await f.pg.admin.select().from(approvals)).map((row) => row.actionId)).not.toContain(
        a.action_id,
      );
      expect((await f.pg.admin.select().from(jobs)).map((row) => row.actionId)).not.toContain(
        a.action_id,
      );
    },
  );

  it("ids in the body: another tenant's site or workflow answers like a missing one", async () => {
    const f = fixture();
    const a = await f.prepare("A");
    const pairs = [
      [
        await f.open(f.keys.agentB, f.A.site, "foreign site"),
        await f.open(f.keys.agentB, missingId, "missing site"),
      ],
      [
        await f.post("/v1/actions", f.keys.agentB, f.proposalBody(a.workflow_id), "foreign wf"),
        await f.post("/v1/actions", f.keys.agentB, f.proposalBody(missingId), "missing wf"),
      ],
    ] as const;
    for (const [foreign, absent] of pairs) {
      expect(absent.status).toBe(404);
      expect(foreign.status).toBe(404);
      expect(await foreign.text()).toBe(await absent.text());
    }
    expect(await f.pg.admin.select().from(actions)).toHaveLength(1);
  });
});

describePg("tenant leak — database", () => {
  it("every table with an org_id column has row-level security enabled", async () => {
    const pg = await freshPostgres();
    try {
      const open = await pg.adminPool.query<{ name: string }>(
        `select c.relname as name
           from pg_class c
           join pg_namespace n on n.oid = c.relnamespace and n.nspname = 'public'
           join pg_attribute a on a.attrelid = c.oid and a.attname = 'org_id' and not a.attisdropped
          where c.relkind in ('r', 'p') and not c.relrowsecurity
          order by 1`,
      );
      expect(open.rows.map((row) => row.name)).toEqual([]);
    } finally {
      await pg.close();
    }
  });
});

describePg("tenant leak — kill switches (LEV-009, ADR-008 §5.10)", () => {
  const fixture = useApiFixture();

  /** The id of the API key of `agent` in `org` (the fixture gives the key string only). */
  const keyIdOf = async (f: Fixture, org: string, agent: string) => {
    const r = await f.pg.adminPool.query<{ id: string }>(
      "select id from api_keys where org_id = $1 and agent_id = $2",
      [org, agent],
    );
    expect(r.rows).toHaveLength(1);
    return r.rows[0]?.id ?? "";
  };
  const workflow = async (f: Fixture, bearer: string, site: string) => {
    const w = await f.open(bearer, site, `workflow-${bearer.slice(-6)}`);
    expect(w.status).toBe(201);
    return ((await w.json()) as { workflow_id: string }).workflow_id;
  };
  const propose = (f: Fixture, bearer: string, workflowId: string, idem: string) =>
    f.post("/v1/actions", bearer, f.proposalBody(workflowId), idem);
  const refusedWith = async (response: Response, scope: string) => {
    expect(response.status).toBe(403);
    expect((await response.json()) as unknown).toMatchObject({ code: "kill_switch_active", scope });
  };
  const status = async (f: Fixture, bearer: string) =>
    (
      await f.app.request("/v1/kill-switch", { headers: { Authorization: `Bearer ${bearer}` } })
    ).json() as Promise<{ org: { state: string }; api_keys: { api_key_id: string }[] }>;

  const actionsOf = async (f: Fixture, org: string) =>
    (
      await f.pg.adminPool.query<{ n: number }>(
        "select count(*)::int as n from actions where org_id = $1",
        [org],
      )
    ).rows[0]?.n;
  const switchKey = (f: Fixture, bearer: string, id: string, state: "on" | "off") =>
    f.post("/v1/kill-switch", bearer, { scope: "api_key", api_key_id: id, state, reason: "x" });
  const sameAnswer = async (foreign: Response, absent: Response) => {
    expect(absent.status).toBe(404);
    expect(foreign.status).toBe(404);
    expect(foreign.headers.get("content-type")).toBe(absent.headers.get("content-type"));
    expect(await foreign.text()).toBe(await absent.text());
  };

  it("a switch on one key of A stops that key only; A's other key and B go on", async () => {
    const f = fixture();
    const wA = await workflow(f, f.keys.agentA, f.A.site);
    const wA2 = await workflow(f, f.keys.secondAgentA, f.A.site);
    const wB = await workflow(f, f.keys.agentB, f.B.site);
    const adminA = await f.key(f.A.org, ["kill_switch:write", "actions:read"], {
      userId: f.A.user,
    });
    const readerB = await f.key(f.B.org, ["actions:read"], { userId: f.B.user });
    const readerParent = await f.key(f.parentOrg, ["actions:read"], { userId: f.parentUser });
    const keyA = await keyIdOf(f, f.A.org, f.A.agent);
    expect((await switchKey(f, adminA, keyA, "on")).status).toBe(201);

    await refusedWith(await propose(f, f.keys.agentA, wA, "k1"), "api_key");
    expect((await propose(f, f.keys.secondAgentA, wA2, "k2")).status).toBe(201);
    expect((await propose(f, f.keys.agentB, wB, "k3")).status).toBe(201);
    // The refused proposal wrote nothing: A has the one action of its other key.
    expect(await actionsOf(f, f.A.org)).toBe(1);
    // Control: A itself sees its switch.
    const seenByA = await status(f, adminA);
    expect(seenByA.api_keys.map((k) => k.api_key_id)).toEqual([keyA]);
    // B and the parent agency see nothing of it.
    for (const reader of [readerB, readerParent]) {
      const seen = await status(f, reader);
      expect(seen.org.state).toBe("off");
      expect(seen.api_keys).toEqual([]);
      expect(JSON.stringify(seen)).not.toContain(keyA);
    }
  });

  it("a switch on org A stops both of A's keys and nothing of B", async () => {
    const f = fixture();
    const wA = await workflow(f, f.keys.agentA, f.A.site);
    const wA2 = await workflow(f, f.keys.secondAgentA, f.A.site);
    const wB = await workflow(f, f.keys.agentB, f.B.site);
    const adminA = await f.key(f.A.org, ["kill_switch:write", "actions:read"], {
      userId: f.A.user,
    });
    const readerB = await f.key(f.B.org, ["actions:read"], { userId: f.B.user });
    const on = await f.post("/v1/kill-switch", adminA, {
      scope: "org",
      state: "on",
      reason: "stop everything",
    });
    expect(on.status).toBe(201);

    await refusedWith(await propose(f, f.keys.agentA, wA, "o1"), "org");
    await refusedWith(await propose(f, f.keys.secondAgentA, wA2, "o2"), "org");
    expect(await actionsOf(f, f.A.org)).toBe(0);
    expect((await propose(f, f.keys.agentB, wB, "o3")).status).toBe(201);
    expect((await status(f, adminA)).org.state).toBe("on");
    const seenByB = await status(f, readerB);
    expect(seenByB.org.state).toBe("off");
    expect(seenByB.api_keys).toEqual([]);
  });

  it("a switch on the parent agency is its own org only: A's keys go on (ADR-008: org is one client org)", async () => {
    const f = fixture();
    const wA = await workflow(f, f.keys.agentA, f.A.site);
    const adminParent = await f.key(f.parentOrg, ["kill_switch:write", "actions:read"], {
      userId: f.parentUser,
    });
    const on = await f.post("/v1/kill-switch", adminParent, {
      scope: "org",
      state: "on",
      reason: "agency stop",
    });
    expect(on.status).toBe(201);
    expect((await status(f, adminParent)).org.state).toBe("on");
    expect((await propose(f, f.keys.agentA, wA, "p1")).status).toBe(201);
  });

  it("B and the parent agency cannot switch a key of A, on or off: the 404 of a missing key, nothing written", async () => {
    const f = fixture();
    const adminA = await f.key(f.A.org, ["kill_switch:write"], { userId: f.A.user });
    const adminB = await f.key(f.B.org, ["kill_switch:write"], { userId: f.B.user });
    const adminParent = await f.key(f.parentOrg, ["kill_switch:write"], {
      userId: f.parentUser,
    });
    const keyA = await keyIdOf(f, f.A.org, f.A.agent);
    // A's second key: the key of A's other agent.
    const keyA2 = (
      await f.pg.adminPool.query<{ id: string }>(
        "select id from api_keys where org_id = $1 and agent_id is not null and agent_id <> $2",
        [f.A.org, f.A.agent],
      )
    ).rows[0]?.id;
    if (keyA2 === undefined) throw new Error("A's second key missing");
    const rows = async () => (await f.pg.adminPool.query("select 1 from kill_switches")).rowCount;

    // A key never switched, on and off (off of a never-set switch is its own path, 200 with no row).
    for (const who of [adminB, adminParent])
      for (const state of ["on", "off"] as const)
        await sameAnswer(
          await switchKey(f, who, keyA2, state),
          await switchKey(f, who, missingId, state),
        );
    expect(await rows()).toBe(0);

    // A key A switched on: nobody else can switch it off.
    expect((await switchKey(f, adminA, keyA, "on")).status).toBe(201);
    for (const who of [adminB, adminParent])
      await sameAnswer(
        await switchKey(f, who, keyA, "off"),
        await switchKey(f, who, missingId, "off"),
      );
    expect(await rows()).toBe(1);
    const wA = await workflow(f, f.keys.agentA, f.A.site);
    await refusedWith(await propose(f, f.keys.agentA, wA, "b1"), "api_key");

    // Control: B's credential works on B's own key.
    const keyB = await keyIdOf(f, f.B.org, f.B.agent);
    expect((await switchKey(f, adminB, keyB, "on")).status).toBe(201);
  });
});

describe("tenant leak — new beta routes", () => {
  it.todo(
    "LEV-012 (ADR-007 §5.2): a token of another tenant gets the generic 404, byte for byte equal to an unknown action",
  );
  it.todo(
    "LEV-012 (ADR-007 §5.10): a provider_request_id reported by two tenants is recorded for each; neither learns of the other",
  );
  it.todo(
    "LEV-012 (ADR-007 §5.15): an operator decision by a user of the parent agency or a sibling org is refused",
  );
  it.todo(
    "LEV-006 (ADR-005): session, API key and workspace routes never return another org's keys or members",
  );
  it.todo(
    "LEV-005: GET /v1/actions (list) returns only the caller's client and agent scope, on both sites",
  );
});

describePg("tenant leak — usage (LEV-008)", () => {
  const fixture = useApiFixture();

  it("GET /v1/usage counts only the caller's own org: not the other tenant's, and an agency parent sees its own unit, not its client's", async () => {
    const f = fixture();
    const usage = async (bearer: string) => {
      const r = await f.app.request("/v1/usage", {
        headers: { Authorization: `Bearer ${bearer}` },
      });
      expect(r.status).toBe(200);
      return ((await r.json()) as { actions: { used: number } }).actions.used;
    };
    const readA = await f.key(f.A.org, ["actions:read"], { agentId: f.A.agent });
    const readB = await f.key(f.B.org, ["actions:read"], { agentId: f.B.agent });
    const readParent = await f.key(f.parentOrg, ["actions:read"], { userId: f.parentUser });
    const start = [await usage(readA), await usage(readB), await usage(readParent)];
    expect(start).toEqual([0, 0, 0]);

    await f.prepare("A"); // one action of A (a client of the parent agency)
    await f.prepare("B"); // one of B
    const w = await f.open(f.keys.agentA, f.A.site, "second");
    const { workflow_id } = (await w.json()) as { workflow_id: string };
    expect(
      (await f.post("/v1/actions", f.keys.agentA, f.proposalBody(workflow_id), "two")).status,
    ).toBe(201);

    expect([await usage(readA), await usage(readB), await usage(readParent)]).toEqual([2, 1, 0]);
  });
});

describePg("tenant leak — policy (LEV-012, ADR-008 §5.7)", () => {
  const fixture = useApiFixture();
  const doc = (rules: unknown[]) => ({
    document: { schema: "levyrail.policy.v1", default: "REQUIRE_APPROVAL", rules },
  });
  const DENY = { id: "deny-cms", effect: "DENY", when: { action_type: ["cms.publish_post"] } };

  it("A cannot read, write or be decided by B's policy; the parent agency writes only its own; an agent key cannot write a policy", async () => {
    const f = fixture();
    const read = async (bearer: string) => {
      const r = await f.app.request("/v1/policy", {
        headers: { Authorization: `Bearer ${bearer}` },
      });
      expect(r.status).toBe(200);
      return (await r.json()) as { version: number | null; document_hash?: string };
    };
    const writerA = await f.key(f.A.org, ["policies:write"], { userId: f.A.user });
    const writerB = await f.key(f.B.org, ["policies:write"], { userId: f.B.user });
    const writerParent = await f.key(f.parentOrg, ["policies:write"], { userId: f.parentUser });
    const readParent = await f.key(f.parentOrg, ["actions:read"], { userId: f.parentUser });
    const readA = await f.key(f.A.org, ["actions:read"], { agentId: f.A.agent });
    const readB = await f.key(f.B.org, ["actions:read"], { agentId: f.B.agent });

    // B publishes a DENY: A neither sees it nor is decided by it.
    const b1 = await f.post("/v1/policy/versions", writerB, doc([DENY]));
    expect(b1.status).toBe(201);
    expect(await read(readA)).toEqual({ version: null });
    const a = await f.prepare("A");
    expect(a.policy).toMatchObject({ decision: "REQUIRE_APPROVAL", version: null });

    // The parent agency publishes a DENY for itself: its client A is not decided by it either.
    expect((await f.post("/v1/policy/versions", writerParent, doc([DENY]))).status).toBe(201);
    expect(await read(readA)).toEqual({ version: null });
    // … and a proposal A makes after the parent published is still decided without a policy
    // (C1, post-merge read of #687: the first proposal came before the parent's DENY).
    const later = await f.open(f.keys.agentA, f.A.site, "after-parent");
    expect(later.status).toBe(201);
    const { workflow_id: laterWorkflow } = (await later.json()) as { workflow_id: string };
    const afterParent = await f.post(
      "/v1/actions",
      f.keys.agentA,
      f.proposalBody(laterWorkflow),
      "after-parent",
    );
    expect(afterParent.status).toBe(201);
    expect(((await afterParent.json()) as { policy: unknown }).policy).toMatchObject({
      decision: "REQUIRE_APPROVAL",
      version: null,
    });

    // A publishes its own: version 1 of A, independent of B's version 1; B still reads its own.
    const a1 = await f.post("/v1/policy/versions", writerA, doc([]));
    expect(a1.status).toBe(201);
    const a1Body = (await a1.json()) as { version: number; document_hash: string };
    const b1Body = (await b1.json()) as { version: number; document_hash: string };
    expect([a1Body.version, b1Body.version]).toEqual([1, 1]);
    expect((await read(readA)).document_hash).toBe(a1Body.document_hash);
    expect((await read(readB)).document_hash).toBe(b1Body.document_hash);
    expect((await read(readParent)).version).toBe(1);
    expect((await read(readParent)).document_hash).not.toBe(a1Body.document_hash);
    const b = await f.prepare("B");
    expect(b.policy).toMatchObject({ decision: "DENY", version: 1 });

    // An agent key cannot write a policy (an agent key with actions:read is the person check's case).
    for (const agent of [readA, readB]) {
      const r = await f.post("/v1/policy/versions", agent, doc([DENY]));
      expect(r.status).toBe(403);
      expect(await r.json()).toMatchObject({ code: "wrong_principal_kind" });
    }

    const rows = await f.pg.admin.select().from(policies);
    expect(rows.map((r) => [r.orgId, r.version]).sort()).toEqual(
      [
        [f.A.org, 1],
        [f.B.org, 1],
        [f.parentOrg, 1],
      ].sort(),
    );
  });
});

describePg("tenant leak — API key revocation by session (LEV-006, ADR-005 §2.9)", () => {
  const SECRET = "s".repeat(40);

  it("the agency, a sibling client and another tenant get the 404 of a missing id and revoke nothing", async () => {
    const pg = await freshPostgres();
    try {
      const app = createApp({
        db: pg.app,
        apiKey: { pepper: "p".repeat(40) },
        session: { sessionSecret: SECRET },
      });
      const signIn = async (org: string, name: string) => {
        const person = randomUUID();
        const user = randomUUID();
        const id = randomUUID();
        const { secret, secretHash } = newSessionSecret();
        await pg.admin.execute(
          sql`insert into people (id, email) values (${person}::uuid, ${`${name}-${id.slice(0, 8)}@example.com`})`,
        );
        await pg.admin.execute(
          sql`insert into users (id, org_id, display_name, person_id) values (${user}::uuid, ${org}::uuid, ${name}, ${person}::uuid)`,
        );
        await pg.admin.execute(sql`
          insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
          select ${id}::uuid, ${org}::uuid, ${user}::uuid, ${person}::uuid, ${secretHash}, ${"0".repeat(64)},
                 t.c, t.c + interval '8 hours'
          from (select clock_timestamp() as c) t`);
        return {
          Cookie: `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}`,
          "X-CSRF-Token": csrfToken(SECRET, id),
        };
      };
      const parent = await createOrg(pg.admin, "P", "platform");
      const p = await signIn(parent, "pat");
      const a = await signIn(await createOrg(pg.admin, "A", "seller", parent), "ann");
      const a2 = await signIn(await createOrg(pg.admin, "A2", "seller", parent), "amy");
      const b = await signIn(await createOrg(pg.admin, "B", "seller"), "bob");

      const mint = async (who: Record<string, string>, name: string) => {
        const res = await app.request("/v1/api-keys", {
          method: "POST",
          headers: { ...who, "Content-Type": "application/json" },
          body: JSON.stringify({ kind: "agent", agent_name: name }),
        });
        expect(res.status).toBe(201);
        return ((await res.json()) as { id: string }).id;
      };
      const revoke = (who: Record<string, string>, id: string) =>
        app.request(`/v1/api-keys/${id}/revoke`, { method: "POST", headers: who });
      const revoked = async () =>
        (
          await pg.adminPool.query<{ id: string }>(
            "select id from api_keys where revoked_at is not null order by id",
          )
        ).rows.map((r) => r.id);
      const events = async () =>
        (await pg.adminPool.query<{ n: number }>("select count(*)::int as n from auth_events"))
          .rows[0]?.n;
      const sameAnswer = async (foreign: Response, absent: Response) => {
        expect(absent.status).toBe(404);
        expect(foreign.status).toBe(404);
        expect(foreign.headers.get("content-type")).toBe(absent.headers.get("content-type"));
        expect(await foreign.text()).toBe(await absent.text());
      };

      const keyA = await mint(a, "agent-a");
      const keyB = await mint(b, "agent-b");
      const before = await revoked();
      const eventsBefore = await events();
      for (const [key, others] of [
        [keyA, [p, a2, b]],
        [keyB, [p, a, a2]],
      ] as const)
        for (const who of others)
          await sameAnswer(await revoke(who, key), await revoke(who, missingId));
      expect(await revoked()).toEqual(before);
      expect(await events()).toBe(eventsBefore);

      // Control: each owner revokes its own key.
      expect((await revoke(a, keyA)).status).toBe(200);
      expect((await revoke(b, keyB)).status).toBe(200);
      expect(await revoked()).toEqual([...before, keyA, keyB].sort());
    } finally {
      await pg.close();
    }
  });
});
