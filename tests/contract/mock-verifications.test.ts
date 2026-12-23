// ADR-032, spec §4.20: the mock's `POST /v1/verifications` and `GET /v1/verifications/{id}`, which
// the SDKs, the MCP server and n8n are tested against. Every answer it gives parses with the
// contract, and it refuses as the API will: the type, the object rule, `since`, the account, the
// key, the scope, the quota. Two agents and two people of its one org (rule 16 in the mock's form).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as api from "../../packages/contracts/src/api/index.js";
import { MOCK_SCOPES, MockLevyrail, mockKey } from "./mock/server.js";

const AGENT = mockKey("agent", 1);
const OTHER_AGENT = mockKey("agent", 2);
const HUMAN = mockKey("human", 1);
const NOW = new Date("2026-12-23T12:00:00.000Z");
const SINCE = "2026-12-23T11:59:00.000Z";
const NOTION_ACCOUNT = "01900000-0000-7000-8000-0000000000b1";

let mock: MockLevyrail;
let url: string;
let n = 0;
beforeAll(async () => {
  mock = new MockLevyrail({ now: () => NOW, dailyVerifications: 1000 });
  url = await mock.start();
});
afterAll(async () => {
  await mock.stop();
});

const call = async (
  method: string,
  path: string,
  key: string,
  body?: unknown,
  idem: string | null = `"k-${String((n += 1))}"`,
): Promise<{ status: number; body: Record<string, unknown> }> => {
  const res = await fetch(`${url}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
      ...(idem === null ? {} : { "idempotency-key": idem }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
};
const page = (id: string, extra: Record<string, unknown> = {}) => ({
  type: "notion.create_page",
  expected: { parent: { kind: "page", id: "p1" }, title: "Launch notes" },
  object: { id },
  since: SINCE,
  ...extra,
});
const verify = (body: unknown, key = AGENT, idem?: string | null) =>
  call("POST", "/v1/verifications", key, body, idem);

describe("the verdicts the mock's source gives (§3.3)", () => {
  it.each([
    ["page-1", "VERIFIED", null],
    ["wrong-title-1", "MISMATCH", "title"],
    ["missing-1", "NOT_FOUND", "page_not_found"],
    ["pending-1", "PENDING", "not_published"],
    ["old-1", "UNVERIFIABLE", "object_older_than_token"],
    ["same-second-1", "UNVERIFIABLE", "same_second_as_token"],
  ])("%s → %s", async (id, verdict, code) => {
    const r = await verify(page(id));
    expect(r.status).toBe(201);
    const v = api.VerificationV1.parse(r.body);
    expect([v.state, v.verdict, v.code]).toEqual(["done", verdict, code]);
    expect(v.signature).toBe("pending");
    expect(v.since_by).toBe("caller");
  });

  it("ends a full PENDING as UNVERIFIABLE, keeping the code (§3.3)", async () => {
    const r = await verify(page("pending-full", { tier: "full" }));
    expect([r.body.verdict, r.body.code]).toEqual(["UNVERIFIABLE", "not_published"]);
  });

  it("carries the hint with same_second_as_token, and failed on a MISMATCH", async () => {
    expect((await verify(page("same-second-2"))).body.hint).toBe("send an earlier since");
    expect((await verify(page("wrong-title-2"))).body.failed).toBe("title");
  });

  it("finds a type by key with matched_by search, and refuses an object for it", async () => {
    const body = { type: "shopify.update_product", expected: { handle: "tee" }, since: SINCE };
    const r = await verify(body);
    expect([r.status, r.body.matched_by, r.body.object_id]).toEqual([201, "search", null]);
    expect((await verify({ ...body, object: { id: "1" } })).body.code).toBe("object_not_accepted");
  });

  it("knows the Shopify types of decision A: a product and an article by key, a refund by id", async () => {
    const product = { type: "shopify.publish_product", expected: { handle: "tee" }, since: SINCE };
    const article = {
      type: "shopify.publish_article",
      expected: { blog_id: "7", handle: "launch" },
      since: SINCE,
    };
    for (const body of [product, article]) {
      const r = await verify(body);
      expect([r.status, r.body.matched_by, r.body.object_id]).toEqual([201, "search", null]);
      expect((await verify({ ...body, object: { id: "1" } })).body.code).toBe(
        "object_not_accepted",
      );
    }
    const refund = { type: "shopify.refund_order", expected: { order_id: "5" }, since: SINCE };
    expect((await verify(refund)).body.code).toBe("object_required");
    const gid = await verify({ ...refund, object: { id: "gid://shopify/Refund/901" } });
    expect([gid.status, gid.body.code, gid.body.detail]).toEqual([
      422,
      "invalid_payload",
      "object_id_malformed",
    ]);
    for (const bad of ["0", "007"])
      expect((await verify({ ...refund, object: { id: bad } })).body.detail).toBe(
        "object_id_malformed",
      );
    const r = await verify({ ...refund, object: { id: "901" } });
    expect([r.status, r.body.matched_by, r.body.object_id]).toEqual([201, "reported", "901"]);
  });

  it("reads an article by <blog_id>/<handle>: the same handle in two blogs is two objects", async () => {
    const article = (blog_id: string, handle: string) => ({
      type: "shopify.publish_article",
      expected: { blog_id, handle },
      since: SINCE,
    });
    const keyless = await verify({ ...article("7", "x"), expected: { handle: "x" } });
    expect([keyless.body.code, keyless.body.detail]).toEqual(["invalid_payload", "missing_field"]);
    expect((await verify(article("7", "missing-post"))).body.verdict).toBe("NOT_FOUND");
    const first = await verify(article("7", "news"));
    const other = await verify(article("8", "news"));
    const again = await verify(article("7", "news"));
    expect([first.body.verdict, other.body.verdict]).toEqual(["VERIFIED", "VERIFIED"]);
    expect(other.body.duplicate_of).toBeNull();
    expect(again.body.duplicate_of).toBe(first.body.verification_id);
  });

  it("signs a done record from its next read on, and never echoes expected", async () => {
    const r = await verify(page("page-sign"));
    expect(r.body).not.toHaveProperty("expected");
    const id = r.body.verification_id as string;
    const g = await call("GET", `/v1/verifications/${id}`, AGENT);
    expect(api.VerificationV1.parse(g.body).signature).toMatchObject({ kid: "lr-mock-1" });
  });
});

describe("a read that is not over (§3.2 wait)", () => {
  it("answers 202 reading, then the verdict on GET and on a replay", async () => {
    const r = await verify(page("slow-1"), AGENT, '"slow-key"');
    expect(r.status).toBe(202);
    expect(api.VerificationV1.parse(r.body)).toMatchObject({ state: "reading", verdict: null });
    const replay = await verify(page("slow-1"), AGENT, '"slow-key"');
    expect(replay.status).toBe(200);
    expect(api.VerificationV1.parse(replay.body)).toMatchObject({
      state: "done",
      verdict: "VERIFIED",
    });
  });

  it("answers 202 at once for wait async", async () => {
    expect((await verify(page("page-async", { wait: "async" }))).status).toBe(202);
  });

  it("judges a late read of a type found by key by the caller's handle", async () => {
    const body = {
      type: "shopify.update_product",
      expected: { handle: "missing-tee" },
      since: SINCE,
      wait: "async",
    };
    const r = await verify(body);
    expect(r.status).toBe(202);
    const g = await call("GET", `/v1/verifications/${r.body.verification_id as string}`, AGENT);
    expect(api.VerificationV1.parse(g.body)).toMatchObject({ state: "done" });
    expect(api.VerificationV1.parse(g.body).verdict).not.toBe("VERIFIED");
  });
});

describe("idempotency (spec §1.6)", () => {
  it("replays the same key and body with 200 and counts it once", async () => {
    const before = (await call("GET", "/v1/usage", AGENT)).body.verifications as { used: number };
    const a = await verify(page("page-idem"), AGENT, '"same"');
    const b = await verify(page("page-idem"), AGENT, '"same"');
    expect([a.status, b.status]).toEqual([201, 200]);
    expect(b.body.verification_id).toBe(a.body.verification_id);
    const after = (await call("GET", "/v1/usage", AGENT)).body.verifications as { used: number };
    expect(after.used).toBe(before.used + 1);
  });

  it("refuses the same key with another body, and a missing key", async () => {
    await verify(page("page-a"), AGENT, '"twice"');
    const mismatch = await verify(page("page-b"), AGENT, '"twice"');
    expect([mismatch.status, mismatch.body.code]).toEqual([409, "idempotency_key_mismatch"]);
    expect((await verify(page("page-c"), AGENT, null)).body.code).toBe("idempotency_key_missing");
  });
});

describe("who may verify (ADR-032 §3.2 as amended: no scope of its own)", () => {
  it("gives each kind of key only the scopes the v1 contract has (auth.ts)", () => {
    expect([...MOCK_SCOPES.agent].sort()).toEqual([
      "actions:read",
      "actions:write",
      "receipts:read",
    ]);
    for (const s of MOCK_SCOPES.human)
      expect([
        "actions:read",
        "receipts:read",
        "approvals:decide",
        "policies:write",
        "kill_switch:write",
      ]).toContain(s);
  });

  it("lets an agent key with actions:write and a person's key with approvals:decide verify, and both read", async () => {
    const byAgent = await verify(page("page-scope-a"), AGENT);
    const byPerson = await verify(page("page-scope-h"), HUMAN);
    expect([byAgent.status, byPerson.status]).toEqual([201, 201]);
    const id = byPerson.body.verification_id as string;
    expect((await call("GET", `/v1/verifications/${id}`, HUMAN)).status).toBe(200);
  });
});

describe("the refusals (§3.2)", () => {
  it.each([
    ["an unknown type", { type: "http.request" }, 422, "type_not_verifiable"],
    ["no object for a caller-id type", { object: undefined }, 422, "object_required"],
    ["since 8 days back", { since: "2026-12-15T12:00:00.000Z" }, 422, "invalid_since"],
    ["since 2 minutes ahead", { since: "2026-12-23T12:02:00.000Z" }, 422, "invalid_since"],
    ["a foreign account", { account: "01900000-0000-7000-8000-0000000000ff" }, 404, "not_found"],
    [
      "expected.account that differs",
      {
        account: NOTION_ACCOUNT,
        expected: { account: "01900000-0000-7000-8000-0000000000b9", title: "x" },
      },
      422,
      "account_mismatch",
    ],
    ["a tenant field", { org_id: NOTION_ACCOUNT }, 400, "validation_failed"],
  ] as const)("%s → %s %s", async (_name, extra, status, code) => {
    const r = await verify(page("page-refused", extra));
    expect([r.status, r.body.code]).toEqual([status, code]);
  });

  it("refuses a key the mock does not know with 401", async () => {
    const r = await call("POST", "/v1/verifications", "lr_test_bad", page("page-x"));
    expect(r.status).toBe(401);
  });
});

describe("who reads a verification (§1.4)", () => {
  it("lets its agent and a person of the org read it, and gives another agent the generic 404", async () => {
    const id = (await verify(page("page-who"))).body.verification_id as string;
    expect((await call("GET", `/v1/verifications/${id}`, AGENT)).status).toBe(200);
    expect((await call("GET", `/v1/verifications/${id}`, HUMAN)).status).toBe(200);
    const other = await call("GET", `/v1/verifications/${id}`, OTHER_AGENT);
    expect([other.status, other.body.code]).toEqual([404, "not_found"]);
    expect((await call("GET", "/v1/verifications/not-a-uuid", AGENT)).status).toBe(404);
  });

  it("marks a second VERIFIED of the same object by the same agent as a duplicate", async () => {
    const first = await verify(page("page-dup"));
    const second = await verify(page("page-dup"));
    expect(second.body.duplicate_of).toBe(first.body.verification_id);
    // another agent never learns of the first one
    expect((await verify(page("page-dup"), OTHER_AGENT)).body.duplicate_of).toBeNull();
  });

  it("never marks two different objects found by key as duplicates", async () => {
    const shop = (handle: string) => ({
      type: "shopify.update_product",
      expected: { handle },
      since: SINCE,
    });
    expect((await verify(shop("tee-a"))).body.verdict).toBe("VERIFIED");
    const b = await verify(shop("tee-b"));
    expect([b.body.verdict, b.body.duplicate_of]).toEqual(["VERIFIED", null]);
    expect((await verify(shop("tee-a"))).body.duplicate_of).not.toBeNull();
  });

  it("lets a person verify, and keeps a person's key within 213 characters", async () => {
    expect((await verify(page("page-person"), HUMAN)).status).toBe(201);
    const long = `"${"k".repeat(214)}"`;
    expect((await verify(page("page-long"), HUMAN, long)).body.code).toBe("validation_failed");
  });
});

describe("the quota (§3.8, spec §6.5)", () => {
  it("counts verifications apart from actions and answers 429 past the day's number", async () => {
    const small = new MockLevyrail({ now: () => NOW, dailyVerifications: 1 });
    const base = await small.start();
    try {
      const post = (k: string) =>
        fetch(`${base}/v1/verifications`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${AGENT}`,
            "content-type": "application/json",
            "idempotency-key": `"${k}"`,
          },
          body: JSON.stringify(page(`page-${k}`)),
        });
      expect((await post("q1")).status).toBe(201);
      const over = await post("q2");
      expect(over.status).toBe(429);
      expect(((await over.json()) as { code: string }).code).toBe("quota_exceeded");
      expect(Number(over.headers.get("retry-after"))).toBeGreaterThan(0);
      const usage = await fetch(`${base}/v1/usage`, {
        headers: { authorization: `Bearer ${AGENT}` },
      });
      const u = api.UsageResponse.parse(await usage.json());
      expect(u.verifications).toMatchObject({ limit: 1, used: 1, remaining: 0 });
      expect(u.actions.used).toBe(0);
    } finally {
      await small.stop();
    }
  });
});
