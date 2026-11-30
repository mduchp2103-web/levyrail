// The mock API of tests/contract/mock is a stand-in that clients are tested against, so it is held
// to the document: every answer it gives has a status the document lists for that operation and a
// body its schema accepts, for the success path, the replays and the problems.
import { Ajv2020 } from "ajv/dist/2020.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadDoc } from "./doc.js";
import { MockLevyrail } from "./mock/server.js";

const doc = loadDoc();
const ajv = new Ajv2020({ strict: false, allErrors: true, validateFormats: false });
ajv.addSchema(doc, "openapi");

const AGENT = "lr_test_agent_aaaaaaaaaaaa";
const OTHER_AGENT = "lr_test_agent_bbbbbbbbbbbb";
const HUMAN = "lr_test_human_cccccccccccc";
const KEY = (n: string) => `"${n}"`;
const escape = (s: string) => s.replaceAll("~", "~0").replaceAll("/", "~1");

let mock: MockLevyrail;
let url: string;
beforeAll(async () => {
  mock = new MockLevyrail();
  url = await mock.start();
});
afterAll(async () => {
  await mock.stop();
});

interface Answer {
  readonly status: number;
  readonly body: Record<string, unknown>;
  readonly headers: Headers;
}
/**
 * Calls the mock and holds the answer to the document: operation, status (or the `default` answer,
 * which is how the document lists 500 and 503), content type, schema. `schema` names the component
 * a body is held to when the document still says something else: `getAction` is the managed demo's
 * shape in the document until issue #351 flips it to `ActionStatusV1`, which is what the spec says
 * and what the mock answers.
 */
