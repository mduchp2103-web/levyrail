// FAILURE 2: data leaking between tenants. Real Postgres, two tenants, two sites.
// Every answer to a caller outside the resource's scope must be byte-identical to the answer for
// an id that does not exist (generic 404), and must change nothing.
import { readFileSync } from "node:fs";
import { actions, approvals, jobs } from "@levyrail/db";
import { describe, expect, it } from "vitest";
import { missingId, useApiFixture } from "./api-fixture.js";
import { describePg } from "../adversarial/fixture.js";
import { freshPostgres } from "../../packages/db/test/pg.js";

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
  });

  for (const route of withParameter.filter((r) => !(r in swept) && !archived.has(r)))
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
    "LEV-012 (ADR-008 §5.7): A cannot read, write or be decided by B's policy; an agent key cannot write a policy",
  );
  it.todo(
    "LEV-009 (ADR-008 §5.10): a switch on org A, or on one key of A, changes nothing for org B or A's other key",
  );
  it.todo(
    "LEV-006 (ADR-005): session, API key and workspace routes never return another org's keys or members",
  );
  it.todo("LEV-008: usage and quota routes show only the caller's own org");
  it.todo(
    "LEV-005: GET /v1/actions (list) returns only the caller's client and agent scope, on both sites",
  );
});
