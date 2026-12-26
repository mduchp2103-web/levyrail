// REAL POSTGRES, ADR-032 §3.2: attack cases for `POST` and `GET /v1/verifications` (C10, independent
// tester; the happy paths and the main refusals are in verifications-create.pg.test.ts). What is
// tried here: parallel replays (one record, never two), fields and headers that try to name a
// tenant, an agent or a verdict, hostile idempotency keys, error bodies that must not repeat
// `expected`, a foreign account that must not be told from a missing one, hostile `expected` (huge,
// deep, `__proto__`), other methods and paths, bad credentials, and a body on the way out that
// holds nothing but the contract's fields. Two tenants (A, B) throughout.
import { randomUUID } from "node:crypto";
import { createRegistry } from "@levyrail/actions-core";
import { notionCreatePageAdapter, notionUpdatePageAdapter } from "@levyrail/connectors-verified";
import { type ApiKeyScope, createApiKey, revokeApiKey, withOrg } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import { type Org, verificationWorld } from "../../../packages/db/test/verification-fixtures.js";
import { createApp } from "../src/index.js";
import { PEPPER, call } from "./actions-harness.js";

const KEY = new Uint8Array(32).fill(7);
const PAGE = "0190a1b2-c3d4-4e5f-8a6b-7c8d9e0f1a2b";
const OBJ = "0190a1b2-c3d4-4e5f-8a6b-7c8d9e0f1a30";
const SECRET = "secret-title-9f3a";
const REGISTRY = createRegistry([notionCreatePageAdapter, notionUpdatePageAdapter]);
const minutes = (n: number) => new Date(Date.now() + n * 60_000).toISOString();

/** What a verification may show (VerificationV1): nothing outside it, and never what was claimed. */
const SHOWN = new Set([
  "verification_id", "state", "type", "provider", "account", "object_id", "since", "since_by",
  "tier", "verdict", "code", "failed", "counts", "hint", "matched_by", "duplicate_of",
  "rechecks_of", "external", "cost", "signature", "created_at", "decided_at", "public", "public_id",
]); // prettier-ignore

