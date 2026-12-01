// LEV-012 A6: GET /v1/policy and POST /v1/policy/versions (docs/api-spec-v1.md §4.5; ADR-008
// §2.1–§2.3). PGlite, all migrations. Two tenants (A, B): the org and the author come from the
// credential, a version number belongs to its org, a document that breaks §2.3 is 422
// invalid_policy and stores nothing, and the next proposal is decided by the version published.
import { jcs, jcsSha256 } from "@levyrail/contracts";
import { PolicyVersion, PublishPolicyResponse } from "@levyrail/contracts/api";
import { policies } from "@levyrail/db";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HOUR, T0, call, setupActions } from "./actions-harness.js";

let t: Awaited<ReturnType<typeof setupActions>>;
beforeEach(async () => {
  t = await setupActions();
});
afterEach(async () => {
  await t.client.close();
});

type Org = typeof t.A;
const json = async (r: Response) => (await r.json()) as Record<string, unknown>;
const person = (
  o: Org,
  scopes: ("policies:write" | "actions:read")[] = ["policies:write", "actions:read"],
) => t.key(o.org, scopes, { userId: o.user });
const doc = (rules: unknown[], dflt = "REQUIRE_APPROVAL") => ({
  schema: "levyrail.policy.v1",
  default: dflt,
  rules,
});
const ALLOW = { id: "allow-cms", effect: "ALLOW", when: { action_type: ["cms.publish_post"] } };
const publish = (key: string, document: unknown) =>
  call(t.app, "POST", "/v1/policy/versions", key, { document });
const active = async (key: string) => {
  const r = await call(t.app, "GET", "/v1/policy", key);
  expect(r.status).toBe(200);
  return PolicyVersion.parse(await r.json());
};

describe("who may use it", () => {
  it("401 without a credential; an agent key is 403 wrong_principal_kind; a person without the scope is 403; any key reads", async () => {
    expect((await app401()).status).toBe(401);
    const agent = await t.agentKey(t.A);
    const asAgent = await publish(agent, doc([]));
    expect(asAgent.status).toBe(403);
    expect((await json(asAgent)).code).toBe("wrong_principal_kind");
    const noScope = await publish(await person(t.A, ["actions:read"]), doc([]));
    expect(noScope.status).toBe(403);
    expect((await json(noScope)).code).toBe("forbidden_scope");
    expect(await t.db.select().from(policies)).toEqual([]);
    expect(await active(agent)).toEqual({ version: null });
  });
  const app401 = () => t.app.request("/v1/policy", { method: "GET" });
});

describe("publishing and reading", () => {
  it("no policy is { version: null }; a published version is immutable and numbered per org", async () => {
    expect(await active(await person(t.A))).toEqual({ version: null });
    const first = await publish(await person(t.A), doc([ALLOW]));
    expect(first.status).toBe(201);
    const body = PublishPolicyResponse.parse(await first.json());
    expect(body.version).toBe(1);
    expect(body.document_hash).toBe(jcsSha256(doc([ALLOW])));
    const read = await active(await t.agentKey(t.A));
    expect(read).toMatchObject({
      version: 1,
      document_hash: body.document_hash,
      document: doc([ALLOW]),
    });
    // A second publish is version 2 and the active one; the first row is untouched.
    const second = PublishPolicyResponse.parse(
      await (await publish(await person(t.A), doc([], "DENY"))).json(),
    );
    expect(second.version).toBe(2);
    expect((await active(await person(t.A))).version).toBe(2);
    expect((await t.db.select().from(policies)).map((p) => p.version).sort()).toEqual([1, 2]);
  });

  it("tenants do not share: B reads none of A's, and B's own first version is also 1", async () => {
    await publish(await person(t.A), doc([ALLOW]));
    expect(await active(await person(t.B))).toEqual({ version: null });
    const b = PublishPolicyResponse.parse(
      await (await publish(await person(t.B), doc([], "DENY"))).json(),
    );
    expect(b.version).toBe(1);
    expect(b.document_hash).not.toBe(jcsSha256(doc([ALLOW])));
    const a = await active(await person(t.A));
    expect(a).toMatchObject({ version: 1, document: doc([ALLOW]) });
    // The author is the credential's user, whoever the body names.
    const rows = await t.db.select().from(policies);
    expect(new Set(rows.map((r) => `${r.orgId}:${r.createdByUserId}`))).toEqual(
      new Set([`${t.A.org}:${t.A.user}`, `${t.B.org}:${t.B.user}`]),
    );
  });

  it("the policy published decides the next proposal (ALLOW is authorized and queued, no person)", async () => {
    const agent = await t.agentKey(t.A);
    const w = await json(
      await call(t.app, "POST", "/v1/workflows", agent, { site_id: t.A.sites[0] }, "w1"),
    );
    await publish(await person(t.A), doc([ALLOW]));
    const res = await call(
      t.app,
      "POST",
      "/v1/actions",
      agent,
      {
        workflow_id: w.workflow_id,
        title: "Title",
        content: "Body",
        expires_at: new Date(T0.getTime() + HOUR).toISOString(),
      },
      "a1",
    );
    expect(res.status).toBe(201);
    expect((await json(res)).policy).toEqual({ version: 1, decision: "ALLOW" });
  });
});

