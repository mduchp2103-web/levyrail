// FAILURE 2: data leaking between tenants. Real Postgres, two tenants, two sites.
// Every answer to a caller outside the resource's scope must be byte-identical to the answer for
// an id that does not exist (generic 404), and must change nothing.
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { OpenWorkflowResponse, ProposeActionResponse } from "@levyrail/contracts";
import {
  actionAgents,
  actionEvents,
  actionObservations,
  actions,
  approvals,
  claimJobs,
  connectConnectorAccount,
  costEntries,
  costEvents,
  costReservations,
  executionReports,
  executionTokens,
  idempotencyKeys,
  jobs,
  policies,
  redeemChatLinkCode,
  runTokenExpiry,
  sealConnectorSecret,
  startChatLink,
  usageRecords,
  withOrg,
} from "@levyrail/db";
import { sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { json, missingId, personFor, useApiFixture } from "./api-fixture.js";
import {
  delegatedWorld,
  proposeDelegated,
  report,
  succeeded,
  PAST_SHORT_TOKEN_MS,
  wait,
  withToken,
} from "./delegated.js";
import { describePg } from "../adversarial/fixture.js";
import { tenant } from "../../packages/db/test/action-fixtures.js";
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
  "GET /v1/actions/{id}/evidence-pack": get((id) => `/v1/actions/${id}/evidence-pack`),
  "GET /v1/actions/{id}/confirmations": get((id) => `/v1/actions/${id}/confirmations`),
  "POST /v1/actions/{id}/cancel": (f, bearer, id) => Promise.resolve(f.cancel(bearer, id)),
  "POST /v1/approvals/{action_id}/decision": (f, bearer, id, hash) =>
    Promise.resolve(f.decide(bearer, id, hash)),
  // ADR-020 §3.5 (spec §4.1b): a fresh Idempotency-Key per call, the body the route needs.
  "POST /v1/actions/{id}/undo": (f, bearer, id) =>
    Promise.resolve(f.post(`/v1/actions/${id}/undo`, bearer, {}, `sweep-${randomUUID()}`)),
};
/** Session-only routes (a key is refused), swept in their own block below. */
const sweptBySession = new Set([
  "POST /v1/actions/{id}/publication",
  // ADR-034 §3: apps/api/test/confirmation-routes.pg.test.ts.
  "POST /v1/actions/{id}/confirmations",
  "POST /v1/verifications/{id}/confirmations",
  "POST /v1/api-keys/{id}/revoke",
  "DELETE /v1/connectors/accounts/{id}",
  "GET /v1/connectors/accounts/{id}/public-links",
  "POST /v1/chat/identities/{id}/confirm",
  "DELETE /v1/chat/identities/{id}",
  // ADR-004d: apps/api/test/budget-open.pg.test.ts (another org's owner, a sibling's, the account's).
  "POST /v1/budget/held/{operation_id}/settle",
  "POST /v1/budget/blocks/{block_id}/clear",
]);
/**
 * Sign-in with a provider (ADR-011 §2.2): the parameter names a provider of a closed list
 * (`google`, `github`), not a tenant's resource, so there is no other tenant's id to try. Its flow
 * is bound to the browser by a cookie and swept in apps/api/test/auth/oauth-login-*.pg.test.ts.
 */
const providerParameter = new Set([
  "POST /v1/auth/oauth/{provider}/start",
  "GET /v1/auth/oauth/{provider}/callback",
]);
/** The delegated routes (LEV-012, ADR-007), swept on delegated actions in their own block below. */
const sweptDelegated = new Set([
  "POST /v1/actions/{id}/execution-token",
  "POST /v1/actions/{id}/result",
  "POST /v1/actions/{id}/resolution",
]);
/**
 * ADR-032 §3.2: a verification is not an action, so the generic sweep (which reads an action's id)
 * does not fit. Its real sweep is apps/api/test/verifications-create.pg.test.ts, case "a read is
 * the credential's own": another tenant's agent key and owner key, another agent of the same org,
 * an unknown id and a non-uuid all give the generic `not_found` 404, while the owner's own reads
 * answer 200 (C4 OK verify-served). `POST /v1/verifications/{id}/publication`:
 * apps/api/test/verification-publication-route.pg.test.ts, case "another org's verification is the
 * same 404 as an unknown or malformed one, and nothing is written" (B's admin session, for both
 * `true` and `false`, gets the 404 of an unknown and a malformed id byte for byte; no row and no
 * event for A; each org's own admin gets its 200), and case "is session only" (an agent key of
 * either org is refused before any lookup) (C4 OK 8067466163).
 */