async function call(
  method: string,
  template: string,
  path: string,
  key: string,
  body?: unknown,
  idempotency?: string,
  expected?: number,
  schema?: string,
): Promise<Answer> {
  const res = await fetch(`${url}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${key}`,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...(idempotency === undefined ? {} : { "Idempotency-Key": idempotency }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const parsed = (await res.json()) as Record<string, unknown>;
  const where = `${method} ${template} ${String(res.status)}`;
  if (expected !== undefined) expect(res.status, where).toBe(expected);
  const op = (doc.paths as Record<string, Record<string, Record<string, unknown>>>)[template]?.[
    method.toLowerCase()
  ];
  const responses = (op?.responses ?? {}) as Record<string, Record<string, unknown>>;
  const listed = String(res.status) in responses ? String(res.status) : "default";
  expect(responses[listed], `${where} is a status the document lists`).toBeDefined();
  const media = res.status >= 400 ? "application/problem+json" : "application/json";
  expect(res.headers.get("Content-Type") ?? "", where).toMatch(
    new RegExp(`^${media.replace("+", "\\+")}`),
  );
  // (until issue #351 flips the document, the read of an action is held to the status of the spec)
  const component =
    schema ??
    (method === "GET" && template === "/v1/actions/{id}/receipt" && res.ok
      ? "ActionReceiptV1"
      : undefined) ??
    (method === "GET" && template === "/v1/actions/{id}" && res.ok ? "ActionStatusV1" : undefined);
  const pointer =
    component === undefined
      ? `openapi#/paths/${escape(template)}/${method.toLowerCase()}/responses/${listed}/content/${escape(media)}/schema`
      : `openapi#/components/schemas/${component}`;
  const validate = ajv.compile({ $ref: pointer });
  expect(validate(parsed), `${where}: ${JSON.stringify(validate.errors)}`).toBe(true);
  return { status: res.status, body: parsed, headers: res.headers };
}

const PROPOSAL = (summary: string, micros = "250000") => ({
  type: "http.request",
  payload: { method: "POST", url: "https://api.example.com/v1/orders", summary },
  estimate: { amount_micros: micros, currency: "USD" },
  expires_at: new Date(Date.now() + 86_400_000).toISOString(),
});

describe("the sample workflow, with a person to approve", () => {
  it("proposes, is approved, takes the token, reports, and every answer is the documented one", async () => {
    const proposed = await call(
      "POST",
      "/v1/actions",
      "/v1/actions",
      AGENT,
      PROPOSAL("one"),
      KEY("p1"),
      201,
    );
    const id = proposed.body.action_id as string;
    const hash = proposed.body.snapshot_hash as string;
    expect((proposed.body.policy as { decision: string }).decision).toBe("REQUIRE_APPROVAL");

    const pending = await call(
      "GET",
      "/v1/actions/{id}",
      `/v1/actions/${id}`,
      AGENT,
      undefined,
      undefined,
      200,
    );
    expect(pending.body.status).toEqual({
      authorization: "PENDING",
      execution: "NOT_STARTED",
      verification: "NOT_CHECKED",
    });
    expect(pending.body.evidence_level).toBeNull();

    // the agent cannot approve its own action; nothing is written
    await call(
      "POST",
      "/v1/approvals/{action_id}/decision",
      `/v1/approvals/${id}/decision`,
      AGENT,
      { decision: "approve", snapshot_hash: hash },
      undefined,
      403,
    );
    // an approval of another snapshot is refused
    await call(
      "POST",
      "/v1/approvals/{action_id}/decision",
      `/v1/approvals/${id}/decision`,
      HUMAN,
      { decision: "approve", snapshot_hash: "0".repeat(64) },
      undefined,
      409,
    );
    // no token before approval
    await call(
      "POST",
      "/v1/actions/{id}/execution-token",
      `/v1/actions/${id}/execution-token`,
      AGENT,
      undefined,
      KEY("t0"),
      409,
    );

    await call(
      "POST",
      "/v1/approvals/{action_id}/decision",
      `/v1/approvals/${id}/decision`,
      HUMAN,
      { decision: "approve", snapshot_hash: hash },
      undefined,
      201,
    );
    await call(
      "POST",
      "/v1/approvals/{action_id}/decision",
      `/v1/approvals/${id}/decision`,
      HUMAN,
      { decision: "approve", snapshot_hash: hash },
      undefined,
      409,
    );

    const token = await call(
      "POST",
      "/v1/actions/{id}/execution-token",
      `/v1/actions/${id}/execution-token`,
      AGENT,
      undefined,
      KEY("t1"),
      201,
    );
    const replay = await call(
      "POST",
      "/v1/actions/{id}/execution-token",
      `/v1/actions/${id}/execution-token`,
      AGENT,
      undefined,
      KEY("t1"),
      200,
    );
    expect(replay.body.execution_token).toBe(token.body.execution_token);
    await call(
      "POST",
      "/v1/actions/{id}/execution-token",
      `/v1/actions/${id}/execution-token`,
      AGENT,
      undefined,
      KEY("t2"),
      409,
    ); // once, ever

    // while the token is out, the amount is held
    const held = await call(
      "GET",
      "/v1/budget",
      "/v1/budget?currency=USD",
      AGENT,
      undefined,
      undefined,
      200,
    );
    expect([held.body.held_micros, held.body.spent_micros, held.body.available_micros]).toEqual([
      "250000",
      "0",
      "9750000",
    ]);

    const report = {
      execution_token: token.body.execution_token,
      outcome: "succeeded",
      cost: {
        state: "reported",
        items: [{ provider_id: "stripe", provider_request_id: "req_1", amount_micros: "8341" }],
      },
    };
    await call(
      "POST",
      "/v1/actions/{id}/result",
      `/v1/actions/${id}/result`,
      AGENT,
      { ...report, execution_token: "wrong" },
      KEY("r0"),
      404,
    );
    const done = await call(
      "POST",
      "/v1/actions/{id}/result",
      `/v1/actions/${id}/result`,
      AGENT,
      report,
      KEY("r1"),
      201,
    );
    expect(done.body.evidence_level).toBe("self_reported");
    await call(
      "POST",
      "/v1/actions/{id}/result",
      `/v1/actions/${id}/result`,
      AGENT,
      report,
      KEY("r1"),
      200,
    );
    await call(
      "POST",
      "/v1/actions/{id}/result",
      `/v1/actions/${id}/result`,
      AGENT,
      report,
      KEY("r2"),
      409,
    );

    const after = await call(
      "GET",
      "/v1/actions/{id}",
      `/v1/actions/${id}`,
      AGENT,
      undefined,
      undefined,
      200,
    );
    expect(after.body.status).toMatchObject({
      authorization: "AUTHORIZED",
      execution: "SUCCEEDED",
      verification: "NOT_CHECKED",
    });
    expect(after.body.evidence_level).toBe("self_reported"); // never verified: nothing checked it
    const budget = await call("GET", "/v1/budget", "/v1/budget", AGENT, undefined, undefined, 200);
    expect([budget.body.held_micros, budget.body.spent_micros]).toEqual(["0", "8341"]);
  });

  it("counts a provider request once, however many actions report it", async () => {
    const id = async (n: string) => {
      const p = await call(
        "POST",
        "/v1/actions",
        "/v1/actions",
        OTHER_AGENT,
        PROPOSAL(n),
        KEY(`d-${n}`),
        201,
      );
      const a = p.body.action_id as string;
      await call(
        "POST",
        "/v1/approvals/{action_id}/decision",
        `/v1/approvals/${a}/decision`,
        HUMAN,
        { decision: "approve", snapshot_hash: p.body.snapshot_hash },
        undefined,
        201,
      );
      const t = await call(
        "POST",
        "/v1/actions/{id}/execution-token",
        `/v1/actions/${a}/execution-token`,
        OTHER_AGENT,
        undefined,
        KEY(`dt-${n}`),
        201,
      );
      return { a, token: t.body.execution_token };
    };
    const [x, y] = [await id("x"), await id("y")];
    const item = { provider_id: "stripe", provider_request_id: "req_same", amount_micros: "100" };
    const first = await call(
      "POST",
      "/v1/actions/{id}/result",
      `/v1/actions/${x.a}/result`,
      OTHER_AGENT,
      {
        execution_token: x.token,
        outcome: "succeeded",
        cost: { state: "reported", items: [item] },
      },
      KEY("dx"),
      201,
    );
    const second = await call(
      "POST",
      "/v1/actions/{id}/result",
      `/v1/actions/${y.a}/result`,
      OTHER_AGENT,
      {
        execution_token: y.token,
        outcome: "succeeded",
        cost: { state: "reported", items: [item] },
      },
      KEY("dy"),
      201,
    );
    expect((first.body.cost as { items: { status: string }[] }).items[0]?.status).toBe("recorded");
    expect((second.body.cost as { items: { status: string }[] }).items[0]?.status).toBe(
      "duplicate",
    );
  });

  it("answers an unknown outcome as unknown, and a cost not reported as unknown, never as 0", async () => {
    const p = await call(
      "POST",
      "/v1/actions",
      "/v1/actions",
      OTHER_AGENT,
      PROPOSAL("u"),
      KEY("u1"),
      201,
    );
    const a = p.body.action_id as string;
    await call(
      "POST",
      "/v1/approvals/{action_id}/decision",
      `/v1/approvals/${a}/decision`,
      HUMAN,
      { decision: "approve", snapshot_hash: p.body.snapshot_hash },
      undefined,
      201,
    );
    const t = await call(
      "POST",
      "/v1/actions/{id}/execution-token",
      `/v1/actions/${a}/execution-token`,
      OTHER_AGENT,
      undefined,
      KEY("u2"),
      201,
    );
    const r = await call(
      "POST",
      "/v1/actions/{id}/result",
      `/v1/actions/${a}/result`,
      OTHER_AGENT,
      { execution_token: t.body.execution_token, outcome: "unknown", cost: { state: "unknown" } },
      KEY("u3"),
      201,
    );
    expect(r.body.execution_status).toBe("UNKNOWN");
    expect(r.body.cost).toEqual({ state: "unknown" });
  });
});

describe("the other answers of a proposal", () => {
  it("replays the same proposal and refuses another body under the same key", async () => {
    const body = PROPOSAL("replay");
    const first = await call("POST", "/v1/actions", "/v1/actions", AGENT, body, KEY("same"), 201);
    const again = await call("POST", "/v1/actions", "/v1/actions", AGENT, body, KEY("same"), 200);
    expect(again.body).toEqual(first.body);
    await call("POST", "/v1/actions", "/v1/actions", AGENT, PROPOSAL("other"), KEY("same"), 409);
  });

  it("refuses a missing or a bare key, a body with a tenant, and money that is a number", async () => {
    await call("POST", "/v1/actions", "/v1/actions", AGENT, PROPOSAL("k"), undefined, 400);
    await call("POST", "/v1/actions", "/v1/actions", AGENT, PROPOSAL("k"), "bare", 400);
    await call(
      "POST",
      "/v1/actions",
      "/v1/actions",
      AGENT,
      { ...PROPOSAL("t"), org_id: "x" },
      KEY("v1"),
      400,
    );
    const number = { ...PROPOSAL("n"), estimate: { amount_micros: 250000, currency: "USD" } };
    await call("POST", "/v1/actions", "/v1/actions", AGENT, number, KEY("v2"), 400);
  });

  it("allows at once, or denies, as the policy says", async () => {
    for (const [decision, authorization] of [
      ["ALLOW", "AUTHORIZED"],
      ["DENY", "DENIED"],
    ] as const) {
      const m = new MockLevyrail({ decision });
      const base = await m.start();
      try {
        const res = await fetch(`${base}/v1/actions`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${AGENT}`,
            "Content-Type": "application/json",
            "Idempotency-Key": KEY("p"),
          },
          body: JSON.stringify(PROPOSAL("p")),
        });
        const body = (await res.json()) as { action_id: string; policy: { decision: string } };
        expect(body.policy.decision).toBe(decision);
        const status = (await (
          await fetch(`${base}/v1/actions/${body.action_id}`, {
            headers: { Authorization: `Bearer ${AGENT}` },
          })
        ).json()) as { status: { authorization: string } };
        expect(status.status.authorization).toBe(authorization);
        const token = await fetch(`${base}/v1/actions/${body.action_id}/execution-token`, {
          method: "POST",
          headers: { Authorization: `Bearer ${AGENT}`, "Idempotency-Key": KEY("t") },
        });
        expect(token.status).toBe(decision === "ALLOW" ? 201 : 409);
      } finally {
        await m.stop();
      }
    }
  });
});

describe("whose action it is", () => {
  it("is another agent's 404, a human's to see, and an unknown key's 401", async () => {
    const p = await call(
      "POST",
      "/v1/actions",
      "/v1/actions",
      AGENT,
      PROPOSAL("mine"),
      KEY("own"),
      201,
    );
    const id = p.body.action_id as string;
    await call(
      "GET",
      "/v1/actions/{id}",
      `/v1/actions/${id}`,
      OTHER_AGENT,
      undefined,
      undefined,
      404,
    );
    await call(
      "GET",
      "/v1/actions/{id}",
      `/v1/actions/${id}`,
      HUMAN,
      undefined,
      undefined,
      200,
      "ActionStatusV1",
    );
    await call("GET", "/v1/actions/{id}", `/v1/actions/${id}`, "nope", undefined, undefined, 401);
    await call("POST", "/v1/actions", "/v1/actions", HUMAN, PROPOSAL("h"), KEY("h1"), 403);
  });

  it("lists page after page, newest first is not promised but the cursor is", async () => {
    const m = new MockLevyrail();
    const base = await m.start();
    try {
      for (let i = 0; i < 5; i++)
        await fetch(`${base}/v1/actions`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${AGENT}`,
            "Content-Type": "application/json",
            "Idempotency-Key": KEY(`l${String(i)}`),
          },
          body: JSON.stringify(PROPOSAL(`l${String(i)}`)),
        });
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const res: Response = await fetch(
          `${base}/v1/actions?limit=2${cursor === null ? "" : `&cursor=${cursor}`}`,
          { headers: { Authorization: `Bearer ${AGENT}` } },
        );
        const page = (await res.json()) as {
          data: { action_id: string }[];
          next_cursor: string | null;
        };
        const validate = ajv.compile({ $ref: "openapi#/components/schemas/ListActionsResponse" });
        expect(validate(page), JSON.stringify(validate.errors)).toBe(true);
        seen.push(...page.data.map((a) => a.action_id));
        cursor = page.next_cursor;
      } while (cursor !== null);
      expect(new Set(seen).size).toBe(5);
      const bad = await fetch(`${base}/v1/actions?tenant=x`, {
        headers: { Authorization: `Bearer ${AGENT}` },
      });
      expect(bad.status).toBe(400);
    } finally {
      await m.stop();
    }
  });

  it("counts the day's actions against the quota", async () => {
    const usage = await call("GET", "/v1/usage", "/v1/usage", AGENT, undefined, undefined, 200);
    expect(
      (usage.body.actions as { used: number; remaining: number }).used +
        (usage.body.actions as { remaining: number }).remaining,
    ).toBe(100);
  });
});

