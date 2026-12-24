// REAL POSTGRES, ADR-032 §3.2 and §6: `POST /v1/verifications` and `GET /v1/verifications/{id}` under
// role levyrail_app. Two tenants (A, B), each with a Notion account, an agent and a person. What is
// proved: the tenant comes from the credential only; another org's account is a 404 and stores
// nothing; the object rules and `since` window refuse before anything is stored; a replay is the
// same record and a changed body is a 409; a sandbox key and a viewer are refused; `expected` is
// never stored as sent nor echoed; and a read never shows another org's record.
import { randomUUID } from "node:crypto";
import { type Adapter, AdapterPayloadError, createRegistry } from "@levyrail/actions-core";
import { notionCreatePageAdapter, notionUpdatePageAdapter } from "@levyrail/connectors-verified";
import {
  type ApiKeyScope,
  actionAgents,
  claimVerificationJobs,
  createApiKey,
  recordVerificationRead,
  revokeConnectorAccount,
} from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import { type Org, verificationWorld } from "../../../packages/db/test/verification-fixtures.js";
import {
  CSRF_HEADER,
  SESSION_COOKIE,
  csrfToken,
  newSessionSecret,
  sealSession,
} from "../src/auth/session-cookie.js";
import { createApp } from "../src/index.js";
import { PEPPER, call } from "./actions-harness.js";

const KEY = new Uint8Array(32).fill(7);
const OTHER_KEY = new Uint8Array(32).fill(9);
const SESSION_SECRET = "s".repeat(40);

const PAGE = "0190a1b2-c3d4-4e5f-8a6b-7c8d9e0f1a2b";
const PAGE_UNDASHED = PAGE.replaceAll("-", "").toUpperCase();
const OBJ = "0190a1b2-c3d4-4e5f-8a6b-7c8d9e0f1a30";
const OBJ_201 = "0190a1b2-c3d4-4e5f-8a6b-7c8d9e0f1a31";
const OBJ_OTHER = "0190a1b2-c3d4-4e5f-8a6b-7c8d9e0f1a32";
const OTHER_PAGE = "0190a1b2-c3d4-4e5f-8a6b-7c8d9e0f1a2c";
// The real Notion adapters (create: object from the caller; update: object in the payload), and a
// stub of the third rule, found by a key: no connector declares it yet.
const BY_KEY: Adapter = {
  ...notionCreatePageAdapter,
  types: ["test.by_key"],
  verify_only: {
    provider: "shopify",
    rule: { kind: "by_key", objectKeyOf: (p) => (typeof p.handle === "string" ? p.handle : null) },
  },
  prepare: (p) => {
    if (typeof p.handle !== "string") throw new AdapterPayloadError("invalid_handle", "$.handle");
    return { payload_schema: "test.by_key.v1", payload: { handle: p.handle }, target: null };
  },
};
// A type of a per-store provider: refused until the verify rule can name the store (C4's S1).
const PER_STORE: Adapter = {
  ...BY_KEY,
  types: ["test.per_store"],
  verify_only: {
    provider: "woocommerce",
    rule: { kind: "by_key", objectKeyOf: (p) => (typeof p.handle === "string" ? p.handle : null) },
  },
};
const REGISTRY = createRegistry([
  notionCreatePageAdapter,
  notionUpdatePageAdapter,
  BY_KEY,
  PER_STORE,
]);

const NOW = () => new Date();
const minutes = (n: number) => new Date(Date.now() + n * 60_000).toISOString();