// The pack of a verification (ADR-034 §4.1): apps/api/test/evidence-pack-verification.pg.test.ts.
// Its confirmations (ADR-034 §3): apps/api/test/confirmation-routes.pg.test.ts.
const sweptVerifications = new Set([
  "GET /v1/verifications/{id}",
  "GET /v1/verifications/{id}/evidence-pack",
  "POST /v1/verifications/{id}/publication",
  "GET /v1/verifications/{id}/confirmations",
]);
// The request to the client (ADR-034 §3.2): apps/api/test/confirmation-requests.pg.test.ts.
const sweptRequests = new Set([
  "POST /v1/actions/{id}/confirmation-requests",
  "POST /v1/verifications/{id}/confirmation-requests",
]);
/**
 * The public receipt (ADR-005 §2.11, api-spec §6.6): no credential, so no tenant to cross; the
 * id is the capability (a 22-character secret, looked up with no org in the session). Its real
 * sweep is apps/api/test/public-receipt-route.pg.test.ts: a withdrawn or replaced id, an id that
 * was never published, a malformed id (an action id among them) and a sandbox or ineligible
 * action's id all give the answer of an unknown id, byte for byte, and B's id shows only B's action.
 * The public verification (ADR-032 §3.6a) has the same sweep in
 * apps/api/test/public-verification-route.pg.test.ts.
 */
// The public evidence pack (ADR-034 §4.1): apps/api/test/evidence-pack-routes.pg.test.ts.
const publicById = new Set([
  "GET /public/receipts/{public_id}",
  "GET /public/receipts/{public_id}/evidence-pack",
  "GET /public/verifications/{public_id}",
]);
/**
 * Planned routes the API does not serve yet: no answer, so nothing to leak. The block below fails
 * as soon as one is served; it then moves to a sweep table (tests/critical is C4's: ask C4).
 */