describe("the faults it can be told to make, for the retry rule of spec §1.8", () => {
  it("answers 503 and 429 as the document says, and drops a connection without an answer", async () => {
    mock.inject({ match: /GET \/v1\/usage/, fault: "503" });
    const unavailable = await call(
      "GET",
      "/v1/usage",
      "/v1/usage",
      AGENT,
      undefined,
      undefined,
      503,
    );
    expect(unavailable.body.retryable).toBe(true);
    mock.inject({ match: /GET \/v1\/usage/, fault: "429" });
    const limited = await call("GET", "/v1/usage", "/v1/usage", AGENT, undefined, undefined, 429);
    expect(limited.headers.get("Retry-After")).toBe("1");
    mock.inject({ match: /GET \/v1\/usage/, fault: "drop" });
    await expect(
      fetch(`${url}/v1/usage`, { headers: { Authorization: `Bearer ${AGENT}` } }),
    ).rejects.toThrow();
    // the faults were used up: the next request is answered
    await call("GET", "/v1/usage", "/v1/usage", AGENT, undefined, undefined, 200);
  });

  it("can do the work and then drop the connection, so the client cannot tell it was done", async () => {
    const before = mock.actions.size;
    mock.inject({ match: /POST \/v1\/actions$/, fault: "drop_after" });
    await expect(
      fetch(`${url}/v1/actions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${AGENT}`,
          "Content-Type": "application/json",
          "Idempotency-Key": '"drop-after-1"',
        },
        body: JSON.stringify({
          type: "http.request",
          payload: { method: "POST", url: "https://api.example.com/v1/orders", summary: "x" },
          estimate: { amount_micros: "1", currency: "USD" },
          expires_at: new Date(Date.now() + 86_400_000).toISOString(),
        }),
      }),
    ).rejects.toThrow();
    // no answer arrived, and the action exists
    expect(mock.actions.size).toBe(before + 1);
  });

  it("refuses a cursor it did not make, as the API does", async () => {
    for (const cursor of ["not-a-cursor", "", "LTE", Buffer.from("1.5").toString("base64url")]) {
      const r = await call(
        "GET",
        "/v1/actions",
        `/v1/actions?cursor=${encodeURIComponent(cursor)}`,
        AGENT,
        undefined,
        undefined,
        400,
      );
      expect(r.body.code, cursor).toBe("validation_failed");
    }
  });
});