describePg("POST /v1/verifications (ADR-032 §3.2, real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: ReturnType<typeof verificationWorld>;
  let app: ReturnType<typeof createApp>;
  let unwired: ReturnType<typeof createApp>;
  let noKey: ReturnType<typeof createApp>;
  let other: ReturnType<typeof createApp>;

  beforeAll(async () => {
    pgx = await freshPostgres();
    w = verificationWorld(pgx, "Rt");
    const base = { db: pgx.app, apiKey: { pepper: PEPPER }, now: NOW };
    const wired = {
      ...base,
      registry: REGISTRY,
      verifyWait: { syncWaitMs: 150, pollMs: 10 },
      session: { sessionSecret: SESSION_SECRET },
    };
    app = createApp({ ...wired, verifyHashKey: KEY });
    other = createApp({ ...wired, verifyHashKey: OTHER_KEY });
    noKey = createApp(wired);
    unwired = createApp(base);
  });
  afterAll(async () => {
    await pgx.close();
  });

  const agentKey = async (o: Org, scopes: ApiKeyScope[] = ["actions:write", "actions:read"], sandbox = false) =>
    (await createApiKey(pgx.admin, o.org, scopes, { pepper: PEPPER, agentId: o.agent, ...(sandbox ? { sandbox: true } : {}) })).key; // prettier-ignore
  const personKey = async (o: Org, role: string) =>
    (await createApiKey(pgx.admin, o.org, ["approvals:decide", "actions:read"], { pepper: PEPPER, userId: await w.person(o, role) })).key; // prettier-ignore

  const body = (o: Org, over: Record<string, unknown> = {}) => ({
    type: "notion.create_page",
    account: o.notion,
    expected: { parent: { page_id: PAGE }, title: "Launch notes secret-title" },
    object: { id: OBJ },
    since: minutes(-5),
    ...over,
  });
  const post = (
    a: ReturnType<typeof createApp>,
    key: string,
    b: unknown,
    idem = `k-${randomUUID()}`,
  ) => call(a, "POST", "/v1/verifications", key, b, idem);
  const problem = async (r: Response) => ({
    status: r.status,
    code: ((await r.json()) as { code?: string }).code,
  });
  const stored = (o: Org) =>
    queryRows<{ n: string }>(
      pgx.admin,
      sql`select count(*)::text as n from verifications where org_id = ${o.org}::uuid`,
    ).then((r) => Number(r[0]?.n));

  it("a new verification is a 202 in A's name, with no verdict and no echo of `expected`", async () => {
    const [a, b] = await w.pair();
    const r = await post(app, await agentKey(a), body(a));
    expect(r.status).toBe(202);
    const text = await r.text();
    expect(text).not.toContain("secret-title");
    const v = JSON.parse(text) as Record<string, unknown>;
    expect(v).toMatchObject({
      state: "reading",
      verdict: null,
      type: "notion.create_page",
      provider: "notion",
      account: a.notion,
      object_id: OBJ,
      since_by: "caller",
      tier: "lite",
      signature: null,
      cost: { state: "known", amount_micros: "0" },
    });
    const [row] = await queryRows<Record<string, unknown>>(
      pgx.admin,
      sql`select org_id, agent_id, api_key_id, expected_sha256, payload::text as payload from verifications where id = ${String(v.verification_id)}::uuid`,
    );
    expect(row).toMatchObject({ org_id: a.org, agent_id: a.agent });
    expect(row?.expected_sha256).toMatch(/^[0-9a-f]{64}$/);
    // what the judge compares against is the adapter's payload, never the request's `expected`
    // in the form the worker rebuilds its snapshot from (`payload_schema` and `payload`, no target)
    expect(JSON.parse(String(row?.payload))).toEqual({
      payload_schema: notionCreatePageAdapter.prepare({
        parent: { page_id: PAGE },
        title: "x",
      }).payload_schema,
      payload: { parent: { page_id: PAGE }, title: "Launch notes secret-title" },
    });
    expect(await stored(b)).toBe(0);
  });

  it("the same `expected` hashes differently per org and per key, and is never the plain hash", async () => {
    const [a, b] = await w.pair();
    const ka = await agentKey(a);
    const kb = await agentKey(b);
    const same = { parent: { page_id: PAGE }, title: "Launch notes secret-title" };
    const hash = async (app2: ReturnType<typeof createApp>, k: string, o: Org) => {
      const r = await post(app2, k, body(o, { expected: same }));
      const id = ((await r.json()) as { verification_id: string }).verification_id;
      return (
        await queryRows<{ h: string }>(
          pgx.admin,
          sql`select expected_sha256 as h from verifications where id = ${id}::uuid`,
        )
      )[0]?.h;
    };
    const ha = await hash(app, ka, a);
    const hb = await hash(app, kb, b);
    const ha2 = await hash(other, ka, a);
    expect(ha).not.toBe(hb);
    expect(ha).not.toBe(ha2);
  });

  it("a worker's verdict inside the wait is a 201 with a Location and a pending signature", async () => {
    const [a] = await w.pair();
    const key = await agentKey(a);
    const slow = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      now: NOW,
      registry: REGISTRY,
      verifyHashKey: KEY,
      verifyWait: { syncWaitMs: 3_000, pollMs: 20 },
    });
    const pending = post(slow, key, body(a, { object: { id: OBJ_201 } }));
    let job: Awaited<ReturnType<typeof claimVerificationJobs>>[number] | undefined;
    for (let i = 0; i < 100 && job === undefined; i++) {
      job = (await claimVerificationJobs(pgx.worker, 100, 60)).find((j) => j.objectId === OBJ_201);
      if (job === undefined) await new Promise((r) => setTimeout(r, 20));
    }
    expect(job?.orgId).toBe(a.org);
    await recordVerificationRead(pgx.worker, { jobId: job?.jobId ?? "", claimToken: job?.claimToken ?? "" }, {
      checks: [{ check: "connector_read", result: "pass", code: null, evidence: { status: 200 }, checkedAt: new Date() }],
      verdict: "VERIFIED", code: null, failed: null, matchedBy: "reported", objectKey: null,
    }); // prettier-ignore
    const r = await pending;
    expect(r.status).toBe(201);
    const v = (await r.json()) as Record<string, unknown>;
    expect(r.headers.get("Location")).toBe(`/v1/verifications/${String(v.verification_id)}`);
    expect(v).toMatchObject({ state: "done", verdict: "VERIFIED", code: null, matched_by: "reported", signature: "pending" }); // prettier-ignore
    expect(typeof v.decided_at).toBe("string");
  });

  it("a replay is a 200 of the same record and counts nothing; a changed body is a 409", async () => {
    const [a] = await w.pair();
    const key = await agentKey(a);
    const idem = `replay-${randomUUID()}`;
    // one body: `since` is part of it, so a body built twice is two bodies
    const same = body(a);
    const first = await post(app, key, same, idem);
    const again = await post(app, key, same, idem);
    expect(first.status).toBe(202);
    expect(again.status).toBe(200);
    expect(((await again.json()) as { verification_id: string }).verification_id).toBe(
      ((await first.json()) as { verification_id: string }).verification_id,
    );
    expect(await stored(a)).toBe(1);
    expect(
      await problem(await post(app, key, body(a, { object: { id: OBJ_OTHER } }), idem)),
    ).toEqual({
      status: 409,
      code: "idempotency_key_mismatch",
    });
    expect(await stored(a)).toBe(1);
  });

  it("the tenant is the credential's: another org's account is a 404 and nothing is stored", async () => {
    const [a, b] = await w.pair();
    const key = await agentKey(a);
    expect(await problem(await post(app, key, body(a, { account: b.notion })))).toEqual({
      status: 404,
      code: "not_found",
    });
    expect(await problem(await post(app, key, body(a, { account: randomUUID() })))).toEqual({
      status: 404,
      code: "not_found",
    });
    expect([await stored(a), await stored(b)]).toEqual([0, 0]);
    // a body that names a tenant, an agent or a key is refused, not ignored (rule 2)
    for (const field of ["org_id", "agent_id", "api_key_id", "client_id"]) {
      const r = await post(app, key, { ...body(a), [field]: b.org });
      expect(await problem(r)).toEqual({ status: 400, code: "validation_failed" });
    }
    expect([await stored(a), await stored(b)]).toEqual([0, 0]);
  });

  it("the credential's account is the org's live one for the type's provider, never picked by the worker", async () => {
    const [a, b] = await w.pair();
    const key = await agentKey(a);
    const accountOf = async (o: Org) =>
      (
        await queryRows<{ account_id: string | null }>(
          pgx.admin,
          sql`select account_id from verifications where org_id = ${o.org}::uuid order by created_at desc limit 1`,
        )
      )[0]?.account_id;
    // none named: the org's own Notion account, never B's
    expect((await post(app, key, body(a, { account: undefined }))).status).toBe(202);
    expect(await accountOf(a)).toBe(a.notion);
    // named: the org's account of another provider is not the type's account: a 404, nothing stored
    expect(await problem(await post(app, key, body(a, { account: a.slack })))).toEqual({
      status: 404,
      code: "not_found",
    });
    expect(await stored(a)).toBe(1);
    // revoked (reconnect pending): nothing named stores no account, and the named one is a 404
    await revokeConnectorAccount(pgx.app, a.org, { userId: a.user, accountId: a.notion });
    expect((await post(app, key, body(a, { account: undefined, expected: { parent: { page_id: PAGE }, title: "after revoke" } }))).status).toBe(202); // prettier-ignore
    expect(await accountOf(a)).toBeNull();
    expect(await problem(await post(app, key, body(a, { account: a.notion })))).toEqual({
      status: 404,
      code: "not_found",
    });
    // B's data is untouched by A's calls
    expect(await stored(b)).toBe(0);
  });

  it("refuses before storing: key, scope, sandbox, type, payload, object rule, account and since", async () => {
    const [a] = await w.pair();
    const key = await agentKey(a);
    const refused = async (r: Response, status: number, code: string) => {
      expect(await problem(r)).toEqual({ status, code });
    };
    // no Idempotency-Key header
    await refused(
      await call(app, "POST", "/v1/verifications", key, body(a)),
      400,
      "idempotency_key_missing",
    );
    // a key without the scope
    await refused(
      await post(app, await agentKey(a, ["receipts:read"]), body(a)),
      403,
      "forbidden_scope",
    );
    // a sandbox key signs no receipt
    await refused(await post(app, await agentKey(a, ["actions:write"], true), body(a)), 422, "sandbox_not_verifiable"); // prettier-ignore
    // no credential
    expect((await app.request("/v1/verifications", { method: "POST" })).status).toBe(401);
    // types
    await refused(
      await post(app, key, body(a, { type: "http.request" })),
      422,
      "type_not_verifiable",
    );
    await refused(
      await post(app, key, body(a, { type: "notion.nope" })),
      422,
      "type_not_verifiable",
    );
    // the adapter's own refusal of `expected`
    await refused(
      await post(app, key, body(a, { expected: { parent: { page_id: PAGE }, title: 5 } })),
      422,
      "invalid_payload",
    );
    // object rules: from_caller, in_payload, by_key
    await refused(await post(app, key, body(a, { object: undefined })), 422, "object_required");
    const upd = {
      type: "notion.update_page",
      expected: { page_id: PAGE, properties: { Status: "Done" } },
    };
    await refused(
      await post(app, key, body(a, { ...upd, object: { id: OTHER_PAGE } })),
      422,
      "object_mismatch",
    );
    expect((await post(app, key, body(a, { ...upd, object: { id: PAGE } }))).status).toBe(202);
    expect((await post(app, key, body(a, { ...upd, object: undefined }))).status).toBe(202);
    const shop = { type: "test.by_key", account: undefined, expected: { handle: "h" } };
    await refused(
      await post(app, key, body(a, { ...shop, object: { id: "x" } })),
      422,
      "object_not_accepted",
    );
    // expected.account against account
    await refused(await post(app, key, body(a, { expected: { parent: { page_id: PAGE }, title: "t", account: randomUUID() } })), 422, "account_mismatch"); // prettier-ignore
    // since: at most 7 days back, at most 60 seconds ahead, three fraction digits
    await refused(
      await post(app, key, body(a, { since: minutes(-8 * 24 * 60) })),
      422,
      "invalid_since",
    );
    await refused(await post(app, key, body(a, { since: minutes(3) })), 422, "invalid_since");
    await refused(
      await post(app, key, body(a, { since: "2026-12-23T09:00:00Z" })),
      400,
      "validation_failed",
    );
    await refused(await post(app, key, body(a, { since: undefined })), 400, "validation_failed");
    // 3 stored: the two accepted update_page calls and none of the refused ones
    expect(await stored(a)).toBe(2);
  });

  it("ids are compared in the provider's one spelling: undashed upper case matches, a non-id is 422", async () => {
    const [a] = await w.pair();
    const key = await agentKey(a);
    const upd = {
      type: "notion.update_page",
      expected: { page_id: PAGE, properties: { Status: "Done" } },
    };
    const r = await post(app, key, body(a, { ...upd, object: { id: PAGE_UNDASHED } }));
    expect(r.status).toBe(202);
    expect(((await r.json()) as { object_id: string }).object_id).toBe(PAGE);
    // from the caller: stored in the canonical spelling too
    const c = await post(app, key, body(a, { object: { id: PAGE_UNDASHED } }));
    expect(((await c.json()) as { object_id: string }).object_id).toBe(PAGE);
    expect(await problem(await post(app, key, body(a, { object: { id: "not-a-page" } })))).toEqual({
      status: 422,
      code: "invalid_payload",
    });
    expect(await stored(a)).toBe(2);
  });

  it("a person: approver and above, a replay under `user:<id>:<key>`, a viewer is 403", async () => {
    const [a, b] = await w.pair();
    const approver = await personKey(a, "approver");
    const idem = `person-${randomUUID()}`;
    const same = body(a);
    const first = await post(app, approver, same, idem);
    expect(first.status).toBe(202);
    const id = ((await first.json()) as { verification_id: string }).verification_id;
    expect((await post(app, approver, same, idem)).status).toBe(200);
    const [row] = await queryRows<Record<string, unknown>>(
      pgx.admin,
      sql`select agent_id, created_by_user_id, idempotency_key from verifications where id = ${id}::uuid`,
    );
    expect(row?.agent_id).toBeNull();
    expect(row?.created_by_user_id).toEqual(expect.any(String));
    expect(row?.idempotency_key).toBe(`user:${String(row?.created_by_user_id)}:${idem}`);
    expect(await problem(await post(app, await personKey(a, "viewer"), body(a)))).toEqual({
      status: 403,
      code: "insufficient_role",
    });
    // a human key goes by its own scope: `actions:write` alone is not enough, even for an owner (C4 8002161518)
    const writeOnly = (
      await createApiKey(pgx.admin, a.org, ["actions:write", "actions:read"], {
        pepper: PEPPER,
        userId: await w.person(a, "owner"),
      })
    ).key;
    expect(await problem(await post(app, writeOnly, body(a)))).toEqual({
      status: 403,
      code: "forbidden_scope",
    });
    // an agent's key may not use the person's namespace
    expect(await problem(await post(app, await agentKey(a), body(a), "user:x:y"))).toEqual({
      status: 400,
      code: "validation_failed",
    });
    expect(await stored(b)).toBe(0);
  });

  it("without the registry, or without the hash key, the answer is 503 and nothing is stored", async () => {
    const [a] = await w.pair();
    const key = await agentKey(a);
    for (const a2 of [unwired, noKey]) {
      expect(await problem(await post(a2, key, body(a)))).toEqual({ status: 503, code: "service_unavailable" }); // prettier-ignore
    }
    expect(await stored(a)).toBe(0);
  });

  it("a read is the credential's own: B and a parent's agent find nothing of A's", async () => {
    const [a, b] = await w.pair();
    const ka = await agentKey(a);
    const id = ((await (await post(app, ka, body(a))).json()) as { verification_id: string }).verification_id; // prettier-ignore
    const get = (k: string, i: string) => call(app, "GET", `/v1/verifications/${i}`, k);
    const mine = await get(ka, id);
    expect(mine.status).toBe(200);
    expect(await mine.text()).not.toContain("secret-title");
    expect(await problem(await get(await agentKey(b), id))).toEqual({
      status: 404,
      code: "not_found",
    });
    expect(await problem(await get(await personKey(b, "owner"), id))).toEqual({ status: 404, code: "not_found" }); // prettier-ignore
    expect((await get(await personKey(a, "viewer"), id)).status).toBe(200);
    expect(await problem(await get(ka, "not-a-uuid"))).toEqual({ status: 404, code: "not_found" });
    expect(await problem(await get(ka, randomUUID()))).toEqual({ status: 404, code: "not_found" });
    // a key that may read actions reads too; a key with no such scope does not
    const readOnly = await agentKey(a, ["actions:read"]);
    expect((await get(readOnly, id)).status).toBe(200);
    expect(await problem(await get(await agentKey(a, ["receipts:read"]), id))).toEqual({ status: 403, code: "forbidden_scope" }); // prettier-ignore
  });
  it("another agent of the same org finds nothing; a body naming another org in `external` changes nothing", async () => {
    const [a, b] = await w.pair();
    const ka = await agentKey(a);
    // `external` is the caller's own text: stored as given, never used to find or authorise anything
    const external = { source: "n8n", action_id: b.org, trace_id: "ab".repeat(16) };
    const r = await post(app, ka, body(a, { external }));
    expect(r.status).toBe(202);
    const v = (await r.json()) as { verification_id: string; external: unknown };
    expect(v.external).toEqual(external);
    const [row] = await queryRows<{ org_id: string }>(
      pgx.admin,
      sql`select org_id from verifications where id = ${v.verification_id}::uuid`,
    );
    expect(row?.org_id).toBe(a.org);
    expect(await stored(b)).toBe(0);
    // a second agent of A: its key neither reads nor replays the first agent's record
    const [second] = await pgx.admin
      .insert(actionAgents)
      .values({ orgId: a.org, name: "second" })
      .returning({ id: actionAgents.id });
    const k2 = (
      await createApiKey(pgx.admin, a.org, ["actions:write", "actions:read"], {
        pepper: PEPPER,
        agentId: second?.id ?? "",
      })
    ).key;
    expect(
      await problem(await call(app, "GET", `/v1/verifications/${v.verification_id}`, k2)),
    ).toEqual({ status: 404, code: "not_found" });
  });

  it("the role is read at every call: an approver lowered to viewer gets 403 on the next one", async () => {
    const [a] = await w.pair();
    const user = await w.person(a, "approver");
    const key = (await createApiKey(pgx.admin, a.org, ["approvals:decide", "actions:read"], { pepper: PEPPER, userId: user })).key; // prettier-ignore
    expect((await post(app, key, body(a))).status).toBe(202);
    await pgx.admin.execute(sql`update users set role = 'viewer' where id = ${user}::uuid`);
    expect(await problem(await post(app, key, body(a)))).toEqual({
      status: 403,
      code: "insufficient_role",
    });
    expect(await stored(a)).toBe(1);
  });

  it("a type of a per-host provider is refused until its rule names the host", async () => {
    const [a] = await w.pair();
    const key = await agentKey(a);
    const r = await post(app, key, body(a, { type: "test.per_store", account: undefined, object: undefined, expected: { handle: "h" } })); // prettier-ignore
    expect(await problem(r)).toEqual({ status: 422, code: "type_not_verifiable" });
    expect(await stored(a)).toBe(0);
  });

  it("a replay is answered before the checks that time or the account change (§1.6)", async () => {
    const [a] = await w.pair();
    const key = await agentKey(a);
    // `since` just inside the 7-day window: the same call 3 s later is outside it, and is a 200
    const edge = body(a, { since: new Date(Date.now() - (7 * 86_400 - 2) * 1000).toISOString() });
    const idem = `edge-${randomUUID()}`;
    const first = await post(app, key, edge, idem);
    expect(first.status).toBe(202);
    await new Promise((r) => setTimeout(r, 3_000));
    const again = await post(app, key, edge, idem);
    expect(again.status).toBe(200);
    expect(((await again.json()) as { verification_id: string }).verification_id).toBe(
      ((await first.json()) as { verification_id: string }).verification_id,
    );
    // a new key with that `since` is refused by the database's window
    expect(await problem(await post(app, key, edge))).toEqual({
      status: 422,
      code: "invalid_since",
    });
    // the account revoked after the first call: the replay is still the stored answer, a changed
    // body under that key is a 409, and a new key naming the account is a 404
    const named = body(a, { expected: { parent: { page_id: PAGE }, title: "named account" } });
    const idem2 = `acct-${randomUUID()}`;
    expect((await post(app, key, named, idem2)).status).toBe(202);
    await revokeConnectorAccount(pgx.app, a.org, { userId: a.user, accountId: a.notion });
    expect((await post(app, key, named, idem2)).status).toBe(200);
    expect(await problem(await post(app, key, { ...named, tier: "full" }, idem2))).toEqual({
      status: 409,
      code: "idempotency_key_mismatch",
    });
    expect(await problem(await post(app, key, named))).toEqual({ status: 404, code: "not_found" });
  });

  it("`expected.account` must equal the body's account, also when the body names none (B's id is a 422)", async () => {
    const [a, b] = await w.pair();
    const key = await agentKey(a);
    const inner = (account: string) => ({
      parent: { page_id: PAGE },
      title: "t",
      account,
    });
    for (const [account, expected] of [
      [undefined, inner(b.notion)],
      [undefined, inner(a.notion)],
      [a.notion, inner(b.notion)],
    ] as const) {
      expect(await problem(await post(app, key, body(a, { account, expected })))).toEqual({
        status: 422,
        code: "account_mismatch",
      });
    }
    expect(await stored(a)).toBe(0);
    expect((await post(app, key, body(a, { expected: inner(a.notion) }))).status).toBe(202);
  });

  it("a value JCS cannot write (a lone surrogate) is a 422, not a 500", async () => {
    const [a] = await w.pair();
    const key = await agentKey(a);
    const r = await post(app, await agentKey(a), body(a, { expected: { parent: { page_id: PAGE }, title: "x\ud800" } })); // prettier-ignore
    expect(await problem(r)).toEqual({ status: 422, code: "invalid_payload" });
    expect(key).not.toBe("");
    expect(await stored(a)).toBe(0);
  });

  it("a person's session: approver and above, the role read at each call, CSRF required", async () => {
    const [a, b] = await w.pair();
    const session = async (o: Org, role: string) => {
      const user = await w.person(o, role);
      const [u] = await queryRows<{ person_id: string }>(
        pgx.admin,
        sql`select person_id from users where id = ${user}::uuid`,
      );
      const id = randomUUID();
      const { secret, secretHash } = newSessionSecret();
      await queryRows(
        pgx.admin,
        sql`insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
            select ${id}::uuid, ${o.org}::uuid, ${user}::uuid, ${u?.person_id ?? ""}::uuid, ${secretHash}, ${"0".repeat(64)},
                   x.c, x.c + interval '8 hours' from (select clock_timestamp() as c) x`,
      );
      return { user, cookie: `${SESSION_COOKIE}=${sealSession(SESSION_SECRET, id, secret)}`, csrf: csrfToken(SESSION_SECRET, id) }; // prettier-ignore
    };
    const send = (s: { cookie: string; csrf: string }, b: unknown, csrf = true) =>
      app.request("/v1/verifications", {
        method: "POST",
        headers: {
          Cookie: s.cookie,
          "Content-Type": "application/json",
          "Idempotency-Key": `"sess-${randomUUID()}"`,
          ...(csrf ? { [CSRF_HEADER]: s.csrf } : {}),
        },
        body: JSON.stringify(b),
      });
    const approver = await session(a, "approver");
    expect((await send(approver, body(a))).status).toBe(202);
    expect((await send(approver, body(a), false)).status).toBe(403);
    expect(await stored(a)).toBe(1);
    const [row] = await queryRows<Record<string, unknown>>(
      pgx.admin,
      sql`select agent_id, api_key_id, created_by_user_id from verifications where org_id = ${a.org}::uuid`,
    );
    expect(row?.agent_id).toBeNull();
    expect(row?.api_key_id).toBeNull();
    expect(row?.created_by_user_id).toBe(approver.user);
    expect(await problem(await send(await session(a, "viewer"), body(a)))).toEqual({
      status: 403,
      code: "insufficient_role",
    });
    // lowered at the next call
    await queryRows(
      pgx.admin,
      sql`update users set role = 'viewer' where id = ${approver.user}::uuid`,
    );
    expect(await problem(await send(approver, body(a)))).toEqual({
      status: 403,
      code: "insufficient_role",
    });
    // A's session with B's account is a 404 (tenant is the session's)
    const again = await session(a, "owner");
    expect(await problem(await send(again, body(a, { account: b.notion })))).toEqual({
      status: 404,
      code: "not_found",
    });
    expect(await stored(b)).toBe(0);
  });

  it("a key with a space is a 400 for an agent and for a person, never a 503 (T10)", async () => {
    const [a] = await w.pair();
    const agent = await agentKey(a);
    const person = await personKey(a, "approver");
    for (const k of [agent, person])
      for (const idem of ["my key 1", "a b"])
        expect(await problem(await post(app, k, body(a), idem))).toEqual({
          status: 400,
          code: "validation_failed",
        });
    expect(await stored(a)).toBe(0);
    expect((await post(app, agent, body(a), "abc")).status).toBe(202);
  });

  it("a person's key is at most 213 characters; an async call and a replay do not wait", async () => {
    const [a] = await w.pair();
    const person = await personKey(a, "approver");
    expect((await post(app, person, body(a), "p".repeat(213))).status).toBe(202);
    expect((await post(app, person, body(a), "q".repeat(214))).status).toBe(400);
    const patient = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      registry: REGISTRY,
      verifyHashKey: KEY,
      verifyWait: { syncWaitMs: 1_200, pollMs: 20 },
    });
    const key = await agentKey(a);
    const t0 = Date.now();
    const async1 = await post(patient, key, body(a, { wait: "async" }));
    expect(async1.status).toBe(202);
    expect(Date.now() - t0).toBeLessThan(600);
    const same = body(a, { object: { id: OBJ_OTHER } });
    const idem = `wait-${randomUUID()}`;
    expect((await post(patient, key, same, idem)).status).toBe(202); // waited the full 1.2 s
    const t1 = Date.now();
    expect((await post(patient, key, same, idem)).status).toBe(200);
    expect(Date.now() - t1).toBeLessThan(600);
  });
});