describe("a document that breaks the rules is 422 invalid_policy and stores nothing", () => {
  const refused: [string, unknown][] = [
    ["an ALLOW rule without action_type", doc([{ id: "r", effect: "ALLOW" }])],
    ["default ALLOW", doc([], "ALLOW")],
    ["an unknown key", { ...doc([]), extra: true }],
    ["a bare * action type", doc([{ id: "r", effect: "DENY", when: { action_type: ["*"] } }])],
    ["a *.com host", doc([{ id: "r", effect: "DENY", when: { target: { hosts: ["*.com"] } } }])],
    [
      "two rules with one id",
      doc([
        { id: "r", effect: "DENY" },
        { id: "r", effect: "DENY" },
      ]),
    ],
    [
      "more than 100 rules",
      doc(Array.from({ length: 101 }, (_, i) => ({ id: `r${String(i)}`, effect: "DENY" }))),
    ],
    ["an unknown effect", doc([{ id: "r", effect: "ALLOW_ALL" }])],
    ["a rule id with capitals", doc([{ id: "Rule", effect: "DENY" }])],
    ["another schema name", { ...doc([]), schema: "levyrail.policy.v2" }],
  ];
  for (const [name, document] of refused)
    it(name, async () => {
      const res = await publish(await person(t.A), document);
      expect(res.status).toBe(422);
      expect(await json(res)).toMatchObject({
        code: "invalid_policy",
        status: 422,
        retryable: false,
      });
      expect(await t.db.select().from(policies)).toEqual([]);
    });

  it("a __proto__ key is an unknown key, not a key dropped on the way in (review of #531, S1)", async () => {
    const key = await person(t.A);
    // Raw JSON: JSON.stringify of an object literal would not carry an own `__proto__` key.
    for (const raw of [
      '{"schema":"levyrail.policy.v1","default":"DENY","rules":[],"__proto__":{"x":1}}',
      '{"schema":"levyrail.policy.v1","default":"DENY","rules":[{"id":"r","effect":"DENY","__proto__":{}}]}',
    ]) {
      const res = await t.app.request("/v1/policy/versions", {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: `{"document":${raw}}`,
      });
      expect(res.status).toBe(422);
      expect(await json(res)).toMatchObject({ code: "invalid_policy" });
    }
    expect(await t.db.select().from(policies)).toEqual([]);
  });

  it("never echoes what the document holds: a secret-looking key and a huge one stay out of the answer (review of #531, 1)", async () => {
    const secretKey = `sk_live_${"x".repeat(10_000)}`;
    const res = await publish(await person(t.A), {
      ...doc([{ id: "r", effect: "DENY", [secretKey]: true }]),
      [`sk_live_top_${"y".repeat(10_000)}`]: 1,
    });
    expect(res.status).toBe(422);
    const text = await res.text();
    expect(text).not.toContain("sk_live_");
    expect(text.length).toBeLessThan(2_000);
    expect(JSON.parse(text)).toMatchObject({ code: "invalid_policy" });
    expect(await t.db.select().from(policies)).toEqual([]);
  });

  it("a canonical document over 64 KiB is refused; the same shape just under it is published", async () => {
    // 40 hosts of 196 characters per rule, each one valid on its own: the count of rules decides.
    const hosts = Array.from(
      { length: 40 },
      (_, i) =>
        `${String(i).padStart(2, "0")}${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(60)}.example.com`,
    );
    const rules = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        id: `big${String(i)}`,
        effect: "DENY",
        when: { target: { hosts } },
      }));
    const bytes = (n: number) => new TextEncoder().encode(jcs(doc(rules(n)))).length;
    let fits = 1;
    while (bytes(fits + 1) <= 65_536) fits++;
    const key = await person(t.A);
    const over = await publish(key, doc(rules(fits + 1)));
    expect(over.status).toBe(422);
    expect(await json(over)).toMatchObject({ code: "invalid_policy" });
    expect(await t.db.select().from(policies)).toEqual([]);
    expect((await publish(key, doc(rules(fits)))).status).toBe(201);
  });

  it("a body that is not { document } is 400, and the org cannot be named", async () => {
    const key = await person(t.A);
    for (const body of [{}, { document: doc([]), org_id: t.B.org }, { document: "x" }, []]) {
      const res = await call(t.app, "POST", "/v1/policy/versions", key, body);
      expect(res.status).toBe(400);
      expect(await json(res)).toMatchObject({ code: "validation_failed" });
    }
    expect(await t.db.select().from(policies)).toEqual([]);
  });
});