describe("the receipt at every stage of the sample workflow", () => {
  const receipt = (id: string, key = AGENT) =>
    call(
      "GET",
      "/v1/actions/{id}/receipt",
      `/v1/actions/${id}/receipt`,
      key,
      undefined,
      undefined,
      200,
    );
  const line = (r: Answer) => (r.body.cost as { lines: Record<string, unknown>[] }).lines[0] ?? {};

  it("holds the money while it waits and while it runs, and settles it at the report", async () => {
    const p = await call(
      "POST",
      "/v1/actions",
      "/v1/actions",
      AGENT,
      PROPOSAL("receipt"),
      KEY("rc1"),
      201,
    );
    const id = p.body.action_id as string;
    const hash = p.body.snapshot_hash as string;

    let r = await receipt(id);
    expect(r.body.receipt_id).toBe(`rcpt_${id}`);
    expect((r.body.authorization as { status: string }).status).toBe("PENDING");
    expect(line(r).cost_status).toBe("RESERVED");
    expect(r.body.evidence_level).toBeNull();
    expect((r.body.cost as { total: unknown }).total).toEqual({
      state: "pending",
      known_micros: "0",
    }); // never 0

    await call(
      "POST",
      "/v1/approvals/{action_id}/decision",
      `/v1/approvals/${id}/decision`,
      HUMAN,
      { decision: "approve", snapshot_hash: hash },
      undefined,
      201,
    );
    r = await receipt(id);
    expect((r.body.authorization as { approval: { decision: string } }).approval.decision).toBe(
      "approve",
    );

    const token = await call(
      "POST",
      "/v1/actions/{id}/execution-token",
      `/v1/actions/${id}/execution-token`,
      AGENT,
      undefined,
      KEY("rc2"),
      201,
    );
    r = await receipt(id);
    expect(line(r).cost_status).toBe("PENDING");
    expect((r.body.execution as { token: { state: string } }).token.state).toBe("live");

    await call(
      "POST",
      "/v1/actions/{id}/result",
      `/v1/actions/${id}/result`,
      AGENT,
      {
        execution_token: token.body.execution_token,
        outcome: "succeeded",
        cost: {
          state: "reported",
          items: [
            { provider_id: "stripe", provider_request_id: "req_receipt", amount_micros: "8341" },
          ],
        },
      },
      KEY("rc3"),
      201,
    );
    r = await receipt(id);
    expect(r.body.evidence_level).toBe("self_reported"); // the customer's word, not verified
    expect(line(r).cost_status).toBe("METERED");
    expect((r.body.cost as { total: unknown }).total).toEqual({
      state: "known",
      amount_micros: "8341",
    });
    expect((r.body.execution as { token: { state: string } }).token.state).toBe("redeemed");
    expect((r.body.events as { seq: number }[]).map((e) => e.seq)).toEqual([1, 2, 3]);
  });

  it("shows a cost that was not reported as pending, and a withdrawn action as released", async () => {
    const p = await call(
      "POST",
      "/v1/actions",
      "/v1/actions",
      OTHER_AGENT,
      PROPOSAL("unknown cost"),
      KEY("rc4"),
      201,
    );
    const id = p.body.action_id as string;
    await call(
      "POST",
      "/v1/approvals/{action_id}/decision",
      `/v1/approvals/${id}/decision`,
      HUMAN,
      { decision: "approve", snapshot_hash: p.body.snapshot_hash },
      undefined,
      201,
    );
    const t = await call(
      "POST",
      "/v1/actions/{id}/execution-token",
      `/v1/actions/${id}/execution-token`,
      OTHER_AGENT,
      undefined,
      KEY("rc5"),
      201,
    );
    await call(
      "POST",
      "/v1/actions/{id}/result",
      `/v1/actions/${id}/result`,
      OTHER_AGENT,
      { execution_token: t.body.execution_token, outcome: "unknown", cost: { state: "unknown" } },
      KEY("rc6"),
      201,
    );
    const r = await receipt(id, OTHER_AGENT);
    expect(r.body.execution).toMatchObject({ status: "UNKNOWN", closed_at: null });
    expect(line(r).cost_status).toBe("PENDING");
    expect((r.body.cost as { total: unknown }).total).toEqual({
      state: "pending",
      known_micros: "0",
    });

    const w = await call(
      "POST",
      "/v1/actions",
      "/v1/actions",
      OTHER_AGENT,
      PROPOSAL("withdrawn"),
      KEY("rc7"),
      201,
    );
    const wid = w.body.action_id as string;
    await call(
      "POST",
      "/v1/actions/{id}/cancel",
      `/v1/actions/${wid}/cancel`,
      OTHER_AGENT,
      undefined,
      undefined,
      200,
    );
    const cancelled = await receipt(wid, OTHER_AGENT);
    expect(line(cancelled).cost_status).toBe("RELEASED");
    expect((cancelled.body.authorization as { status: string }).status).toBe("CANCELLED");

    const rej = await call(
      "POST",
      "/v1/actions",
      "/v1/actions",
      OTHER_AGENT,
      PROPOSAL("rejected"),
      KEY("rc8"),
      201,
    );
    const rid = rej.body.action_id as string;
    await call(
      "POST",
      "/v1/approvals/{action_id}/decision",
      `/v1/approvals/${rid}/decision`,
      HUMAN,
      { decision: "reject", snapshot_hash: rej.body.snapshot_hash },
      undefined,
      201,
    );
    const rejected = await receipt(rid, OTHER_AGENT);
    expect((rejected.body.authorization as { status: string }).status).toBe("REJECTED");
    expect(line(rejected).cost_status).toBe("RELEASED");
  });

  it("is the policy's decision for an ALLOW and a DENY, with the rule that decided it", async () => {
    for (const decision of ["ALLOW", "DENY"] as const) {
      const m = new MockLevyrail({ decision });
      const base = await m.start();
      try {
        const p = await fetch(`${base}/v1/actions`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${AGENT}`,
            "Content-Type": "application/json",
            "Idempotency-Key": KEY("p"),
          },
          body: JSON.stringify(PROPOSAL(decision)),
        });
        const id = ((await p.json()) as { action_id: string }).action_id;
        const res = await fetch(`${base}/v1/actions/${id}/receipt`, {
          headers: { Authorization: `Bearer ${AGENT}` },
        });
        const r = (await res.json()) as {
          policy: { decision: string; matched_rules: string[] };
          authorization: { status: string; approval: unknown };
          events: unknown[];
        };
        const validate = ajv.compile({ $ref: "openapi#/components/schemas/ActionReceiptV1" });
        expect(validate(r), JSON.stringify(validate.errors)).toBe(true);
        expect(r.policy.matched_rules).toHaveLength(1);
        expect(r.authorization.approval).toBeNull(); // decided without a person
        expect(r.authorization.status).toBe(decision === "ALLOW" ? "AUTHORIZED" : "DENIED");
        expect(r.events).toHaveLength(1);
      } finally {
        await m.stop();
      }
    }
  });
});

describe("the control routes, for a client in another language", () => {
  it("spoil the next request that matches, and report what was sent without counting themselves", async () => {
    const inject = await fetch(`${url}/__mock/inject`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ match: "GET /v1/usage", fault: "503", times: 1 }),
    });
    expect(inject.status).toBe(204);
    const spoiled = await fetch(`${url}/v1/usage`, {
      headers: { Authorization: `Bearer ${AGENT}` },
    });
    expect(spoiled.status).toBe(503);
    const fine = await fetch(`${url}/v1/usage`, { headers: { Authorization: `Bearer ${AGENT}` } });
    expect(fine.status).toBe(200);
    const seen = (await (await fetch(`${url}/__mock/requests`)).json()) as {
      method: string;
      path: string;
    }[];
    expect(seen.filter((r) => r.path === "/v1/usage").length).toBeGreaterThanOrEqual(2);
    expect(seen.some((r) => r.path.startsWith("/__mock/"))).toBe(false);
    const bad = await fetch(`${url}/__mock/inject`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fault: "boom" }),
    });
    expect(bad.status).toBe(400);
  });
});