describePg("POST and GET /v1/verifications under attack (ADR-032 §3.2, real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: ReturnType<typeof verificationWorld>;
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    pgx = await freshPostgres();
    w = verificationWorld(pgx, "Ra");
    app = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      now: () => new Date(),
      registry: REGISTRY,
      verifyWait: { syncWaitMs: 100, pollMs: 10 },
      verifyHashKey: KEY,
    });
  });
  afterAll(async () => {
    await pgx.close();
  });

  const agentKey = async (o: Org, scopes: ApiKeyScope[] = ["actions:write", "actions:read"]) =>
    (await createApiKey(pgx.admin, o.org, scopes, { pepper: PEPPER, agentId: o.agent })).key;
  const body = (o: Org, over: Record<string, unknown> = {}) => ({
    type: "notion.create_page",
    account: o.notion,
    expected: { parent: { page_id: PAGE }, title: `Launch ${SECRET}` },
    object: { id: OBJ },
    since: minutes(-5),
    wait: "async",
    ...over,
  });
  const stored = (o: Org) =>
    queryRows<{ n: string }>(
      pgx.admin,
      sql`select count(*)::text as n from verifications where org_id = ${o.org}::uuid`,
    ).then((r) => Number(r[0]?.n));
  const raw = (key: string | null, extra: Record<string, string>, b: unknown, path = "/v1/verifications", method = "POST") =>
    app.request(path, {
      method,
      headers: { ...(key !== null ? { Authorization: `Bearer ${key}` } : {}), "Content-Type": "application/json", ...extra },
      ...(b !== undefined ? { body: typeof b === "string" ? b : JSON.stringify(b) } : {}),
    }); // prettier-ignore
  const post = async (key: string, b: unknown, idem = `k-${randomUUID()}`) =>
    await call(app, "POST", "/v1/verifications", key, b, idem);

  it("twelve parallel calls with one key and one body make one record: one 202, eleven 200, the same id", async () => {
    const [a] = await w.pair();
    const key = await agentKey(a);
    const idem = `race-${randomUUID()}`;
    const one = body(a);
    const rs = await Promise.all(Array.from({ length: 12 }, () => post(key, one, idem)));
    const statuses = rs.map((r) => r.status).sort();
    expect(statuses.filter((s) => s === 202).length).toBe(1);
    expect(statuses.filter((s) => s === 200).length).toBe(11);
    const ids = new Set(
      await Promise.all(
        rs.map(async (r) => ((await r.json()) as { verification_id: string }).verification_id),
      ),
    );
    expect(ids.size).toBe(1);
    expect(await stored(a)).toBe(1);
  });

  it("twelve parallel calls with one key and different bodies: one record, the others 409, never two rows", async () => {
    const [a] = await w.pair();
    const key = await agentKey(a);
    const idem = `race2-${randomUUID()}`;
    const rs = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        post(
          key,
          body(a, { expected: { parent: { page_id: PAGE }, title: `t${String(i)}` } }),
          idem,
        ),
      ),
    );
    const by = (s: number) => rs.filter((r) => r.status === s).length;
    expect(by(202)).toBe(1);
    expect(by(409)).toBe(11);
    expect(await stored(a)).toBe(1);
  });

  it("two tenants may use the same key at once, each gets its own record", async () => {
    const [a, b] = await w.pair();
    const idem = `shared-${randomUUID()}`;
    const [ra, rb] = await Promise.all([
      post(await agentKey(a), body(a), idem),
      post(await agentKey(b), body(b), idem),
    ]);
    expect([ra.status, rb.status]).toEqual([202, 202]);
    const [ia, ib] = await Promise.all(
      [ra, rb].map(async (r) => ((await r.json()) as { verification_id: string }).verification_id),
    );
    expect(ia).not.toBe(ib);
    expect([await stored(a), await stored(b)]).toEqual([1, 1]);
  });

  it("fields that name a tenant, an agent, a state or a verdict are refused and nothing is stored", async () => {
    const [a, b] = await w.pair();
    const key = await agentKey(a);
    for (const extra of [
      { org_id: b.org },
      { agent_id: b.agent },
      { client_id: randomUUID() },
      { tenant: b.org },
      { state: "done" },
      { verdict: "VERIFIED" },
      { id: randomUUID() },
      { verification_id: randomUUID() },
      { since_by: "provider" },
      { decided_at: new Date().toISOString() },
      { signature: "x.y.z" },
      { cost: { state: "known", amount_micros: "0" } },
      JSON.parse(`{"__proto__":{"org_id":"${b.org}"}}`) as Record<string, unknown>,
      { "": 1 },
    ]) {
      const r = await post(key, { ...body(a), ...extra });
      expect([JSON.stringify(extra), r.status]).toEqual([JSON.stringify(extra), 400]);
      expect(await r.text()).not.toContain(SECRET);
    }
    expect([await stored(a), await stored(b)]).toEqual([0, 0]);
  });

  it("headers that name another tenant change nothing: the record is the credential's", async () => {
    const [a, b] = await w.pair();
    const key = await agentKey(a);
    const r = await raw(key, {
      "Idempotency-Key": `"h-${randomUUID()}"`, "X-Org-Id": b.org, "X-Levyrail-Org": b.org,
      "X-Tenant-Id": b.org, "X-Agent-Id": b.agent, "X-Forwarded-For": "10.0.0.1", Origin: "https://evil.example",
    }, body(a)); // prettier-ignore
    expect(r.status).toBe(202);
    const id = ((await r.json()) as { verification_id: string }).verification_id;
    const [row] = await queryRows<{ org_id: string; agent_id: string }>(
      pgx.admin,
      sql`select org_id, agent_id from verifications where id = ${id}::uuid`,
    );
    expect(row).toEqual({ org_id: a.org, agent_id: a.agent });
    expect(await stored(b)).toBe(0);
  });

  it("hostile idempotency keys are 4xx with nothing stored, never a 500; an agent cannot take the person's prefix", async () => {
    const [a] = await w.pair();
    const key = await agentKey(a);
    const bad: (string | undefined)[] = [
      undefined, "", '""', `"${"k".repeat(300)}"`, '"caf\u00e9"', "unquoted",
      `"user:${randomUUID()}:k"`, '"user:x"',
    ]; // prettier-ignore
    for (const idem of bad) {
      const r = await raw(key, idem === undefined ? {} : { "Idempotency-Key": idem }, body(a));
      expect([idem, r.status >= 400 && r.status < 500]).toEqual([idem, true]);
      expect(await r.text()).not.toContain(SECRET);
    }
    expect(await stored(a)).toBe(0);
  });

  it("a key with a space is a 4xx for an agent and for a person, never a 503; any other printable key is accepted (T10)", async () => {
    const [a] = await w.pair();
    const agent = await agentKey(a);
    const user = await w.person(a, "approver");
    const person = (await createApiKey(pgx.admin, a.org, ["approvals:decide", "actions:read"], { pepper: PEPPER, userId: user })).key; // prettier-ignore
    for (const k of [agent, person]) {
      for (const idem of ['"my key 1"', '"a b"', '" "', '" a"', '"a "']) {
        const r = await raw(k, { "Idempotency-Key": idem }, body(a));
        expect([idem, r.status]).toEqual([idem, 400]);
      }
      for (const idem of [
        `"ok-${randomUUID()}"`,
        '"a.b_c~d!e@f#g"',
        String.raw`"a\"q\\z"`, // an escaped quote and an escaped backslash
      ]) {
        const r = await raw(k, { "Idempotency-Key": idem }, body(a));
        expect([idem, r.status < 500]).toEqual([idem, true]);
      }
    }
  });

  it("a refusal never repeats `expected`: not for a bad payload, a bad type, a bad object or a bad since", async () => {
    const [a] = await w.pair();
    const key = await agentKey(a);
    const cases: Record<string, unknown>[] = [
      { expected: { parent: { page_id: "not-an-id" }, title: SECRET, extra: SECRET } },
      { expected: { title: SECRET } },
      { type: `notion.${SECRET}` },
      { object: { id: `${SECRET} ${SECRET}` } },
      { since: SECRET },
      { account: SECRET },
      { external: { source: SECRET } },
      { tier: SECRET },
      { expected: [SECRET] },
      { expected: SECRET },
    ];
    for (const over of cases) {
      const r = await post(key, body(a, over));
      expect([JSON.stringify(over).slice(0, 40), r.status >= 400 && r.status < 500]).toEqual([
        JSON.stringify(over).slice(0, 40),
        true,
      ]);
      const text = await r.text();
      expect([JSON.stringify(over).slice(0, 40), text.includes(SECRET)]).toEqual([
        JSON.stringify(over).slice(0, 40),
        false,
      ]);
    }
    expect(await stored(a)).toBe(0);
  });

  it("another org's account and a missing account are told apart by nothing", async () => {
    const [a, b] = await w.pair();
    const key = await agentKey(a);
    const foreign = await post(key, body(a, { account: b.notion }));
    const missing = await post(key, body(a, { account: randomUUID() }));
    const norm = async (r: Response) => {
      const j = (await r.json()) as Record<string, unknown>;
      return {
        status: r.status,
        ...Object.fromEntries(
          Object.entries(j).filter(([k]) =>
            ["code", "title", "detail", "type", "status"].includes(k),
          ),
        ),
      };
    };
    expect(await norm(foreign)).toEqual(await norm(missing));
    expect(foreign.status).toBe(404);
    expect(await stored(a)).toBe(0);
  });

  it("a record is read back as the contract shows it: no payload, no hash, no org, no agent, no key", async () => {
    const [a] = await w.pair();
    const key = await agentKey(a);
    const made = (await (await post(key, body(a))).json()) as { verification_id: string };
    const read = await call(app, "GET", `/v1/verifications/${made.verification_id}`, key);
    expect(read.headers.get("cache-control")).toBe("no-store");
    const text = await read.text();
    const json = JSON.parse(text) as Record<string, unknown>;
    expect(Object.keys(json).filter((k) => !SHOWN.has(k))).toEqual([]);
    for (const leak of [SECRET, a.org, a.agent, "sha256", "payload", "request_sha", "idempotency"])
      expect([leak, text.includes(leak)]).toEqual([leak, false]);
    expect(json["verdict"]).toBeNull();
    expect(json["state"]).not.toBe("done");
  });

  it("hostile `expected`: huge, deep, `__proto__`, odd numbers: a 4xx or an accepted record, never a 500, and nothing leaks", async () => {
    const [a] = await w.pair();
    const key = await agentKey(a);
    let deep: unknown = "x";
    for (let i = 0; i < 3000; i++) deep = { n: deep };
    const hostile: unknown[] = [
      { parent: { page_id: PAGE }, title: "x".repeat(2_000_000) },
      { parent: { page_id: PAGE }, title: "t", deep },
      JSON.parse('{"parent":{"page_id":"' + PAGE + '"},"title":"t","__proto__":{"admin":true}}'),
      { parent: { page_id: PAGE }, title: "t", n: 1e308 },
      { parent: { page_id: PAGE }, title: "\ud800" },
    ];
    for (const [i, expected] of hostile.entries()) {
      const r = await raw(
        key,
        { "Idempotency-Key": `"hx-${String(i)}-${randomUUID()}"` },
        JSON.stringify(body(a, { expected })),
      );
      expect([i, r.status < 500]).toEqual([i, true]);
      expect((await r.text()).includes("admin")).toBe(false);
    }
    const bytes = JSON.stringify(body(a)).length;
    const garbage = await raw(key, { "Idempotency-Key": '"g1"' }, `{"type":${"[".repeat(5000)}`);
    expect([garbage.status >= 400 && garbage.status < 500, bytes > 0]).toEqual([true, true]);
  });

  it("other methods and paths do nothing: no write, no read, no delete", async () => {
    const [a] = await w.pair();
    const key = await agentKey(a);
    const made = (await (await post(key, body(a))).json()) as { verification_id: string };
    const id = made.verification_id;
    for (const [method, path] of [
      ["PUT", "/v1/verifications"],
      ["PATCH", "/v1/verifications"],
      ["DELETE", "/v1/verifications"],
      ["GET", "/v1/verifications"],
      ["PUT", `/v1/verifications/${id}`],
      ["PATCH", `/v1/verifications/${id}`],
      ["DELETE", `/v1/verifications/${id}`],
      ["POST", `/v1/verifications/${id}`],
      ["GET", `/v1/verifications/${id}/`],
      ["GET", `/v1/verifications/${id.toUpperCase()}`],
      ["GET", `/v1/verifications/${id}%00`],
      ["GET", `/v1/verifications/..%2f${id}`],
    ] as const) {
      const r = await raw(
        key,
        { "Idempotency-Key": '"m1"' },
        method === "GET" ? undefined : {},
        path,
        method,
      );
      expect([method, path, r.status >= 400 && r.status < 500]).toEqual([method, path, true]);
    }
    expect(await stored(a)).toBe(1);
    expect((await call(app, "GET", `/v1/verifications/${id}`, key)).status).toBe(200);
  });

  it("no key, a wrong key, a revoked key and a key of another kind store nothing", async () => {
    const [a] = await w.pair();
    const ok = await agentKey(a);
    const revoked = await createApiKey(pgx.admin, a.org, ["actions:write", "actions:read"], {
      pepper: PEPPER,
      agentId: a.agent,
    });
    await withOrg(pgx.admin, a.org, (tx) => revokeApiKey(tx, revoked.id));
    const readOnly = await agentKey(a, ["actions:read"]);
    for (const [label, k] of [
      ["none", null],
      ["wrong", `lr_live_${"0".repeat(40)}`],
      ["empty", ""],
      ["revoked", revoked.key],
      ["readonly", readOnly],
    ] as const) {
      const r = await raw(k, { "Idempotency-Key": `"a-${label}"` }, body(a));
      expect([label, [401, 403].includes(r.status)]).toEqual([label, true]);
    }
    expect(await stored(a)).toBe(0);
    expect((await post(ok, body(a))).status).toBe(202);
  });
});