const notServed = [
  // Connector sign-in (ADR-011 §2.5): its callback will bind an org, so it moves to a sweep when
  // it is served.
  "POST /v1/connectors/oauth/{provider}/start",
  "GET /v1/connectors/oauth/{provider}/callback",
  // ADR-017 (spec §6.3b): planned by C3 in #1306; C2's route PR moves it to `sweptBySession`
  // (another org's user id, a personless user and an unknown id give the same generic 404).
  "PUT /v1/members/{user_id}/role",
  // ADR-028 §2.6 (spec §4.19): planned by C3 in #1538; C2's route PR moves them to
  // `sweptBySession` (another org's endpoint or event, and an unknown id, give the same 404).
  "POST /v1/webhooks/endpoints/{id}/state",
  "POST /v1/webhooks/endpoints/{id}/test",
  "POST /v1/webhooks/deliveries/{event_id}/resend",
  // ADR-035 §6.1 (spec §6.6e): planned by C3 in ADR-035 PR 1; public, no credential and no
  // tenant data. C2's route PR (ADR-035 PR 6) moves them to a public sweep like `publicById`.
  "GET /public/anchors/{period}",
  "GET /public/anchors/{period}.tst",
  "GET /public/anchors/{period}.root",
] as const;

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
    expect(withParameter).toEqual(expect.arrayContaining([...providerParameter]));
    for (const route of providerParameter) expect(route).toMatch(/\/\{provider\}\//);
    expect(withParameter).toEqual(expect.arrayContaining([...sweptDelegated]));
    expect(withParameter).toEqual(expect.arrayContaining([...publicById]));
    expect(withParameter).toEqual(expect.arrayContaining([...sweptVerifications]));
    expect(withParameter).toEqual(expect.arrayContaining([...sweptRequests]));
  });

  // No it.todo after 17 Dec 2026 (README): a new route with a path parameter fails here until it
  // is put in a sweep table, with a real call, by C4.
  it("every route with a path parameter is in a sweep table (a new route fails until swept)", () => {
    const unswept = withParameter.filter(
      (r) =>
        !(r in swept) &&
        !sweptBySession.has(r) &&
        !providerParameter.has(r) &&
        !sweptDelegated.has(r) &&
        !publicById.has(r) &&
        !sweptVerifications.has(r) &&
        !sweptRequests.has(r) &&
        !(notServed as readonly string[]).includes(r),
    );
    expect(unswept).toEqual([]);
  });

  it.each(Object.keys(swept))(
    "%s: other tenant and parent agency get the 404 of a missing id",
    async (route) => {
      const f = fixture();
      const call = swept[route];
      if (!call) throw new Error("unreachable");
      const a = await f.prepare("A");
      const b = await f.prepare("B");
      const all = ["actions:read", "receipts:read", "actions:write", "workflows:write"] as const;
      const human = ["actions:read", "receipts:read", "approvals:decide"] as const;
      const isHumanRoute = route.includes("/decision");
      // The undo checks the role before the lookup (ADR-017 §2.2): the agency's outsider is an
      // approver with a person, so the call reaches the lookup (C4 OK undo-sweep).
      const isUndoRoute = route.endsWith("/undo");
      const parentApprover = async () => {
        const [person, user] = [randomUUID(), randomUUID()];
        await f.pg.admin.execute(
          sql`insert into people (id, email) values (${person}::uuid, ${`sweep-${user.slice(0, 8)}@example.com`})`,
        );
        await f.pg.admin.execute(
          sql`insert into users (id, org_id, display_name, person_id, role) values (${user}::uuid, ${f.parentOrg}::uuid, 'Agency approver', ${person}::uuid, 'approver')`,
        );
        return f.key(f.parentOrg, human, { userId: user });
      };
      const outsiders = {
        "tenant B (own id works)": isHumanRoute
          ? await f.key(f.B.org, human, { userId: f.B.user })
          : await f.key(f.B.org, all, { agentId: f.B.agent }),
        "parent agency": isUndoRoute
          ? await parentApprover()
          : await f.key(f.parentOrg, human, { userId: f.parentUser }),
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
      // A refused undo leaves no reverse row.
      expect(after.filter((row) => row.undoesActionId === a.action_id)).toEqual([]);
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

/** A refused call answers exactly like a missing id: status, content type and body, byte for byte. */
const sameAnswer = async (foreign: Response, absent: Response, who = "") => {
  expect(absent.status, who).toBe(404);
  expect(foreign.status, who).toBe(404);
  expect(foreign.headers.get("content-type"), who).toBe(absent.headers.get("content-type"));
  expect(await foreign.text(), who).toBe(await absent.text());
};

describePg("tenant leak — delegated routes (LEV-012, ADR-007 §5.2, §5.10, §5.15)", () => {
  const fixture = useApiFixture();
  const agentScopes = ["workflows:write", "actions:write"] as const;

  /**
   * Everything the database holds about one action, the money and idempotency rows of its org, and
   * all usage: a refused call changes none of it.
   */
  const footprint = async (f: Fixture, id: string) => {
    const of = <T extends { actionId: string | null }>(rows: T[]) =>
      rows.filter((r) => r.actionId === id);
    const action = (await f.pg.admin.select().from(actions)).find((r) => r.id === id);
    const org = <T extends { orgId: string }>(rows: T[]) =>
      rows.filter((r) => r.orgId === action?.orgId);
    return JSON.stringify(
      {
        action,
        reservations: org(await f.pg.admin.select().from(costReservations)),
        costEvents: org(await f.pg.admin.select().from(costEvents)),
        costEntries: org(await f.pg.admin.select().from(costEntries)),
        observations: of(await f.pg.admin.select().from(actionObservations)),
        idempotency: org(await f.pg.admin.select().from(idempotencyKeys)),
        tokens: of(await f.pg.admin.select().from(executionTokens)),
        reports: of(await f.pg.admin.select().from(executionReports)),
        events: of(await f.pg.admin.select().from(actionEvents)),
        jobs: of(await f.pg.admin.select().from(jobs)),
        usage: await f.pg.admin.select().from(usageRecords),
      },
      (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v),
    );
  };

  /** A delegated action of A whose token expired with no report: UNKNOWN (ADR-007 §2.4). */
  const unknownOfA = async (f: Fixture, idem: string) => {
    const { id } = await withToken(f, "A", idem, 1);
    await wait(PAST_SHORT_TOKEN_MS);
    const claimed = await claimJobs(f.pg.app, new Date(), 60, 10, ["token_expiry"]);
    const job = claimed.find((j) => j.actionId === id);
    if (job === undefined) throw new Error("no due token_expiry job for A's action");
    const run = await withOrg(f.pg.app, job.orgId, (tx) => runTokenExpiry(tx, job, new Date()));
    expect(run).toBe("expired");
    return id;
  };

  /** A client org beside A under the same parent agency, with its own agent and person. */
  const siblingOfA = async (f: Fixture) =>
    tenant(
      f.pg.admin,
      "A2",
      2,
      await createOrg(f.pg.admin, "Client A2", "seller", f.parentOrg),
      await personFor(f.pg, "a2"),
    );
  const parentAgent = async (f: Fixture) => {
    const r = await f.pg.adminPool.query<{ id: string }>(
      "select id from action_agents where org_id = $1",
      [f.parentOrg],
    );
    expect(r.rows).toHaveLength(1);
    return r.rows[0]?.id ?? "";
  };

  interface DelegatedRoute {
    /** The route takes a person's key (an operator's decision), not an agent's. */
    readonly human: boolean;
    /** A's action in the state where the route acts, and its token if it has one. */
    readonly setup: (f: Fixture) => Promise<{ id: string; token: string }>;
    readonly call: (f: Fixture, bearer: string, id: string, token: string) => Promise<Response>;
    /** The answer A's own key gets afterwards: the route was live, the outsiders were refused. */
    readonly own: number;
  }
  const routes: Record<string, DelegatedRoute> = {
    "POST /v1/actions/{id}/execution-token": {
      human: false,
      setup: async (f) => ({ id: await proposeDelegated(f, "A", "leak"), token: "" }),
      call: (f, bearer, id) =>
        Promise.resolve(f.post(`/v1/actions/${id}/execution-token`, bearer, {}, randomUUID())),
      own: 201,
    },
    "POST /v1/actions/{id}/result": {
      human: false,
      setup: (f) => withToken(f, "A", "leak"),
      call: (f, bearer, id, token) =>
        Promise.resolve(
          f.post(`/v1/actions/${id}/result`, bearer, succeeded(token, "leak"), randomUUID()),
        ),
      own: 201,
    },
    "POST /v1/actions/{id}/resolution": {
      human: true,
      setup: async (f) => ({ id: await unknownOfA(f, "leak"), token: "" }),
      call: (f, bearer, id) =>
        Promise.resolve(
          f.post(`/v1/actions/${id}/resolution`, bearer, {
            resolution: "confirmed_not_written",
            note: "the provider console shows no send",
          }),
        ),
      own: 200,
    },
  };

  it("the delegated sweep table is the set of delegated routes", () => {
    expect(Object.keys(routes).sort()).toEqual([...sweptDelegated].sort());
  });

  it.each(Object.keys(routes))(
    "%s: tenant B, the parent agency, a sibling client (and, for an agent route, another agent of A) get the 404 of a missing id; nothing changes",
    async (name) => {
      const f = fixture();
      const route = routes[name];
      if (route === undefined) throw new Error("unreachable");
      await delegatedWorld(f);
      const a = await route.setup(f);
      const sibling = await siblingOfA(f);
      const outsiders: Record<string, string> = route.human
        ? {
            "tenant B": f.keys.humanB,
            "parent agency": f.keys.parent,
            "sibling client": await f.key(sibling.org, ["approvals:decide"], {
              userId: sibling.user,
            }),
          }
        : {
            "tenant B": f.keys.agentB,
            "parent agency": await f.key(f.parentOrg, agentScopes, {
              agentId: await parentAgent(f),
            }),
            "sibling client": await f.key(sibling.org, agentScopes, { agentId: sibling.agent }),
            "another agent of A": f.keys.secondAgentA,
          };
      const before = await footprint(f, a.id);
      for (const [who, bearer] of Object.entries(outsiders))
        await sameAnswer(
          await route.call(f, bearer, a.id, a.token),
          await route.call(f, bearer, missingId, a.token),
          who,
        );
      expect(await footprint(f, a.id)).toBe(before);
      // Control: A's own key on the same action gets the real answer.
      const owner = route.human ? f.keys.humanA : f.keys.agentA;
      expect((await route.call(f, owner, a.id, a.token)).status).toBe(route.own);
      expect(await footprint(f, a.id)).not.toBe(before);
    },
  );

  it("§5.2 a token of another tenant or another action gets the generic 404, byte for byte; the right token still works", async () => {
    const f = fixture();
    await delegatedWorld(f);
    const a = await withToken(f, "A", "p1");
    const a2 = await withToken(f, "A", "p2");
    const b = await withToken(f, "B", "p1");
    const ids = [a.id, a2.id, b.id];
    const before = await Promise.all(ids.map((id) => footprint(f, id)));
    const cases = [
      ["B's key, A's token, B's own action", "B", b.id, a.token],
      ["A's key, B's token, A's own action", "A", a.id, b.token],
      ["B's key and token, A's action", "B", a.id, b.token],
      ["A's key, the token of A's other action", "A", a2.id, a.token],
    ] as const;
    for (const [who, side, id, token] of cases)
      await sameAnswer(
        await report(f, side, id, succeeded(token), `${who}-1`),
        await report(f, side, missingId, succeeded(token), `${who}-2`),
        who,
      );
    expect(await Promise.all(ids.map((id) => footprint(f, id)))).toEqual(before);
    // Control: each token on its own action, from its own key.
    expect((await report(f, "A", a.id, succeeded(a.token), "own-a")).status).toBe(201);
    expect((await report(f, "A", a2.id, succeeded(a2.token, 2), "own-a2")).status).toBe(201);
    expect((await report(f, "B", b.id, succeeded(b.token, 3), "own-b")).status).toBe(201);
  });

  it("§5.10 a provider_request_id reported by two tenants is recorded for each, in either order; neither learns of the other", async () => {
    const f = fixture();
    await delegatedWorld(f);
    const a1 = await withToken(f, "A", "p1");
    const a2 = await withToken(f, "A", "p2");
    const b1 = await withToken(f, "B", "p1");
    const b2 = await withToken(f, "B", "p2");
    // The proof is `recorded` for each and one usage row per org below; the substring checks only
    // guard against an answer that starts echoing more than the caller's own items.
    const recorded = async (r: Response, foreign: readonly string[]) => {
      expect(r.status).toBe(201);
      const text = await r.text();
      expect(JSON.parse(text)).toMatchObject({ cost: { items: [{ status: "recorded" }] } });
      for (const s of foreign) expect(text).not.toContain(s);
    };
    // B first, then A, with B's own amount; then A first, then B, on another id.
    await recorded(await report(f, "B", b1.id, succeeded(b1.token, "one", 777_777n), "r"), []);
    await recorded(await report(f, "A", a1.id, succeeded(a1.token, "one"), "r"), [b1.id, "777777"]);
    await recorded(await report(f, "A", a2.id, succeeded(a2.token, "two"), "r"), []);
    await recorded(await report(f, "B", b2.id, succeeded(b2.token, "two", 777_777n), "r"), [
      a2.id,
      "100000",
    ]);
    const usage = await f.pg.admin.select().from(usageRecords);
    const of = (org: string) =>
      usage
        .filter((u) => u.orgId === org)
        .map((u) => [u.providerRequestId, String(u.amountMicros)])
        .sort();
    expect(of(f.A.org)).toEqual([
      ["req-one", "100000"],
      ["req-two", "100000"],
    ]);
    expect(of(f.B.org)).toEqual([
      ["req-one", "777777"],
      ["req-two", "777777"],
    ]);
  });

  it("§5.15 an operator decision on A's UNKNOWN action by the parent agency or a sibling client is refused; A's person settles it", async () => {
    const f = fixture();
    await delegatedWorld(f, ["A"]);
    const id = await unknownOfA(f, "p1");
    const sibling = await siblingOfA(f);
    const operators = {
      "parent agency": f.keys.parent,
      "sibling client": await f.key(sibling.org, ["approvals:decide"], { userId: sibling.user }),
      "tenant B": f.keys.humanB,
    };
    const resolve = (bearer: string, target: string, resolution: string) =>
      Promise.resolve(
        f.post(`/v1/actions/${target}/resolution`, bearer, { resolution, note: "n" }),
      );
    const before = await footprint(f, id);
    for (const [who, bearer] of Object.entries(operators))
      for (const resolution of ["confirmed_not_written", "confirmed_executed"])
        await sameAnswer(
          await resolve(bearer, id, resolution),
          await resolve(bearer, missingId, resolution),
          `${who} ${resolution}`,
        );
    expect(await footprint(f, id)).toBe(before);
    const own = await resolve(f.keys.humanA, id, "confirmed_executed");
    expect(own.status).toBe(200);
    expect(await json(own)).toMatchObject({ execution_status: "SUCCEEDED" });
  });
});

describePg("tenant leak — the list of actions (GET /v1/actions, served since LEV-005 §3.2)", () => {
  const fixture = useApiFixture();
  interface Page {
    data: { action_id: string }[];
    next_cursor: string | null;
  }

  it("another tenant, the parent agency and the other kind of key see none of A's actions on any page, nor with A's cursor", async () => {
    const f = fixture();
    // A has two actions, so that its first page of one has a cursor; B has one.
    const a1 = await f.prepare("A");
    const w = await f.open(f.keys.agentA, f.A.site, "workflow-2");
    expect(w.status).toBe(201);
    const second = await f.post(
      "/v1/actions",
      f.keys.agentA,
      f.proposalBody(OpenWorkflowResponse.parse(await json(w)).workflow_id),
      "proposal-2",
    );
    expect(second.status).toBe(201);
    const a2 = ProposeActionResponse.parse(await json(second));
    const b = await f.prepare("B");
    const ofA = [a1.action_id, a2.action_id];

    const page = async (bearer: string, query: string): Promise<Page> => {
      const r = await f.app.request(`/v1/actions${query}`, {
        headers: { Authorization: `Bearer ${bearer}` },
      });
      expect(r.status, query).toBe(200);
      return (await r.json()) as Page;
    };
    /** Every id of every page, one row per page, from an optional first cursor. */
    const all = async (bearer: string, first?: string) => {
      const ids: string[] = [];
      let cursor = first;
      for (let guard = 0; guard < 20; guard++) {
        const p = await page(bearer, `?limit=1${cursor === undefined ? "" : `&cursor=${cursor}`}`);
        ids.push(...p.data.map((row) => row.action_id));
        if (p.next_cursor === null) return ids;
        cursor = p.next_cursor;
      }
      throw new Error("the list did not end");
    };

    const read = ["actions:read"] as const;
    const mine = await f.key(f.A.org, read, { userId: f.A.user });
    const outsiders = {
      "tenant B, agent key": await f.key(f.B.org, read, { agentId: f.B.agent }),
      "tenant B, human key": await f.key(f.B.org, read, { userId: f.B.user }),
      "parent agency": await f.key(f.parentOrg, read, { userId: f.parentUser }),
      // The fixture has no sandbox action, so only this direction is swept here; a real key
      // against sandbox actions is in apps/api/test/actions-list.test.ts.
      "A's own agent, sandbox key": await f.key(f.A.org, read, {
        agentId: f.A.agent,
        sandbox: true,
      }),
    };
    const before = await f.pg.admin.select().from(actions);

    // A's own person sees both, and the first page of one carries a cursor.
    expect((await all(mine)).sort()).toEqual([...ofA].sort());
    const cursorOfA = (await page(mine, "?limit=1")).next_cursor;
    expect(cursorOfA).not.toBeNull();

    for (const [who, bearer] of Object.entries(outsiders)) {
      for (const first of [undefined, cursorOfA ?? undefined]) {
        const seen = await all(bearer, first);
        for (const id of ofA) expect(seen, who).not.toContain(id);
      }
      // One unpaged read too, compared as text: no id of A anywhere in the answer.
      const text = JSON.stringify(await page(bearer, ""));
      for (const id of ofA) expect(text, who).not.toContain(id);
    }
    // The outsiders are not simply shown nothing: B's keys list B's own action.
    expect(await all(outsiders["tenant B, agent key"])).toEqual([b.action_id]);
    expect(await all(outsiders["tenant B, human key"])).toEqual([b.action_id]);
    expect(await all(outsiders["parent agency"])).toEqual([]);
    expect(await all(outsiders["A's own agent, sandbox key"])).toEqual([]);

    expect(await f.pg.admin.select().from(actions)).toEqual(before);
  });
});

describePg("tenant leak — planned routes are not served yet", () => {
  const fixture = useApiFixture();

  it("the not-served list names only routes the OpenAPI document has", () => {
    const all = Object.entries(spec.paths).flatMap(([path, item]) =>
      Object.keys(item).map((m) => `${m.toUpperCase()} ${path}`),
    );
    expect(all).toEqual(expect.arrayContaining([...notServed]));
  });

  it.each(notServed)(
    "%s answers like a route that does not exist, for every tenant (LEV-005: no list of actions to leak yet)",
    async (route) => {
      const f = fixture();
      const a = await f.prepare("A");
      const [method = "GET", path = ""] = route.split(" ");
      const keys = [
        await f.key(f.A.org, ["actions:read", "receipts:read", "actions:write"], {
          agentId: f.A.agent,
        }),
        await f.key(f.B.org, ["actions:read", "receipts:read", "actions:write"], {
          agentId: f.B.agent,
        }),
        f.keys.parent,
      ];
      const ask = (p: string, bearer: string) =>
        Promise.resolve(
          f.app.request(p, {
            method,
            headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" },
            ...(method === "GET" ? {} : { body: "{}" }),
          }),
        );
      // Not in the app's route table (a route answering a generic 404 would pass the body check).
      const pattern = path.replace(/\{([a-z_]+)\}/g, ":$1");
      // Control: the table names a served route of the same shape this way.
      expect(
        f.app.routes.some((r) => r.method === "POST" && r.path === "/v1/actions/:id/result"),
      ).toBe(true);
      expect(
        f.app.routes.filter((r) => r.method === method && r.path === pattern),
        route,
      ).toEqual([]);
      for (const bearer of keys) {
        // The app's answer to a path it has no route for, with that path as its instance.
        const nowhere = (await (await ask("/v1/no-such-route", bearer)).json()) as object;
        const target = path.replace(/\{[a-z_]+\}/, a.action_id);
        const served = await ask(target, bearer);
        // Served now: add it to a sweep table above (tests/critical is C4's area).
        expect(served.status, route).toBe(404);
        // Under /public/receipts/ the id is the capability, so the 404 does not echo the path.
        const hidden = path.startsWith("/public/receipts/");
        if (hidden) expect(served.headers.get("cache-control"), route).toBe("no-store");
        expect(await served.json(), route).toEqual(
          hidden
            ? Object.fromEntries(Object.entries(nowhere).filter(([k]) => k !== "instance"))
            : { ...nowhere, instance: target },
        );
      }
    },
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

  /** The app with sessions, and a signed-in person of `org`: their cookie and CSRF headers. */
  const sessionWorld = (pg: Awaited<ReturnType<typeof freshPostgres>>) => {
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
        sql`insert into people (id, email) values (${person}::uuid, ${`${name.toLowerCase()}-${id.slice(0, 8)}@example.com`})`,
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
    const mint = async (who: Record<string, string>, name: string) => {
      const res = await app.request("/v1/api-keys", {
        method: "POST",
        headers: { ...who, "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "agent", agent_name: name }),
      });
      expect(res.status).toBe(201);
      return ((await res.json()) as { id: string }).id;
    };
    return { app, signIn, mint };
  };

  it("the agency, a sibling client and another tenant get the 404 of a missing id and revoke nothing", async () => {
    const pg = await freshPostgres();
    try {
      const { app, signIn, mint } = sessionWorld(pg);
      const parent = await createOrg(pg.admin, "P", "platform");
      const p = await signIn(parent, "pat");
      const a = await signIn(await createOrg(pg.admin, "A", "seller", parent), "ann");
      const a2 = await signIn(await createOrg(pg.admin, "A2", "seller", parent), "amy");
      const b = await signIn(await createOrg(pg.admin, "B", "seller"), "bob");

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

  it("LEV-006: GET /v1/session and GET /v1/api-keys show the caller's own org only (agency, sibling client, other tenant)", async () => {
    const pg = await freshPostgres();
    try {
      const { app, signIn, mint } = sessionWorld(pg);
      const parent = await createOrg(pg.admin, "P", "platform");
      const orgs = {
        P: parent,
        A: await createOrg(pg.admin, "A", "seller", parent),
        S: await createOrg(pg.admin, "S", "seller", parent),
        B: await createOrg(pg.admin, "B", "seller"),
      };
      const people = Object.fromEntries(
        await Promise.all(
          Object.entries(orgs).map(async ([name, org]) => [
            name,
            await signIn(org, `person-${name}`),
          ]),
        ),
      ) as Record<keyof typeof orgs, Record<string, string>>;
      const minted: Record<string, string[]> = {};
      for (const name of Object.keys(orgs) as (keyof typeof orgs)[])
        minted[name] = [
          await mint(people[name], `agent-${name}-1`),
          await mint(people[name], `agent-${name}-2`),
        ];
      const read = async (path: string, who: Record<string, string>) => {
        const r = await app.request(path, { headers: who });
        expect(r.status, path).toBe(200);
        return r.text();
      };

      for (const name of Object.keys(orgs) as (keyof typeof orgs)[]) {
        const keys = JSON.parse(await read("/v1/api-keys", people[name])) as {
          data: { id: string }[];
        };
        expect(keys.data.map((k) => k.id).sort(), name).toEqual([...(minted[name] ?? [])].sort());
        const session = await read("/v1/session", people[name]);
        expect((JSON.parse(session) as { org: { id: string } }).org.id).toBe(orgs[name]);
        // Neither answer names another org, its people or its keys.
        const text = (await read("/v1/api-keys", people[name])) + session;
        for (const other of (Object.keys(orgs) as (keyof typeof orgs)[]).filter(
          (o) => o !== name,
        )) {
          expect(text, `${name} sees ${other}`).not.toContain(orgs[other]);
          expect(text, `${name} sees ${other}`).not.toContain(`person-${other}`);
          // The address is stored in lower case.
          expect(text, `${name} sees ${other}`).not.toContain(`person-${other.toLowerCase()}-`);
          expect(text, `${name} sees ${other}`).not.toContain(`agent-${other}-`);
          for (const id of minted[other] ?? [])
            expect(text, `${name} sees ${other}`).not.toContain(id);
        }
      }
    } finally {
      await pg.close();
    }
  });
});

describePg("tenant leak — session routes of connectors and chat (F1 §5b, F2 §4.15)", () => {
  const SECRET = "s".repeat(40);
  const codeKey = new Uint8Array(32).fill(7);
  const connectorKey = { id: "k1", key: Buffer.alloc(32, 9) };
  const hex = (s: string) => createHash("sha256").update(s).digest("hex");

  /** A signed-in person of `org`: their user id, cookie and CSRF headers. */
  const person = async (
    pg: Awaited<ReturnType<typeof freshPostgres>>,
    org: string,
    name: string,
  ) => {
    const personId = randomUUID();
    const user = randomUUID();
    const id = randomUUID();
    const { secret, secretHash } = newSessionSecret();
    await pg.admin.execute(
      sql`insert into people (id, email) values (${personId}::uuid, ${`${name}-${id.slice(0, 8)}@example.com`})`,
    );
    await pg.admin.execute(
      sql`insert into users (id, org_id, display_name, person_id) values (${user}::uuid, ${org}::uuid, ${name}, ${personId}::uuid)`,
    );
    await pg.admin.execute(sql`
      insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
      select ${id}::uuid, ${org}::uuid, ${user}::uuid, ${personId}::uuid, ${secretHash}, ${"0".repeat(64)},
             t.c, t.c + interval '8 hours'
      from (select clock_timestamp() as c) t`);
    return {
      org,
      user,
      headers: {
        Cookie: `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}`,
        "X-CSRF-Token": csrfToken(SECRET, id),
      },
    };
  };
  type Person = Awaited<ReturnType<typeof person>>;
  /**
   * The same answer as for a missing id. Some routes echo the request path in `instance`: the
   * caller's own input, so the id is put back before the bytes are compared.
   */
  const sameAs = async (foreign: Response, absent: Response, id: string, who: string) => {
    expect(absent.status, who).toBe(404);
    expect(foreign.status, who).toBe(404);
    expect(foreign.headers.get("content-type"), who).toBe(absent.headers.get("content-type"));
    expect((await foreign.text()).replaceAll(id, missingId), who).toBe(await absent.text());
  };

  /** The world: an agency P with clients A and A2, a tenant B, and a second person of A. */
  const world = async () => {
    const pg = await freshPostgres();
    const app = createApp({
      db: pg.app,
      apiKey: { pepper: "p".repeat(40) },
      session: { sessionSecret: SECRET },
      chat: { codeKey },
      connectors: {
        key: connectorKey,
        get: () => Promise.reject(new Error("no provider call in this test")),
      },
    });
    const parent = await createOrg(pg.admin, "P", "platform");
    const orgA = await createOrg(pg.admin, "A", "seller", parent);
    const people = {
      a: await person(pg, orgA, "ann"),
      aOther: await person(pg, orgA, "abe"),
      a2: await person(pg, await createOrg(pg.admin, "A2", "seller", parent), "amy"),
      b: await person(pg, await createOrg(pg.admin, "B", "seller"), "bob"),
      p: await person(pg, parent, "pat"),
    };
    const call = (method: "POST" | "DELETE", path: string, who: Person) =>
      app.request(path, { method, headers: who.headers });
    return { pg, people, call, app };
  };

  /** A pending chat identity of `who`, made the way the webhook makes it. */
  const pendingIdentity = async (
    pg: Awaited<ReturnType<typeof freshPostgres>>,
    who: Person,
    externalId: string,
  ) => {
    await withOrg(pg.app, who.org, (tx) =>
      startChatLink(tx, {
        userId: who.user,
        provider: "telegram",
        codeHmac: hex(externalId),
        ttlSeconds: 600,
      }),
    );
    expect(
      await redeemChatLinkCode(pg.app, {
        provider: "telegram",
        externalId,
        destination: externalId,
        destinationLabel: `@u${externalId}`,
        codeHmac: hex(externalId),
      }),
    ).toBe("pending");
    const rows = await pg.adminPool.query<{ id: string }>(
      "select id from chat_identities where user_id = $1",
      [who.user],
    );
    const id = rows.rows[0]?.id;
    if (id === undefined) throw new Error("no identity");
    return id;
  };
  const identities = async (pg: Awaited<ReturnType<typeof freshPostgres>>) =>
    (
      await pg.adminPool.query<{ id: string; state: string; revoked_at: Date | null }>(
        "select id, state, revoked_at from chat_identities order by id",
      )
    ).rows;

  it("a chat identity: another person of the same org, the agency, a sibling client and another tenant get the 404 of a missing id and change nothing", async () => {
    const { pg, people, call } = await world();
    try {
      const mine = await pendingIdentity(pg, people.a, "7001");
      const theirs = await pendingIdentity(pg, people.b, "7002");
      const before = await identities(pg);
      for (const [id, outsiders] of [
        [mine, [people.aOther, people.a2, people.b, people.p]],
        [theirs, [people.a, people.aOther, people.a2, people.p]],
      ] as const)
        for (const who of outsiders)
          for (const [method, path] of [
            ["POST", (x: string) => `/v1/chat/identities/${x}/confirm`],
            ["DELETE", (x: string) => `/v1/chat/identities/${x}`],
          ] as const)
            await sameAs(
              await call(method, path(id), who),
              await call(method, path(missingId), who),
              id,
              `${method} ${who.user}`,
            );
      expect(await identities(pg)).toEqual(before);

      // Control: each owner confirms, then revokes, their own.
      expect((await call("POST", `/v1/chat/identities/${mine}/confirm`, people.a)).status).toBe(
        200,
      );
      expect((await call("DELETE", `/v1/chat/identities/${theirs}`, people.b)).status).toBe(200);
      const after = new Map((await identities(pg)).map((i) => [i.id, i]));
      expect(after.get(mine)?.state).toBe("live");
      expect(after.get(theirs)?.state).toBe("revoked");
    } finally {
      await pg.close();
    }
  });

  it("a connector account: the agency, a sibling client and another tenant get the 404 of a missing id and revoke nothing", async () => {
    const { pg, people, call } = await world();
    try {
      const account = async (who: Person) => {
        const id = randomUUID();
        await connectConnectorAccount(pg.app, who.org, {
          id,
          userId: who.user,
          provider: "stripe",
          label: "Stripe",
          host: null,
          sealed: sealConnectorSecret(
            connectorKey,
            { orgId: who.org, accountId: id, provider: "stripe", host: null },
            `rk_test_${who.user.slice(0, 8)}`,
          ),
        });
        return id;
      };
      const revoked = async () =>
        (
          await pg.adminPool.query<{ id: string }>(
            "select id from connector_accounts where revoked_at is not null order by id",
          )
        ).rows.map((r) => r.id);
      const accountA = await account(people.a);
      const accountB = await account(people.b);
      const before = await revoked();
      for (const [id, outsiders] of [
        [accountA, [people.a2, people.b, people.p]],
        [accountB, [people.a, people.a2, people.p]],
      ] as const)
        for (const who of outsiders)
          await sameAs(
            await call("DELETE", `/v1/connectors/accounts/${id}`, who),
            await call("DELETE", `/v1/connectors/accounts/${missingId}`, who),
            id,
            who.user,
          );
      expect(await revoked()).toEqual(before);

      // Control: each org revokes its own.
      expect((await call("DELETE", `/v1/connectors/accounts/${accountA}`, people.a)).status).toBe(
        200,
      );
      expect((await call("DELETE", `/v1/connectors/accounts/${accountB}`, people.b)).status).toBe(
        200,
      );
      expect(await revoked()).toEqual([...before, accountA, accountB].sort());
    } finally {
      await pg.close();
    }
  });
  it("publishing a receipt: the agency, a sibling client and another tenant get the 404 of a missing id and write nothing", async () => {
    const { pg, people, app } = await world();
    try {
      const publish = (id: string, who: Person, on: boolean) =>
        app.request(`/v1/actions/${id}/publication`, {
          method: "POST",
          headers: { ...who.headers, "Content-Type": "application/json" },
          body: JSON.stringify({ public: on }),
        });
      const rows = async () =>
        (await pg.adminPool.query("select id from receipt_publications")).rows.length;
      // An action of A that is not publishable (no verification yet): the foreigners must not be
      // able to tell it from a missing id, and its own org gets the 409 of "not publishable".
      const key = randomUUID();
      const agent = (
        await pg.admin.insert(actionAgents).values({ orgId: people.a.org, name: "w" }).returning()
      )[0];
      const [action] = await withOrg(pg.app, people.a.org, (tx) =>
        tx
          .insert(actions)
          .values({
            orgId: people.a.org,
            type: "http.request",
            agentId: agent?.id ?? "",
            idempotencyKey: key,
            fingerprint: hex(key),
            targetKind: "generic",
            executionMode: "delegated",
            snapshotSchema: "levyrail.action.v1",
            snapshotHash: hex(`snap:${key}`),
            expiresAt: new Date(Date.now() + 3_600_000),
          })
          .returning(),
      );
      const id = action?.id ?? "";
      expect(id).not.toBe("");
      for (const who of [people.p, people.a2, people.b])
        for (const on of [true, false])
          await sameAs(
            await publish(id, who, on),
            await publish(missingId, who, on),
            id,
            `${who.user} ${String(on)}`,
          );
      expect(await rows()).toBe(0);

      // Control: its own org reaches the action (409: nothing verified yet) and writes nothing.
      const own = await publish(id, people.a, true);
      expect(own.status).toBe(409);
      expect(await rows()).toBe(0);
    } finally {
      await pg.close();
    }
  });
});
