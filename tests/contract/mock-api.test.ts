// The mock API of tests/contract/mock is what clients are tested against, so it is held to the
// frozen contract: every answer has a status the OpenAPI document lists for that operation, the
// documented content type and a body its schema accepts, for the success path, the replays and the
// problems (the mock also checks each answer with the zod schemas before it sends it).
import { Ajv2020 } from "ajv/dist/2020.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadDoc } from "./doc.js";
import { MockLevyrail, type SeedRefund, mockKey } from "./mock/server.js";

const doc = loadDoc();
const ajv = new Ajv2020({ strict: false, allErrors: true, validateFormats: false });
ajv.addSchema(doc, "openapi");
const escape = (s: string) => s.replaceAll("~", "~0").replaceAll("/", "~1");

const AGENT = mockKey("agent", 1);
const OTHER_AGENT = mockKey("agent", 2);
const HUMAN = mockKey("human", 1);
const OTHER_HUMAN = mockKey("human", 2);
const q = (n: string) => `"${n}"`;
let keyNo = 0;
const fresh = () => q(`k-${String((keyNo += 1))}`);

interface Answer {
  readonly status: number;
  readonly body: Record<string, unknown>;
  readonly headers: Headers;
}
interface Call {
  readonly key?: string;
  readonly body?: unknown;
  readonly idem?: string;
  readonly expect?: number;
}

/** Calls a mock and holds the answer to the document: operation, status, content type, schema. */
async function call(
  base: string,
  method: string,
  template: string,
  path: string,
  c: Call = {},
): Promise<Answer> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(c.key === undefined ? {} : { Authorization: `Bearer ${c.key}` }),
      ...(c.body === undefined ? {} : { "Content-Type": "application/json" }),
      ...(c.idem === undefined ? {} : { "Idempotency-Key": c.idem }),
    },
    ...(c.body === undefined ? {} : { body: JSON.stringify(c.body) }),
  });
  const body = (await res.json()) as Record<string, unknown>;
  const where = `${method} ${template} ${String(res.status)} ${JSON.stringify(body).slice(0, 300)}`;
  if (c.expect !== undefined) expect(res.status, where).toBe(c.expect);
  const op = doc.paths[template]?.[method.toLowerCase()];
  expect(op, `${method} ${template} is in the document`).toBeDefined();
  const responses = op?.responses ?? {};
  const listed = String(res.status) in responses ? String(res.status) : "default";
  expect(responses[listed], `${where}: a status the document lists`).toBeDefined();
  const media = res.status >= 400 ? "application/problem+json" : "application/json";
  expect(res.headers.get("Content-Type") ?? "", where).toBe(media);
  const validate = ajv.compile({
    $ref: `openapi#/paths/${escape(template)}/${method.toLowerCase()}/responses/${listed}/content/${escape(media)}/schema`,
  });
  expect(validate(body), `${where}: ${JSON.stringify(validate.errors)}`).toBe(true);
  return { status: res.status, body, headers: res.headers };
}

const PROPOSAL = (summary: string, micros = "250000", extra: Record<string, unknown> = {}) => ({
  type: "http.request",
  payload: { method: "POST", url: "https://api.example.com/v1/orders", summary },
  estimate: { amount_micros: micros, currency: "USD" },
  expires_at: new Date(Date.now() + 86_400_000).toISOString(),
  ...extra,
});

let mock: MockLevyrail;
let url: string;
beforeAll(async () => {
  mock = new MockLevyrail();
  url = await mock.start();
});
afterAll(async () => {
  await mock.stop();
});

const propose = async (key: string, body: unknown, base = url) =>
  (
    await call(base, "POST", "/v1/actions", "/v1/actions", {
      key,
      body,
      idem: fresh(),
      expect: 201,
    })
  ).body as {
    action_id: string;
    snapshot_hash: string;
    policy: { version: number | null; decision: string };
  };
const read = (id: string, key = AGENT, base = url) =>
  call(base, "GET", "/v1/actions/{id}", `/v1/actions/${id}`, { key, expect: 200 });
const receipt = async (id: string, key = AGENT, base = url) =>
  (
    await call(base, "GET", "/v1/actions/{id}/receipt", `/v1/actions/${id}/receipt`, {
      key,
      expect: 200,
    })
  ).body as {
    authorization: { status: string; approval: unknown };
    execution: {
      status: string;
      closed_at: string | null;
      token: { state: string } | null;
      report: { late: boolean } | null;
    };
    evidence_level: string | null;
    cost: {
      lines: { cost_status: string; amount: { state: string } }[];
      total: { state: string; amount_micros?: string };
    };
    events: { axis: string; to: string; source: string; actor: { kind: string } }[];
    verification: { planned_checks: string[] };
  };
const decide = (id: string, c: Call) =>
  call(url, "POST", "/v1/approvals/{action_id}/decision", `/v1/approvals/${id}/decision`, c);
const token = (id: string, c: Call, base = url) =>
  call(base, "POST", "/v1/actions/{id}/execution-token", `/v1/actions/${id}/execution-token`, c);
const report = (id: string, c: Call, base = url) =>
  call(base, "POST", "/v1/actions/{id}/result", `/v1/actions/${id}/result`, c);
/** The budget answer: amounts are strings (CLAUDE.md rule 1). */
interface Money {
  held_micros: string;
  spent_micros: string;
}
const budget = async (base = url) =>
  (await call(base, "GET", "/v1/budget", "/v1/budget", { key: AGENT, expect: 200 }))
    .body as unknown as Money;
const REPORT = (
  execution_token: string,
  cost: unknown = { state: "unknown" },
  outcome = "succeeded",
) => ({
  execution_token,
  outcome,
  cost,
});

describe("the sample workflow, with a person to approve", () => {
  it("proposes, is approved by a human key, takes the token, reports, and reads", async () => {
    const before = await budget();
    const p = await propose(AGENT, PROPOSAL("one"));
    expect(p.policy).toEqual({ version: null, decision: "REQUIRE_APPROVAL" });
    const pending = await read(p.action_id);
    expect(pending.body.status).toEqual({
      authorization: "PENDING",
      execution: "NOT_STARTED",
      verification: "NOT_CHECKED",
    });
    // the proposal holds its estimate at once (§4.1)
    expect(BigInt((await budget()).held_micros)).toBe(BigInt(before.held_micros) + 250_000n);

    // an agent key holds no approvals:decide; an agent cannot approve, and nothing is written
    const byAgent = await decide(p.action_id, {
      key: AGENT,
      body: { decision: "approve", snapshot_hash: p.snapshot_hash },
      expect: 403,
    });
    expect(byAgent.body.code).toBe("forbidden_scope");
    await decide(p.action_id, {
      key: HUMAN,
      body: { decision: "approve", snapshot_hash: "0".repeat(64) },
      expect: 409,
    });
    const early = await token(p.action_id, { key: AGENT, idem: fresh(), expect: 409 });
    expect(early.body.code).toBe("action_not_executable");
    expect((await read(p.action_id)).body.status).toMatchObject({ authorization: "PENDING" });

    const approved = await decide(p.action_id, {
      key: HUMAN,
      body: { decision: "approve", snapshot_hash: p.snapshot_hash },
      expect: 201,
    });
    // the same person, decision and hash again: the same body, 200 (§3.4); another person: not_pending
    const again = await decide(p.action_id, {
      key: HUMAN,
      body: { decision: "approve", snapshot_hash: p.snapshot_hash },
      expect: 200,
    });
    expect(again.body).toEqual(approved.body);
    const other = await decide(p.action_id, {
      key: OTHER_HUMAN,
      body: { decision: "reject", snapshot_hash: p.snapshot_hash },
      expect: 409,
    });
    expect(other.body.code).toBe("not_pending");

    const tk = q("token-1");
    const t = await token(p.action_id, {
      key: AGENT,
      idem: tk,
      body: { ttl_seconds: 300 },
      expect: 201,
    });
    // the same key is the same token whatever the body; another key is refused
    expect((await token(p.action_id, { key: AGENT, idem: tk, expect: 200 })).body).toEqual(t.body);
    expect((await token(p.action_id, { key: AGENT, idem: fresh(), expect: 409 })).body.code).toBe(
      "token_already_issued",
    );
    const running = await receipt(p.action_id);
    expect(running.cost.lines[0]?.cost_status).toBe("PENDING");
    expect(running.cost.total.state).toBe("pending");

    const secret = t.body.execution_token as string;
    // a token that is not the action's is the generic 404
    await report(p.action_id, { key: AGENT, idem: fresh(), body: REPORT("nope"), expect: 404 });
    const cost = {
      state: "reported",
      items: [{ provider_id: "openai", provider_request_id: "req-1", amount_micros: "120000" }],
    };
    const rk = q("report-1");
    const done = await report(p.action_id, {
      key: AGENT,
      idem: rk,
      body: REPORT(secret, cost),
      expect: 201,
    });
    expect(done.body).toMatchObject({
      execution_status: "SUCCEEDED",
      evidence_level: "self_reported",
      late: false,
    });
    expect(
      (await report(p.action_id, { key: AGENT, idem: rk, body: REPORT(secret, cost), expect: 200 }))
        .body,
    ).toEqual(done.body);
    const changed = await report(p.action_id, {
      key: AGENT,
      idem: rk,
      body: REPORT(secret, cost, "failed"),
      expect: 409,
    });
    expect(changed.body.code).toBe("idempotency_key_mismatch");
    const second = await report(p.action_id, {
      key: AGENT,
      idem: fresh(),
      body: REPORT(secret, cost),
      expect: 409,
    });
    expect(second.body.code).toBe("result_already_reported");

    const r = await receipt(p.action_id, HUMAN);
    expect(r.authorization.status).toBe("AUTHORIZED");
    expect(r.execution).toMatchObject({
      status: "SUCCEEDED",
      token: { state: "redeemed" },
      report: { late: false },
    });
    expect(r.evidence_level).toBe("self_reported");
    expect(r.cost.total).toEqual({ state: "known", amount_micros: "120000" });
    expect(r.events.map((e) => `${e.axis}:${e.to}:${e.source}`)).toEqual([
      "authorization:AUTHORIZED:approval",
      "execution:DISPATCHING:token",
      "execution:SUCCEEDED:report",
    ]);
    const after = await budget();
    expect(BigInt(after.spent_micros)).toBe(BigInt(before.spent_micros) + 120_000n);
    expect(after.held_micros).toBe(before.held_micros);
  });

  it("counts a provider request once, and keeps an unknown outcome and cost pending, never 0", async () => {
    const run = async (micros: string, outcome: string, cost: unknown) => {
      const p = await propose(OTHER_AGENT, PROPOSAL(`run ${micros}`, micros));
      await decide(p.action_id, {
        key: HUMAN,
        body: { decision: "approve", snapshot_hash: p.snapshot_hash },
        expect: 201,
      });
      const t = await token(p.action_id, { key: OTHER_AGENT, idem: fresh(), expect: 201 });
      return {
        id: p.action_id,
        answer: await report(p.action_id, {
          key: OTHER_AGENT,
          idem: fresh(),
          body: REPORT(t.body.execution_token as string, cost, outcome),
          expect: 201,
        }),
      };
    };
    const item = { provider_id: "openai", provider_request_id: "req-dup", amount_micros: "1000" };
    const first = await run("5000", "succeeded", { state: "reported", items: [item, item] });
    expect(
      (first.answer.body.cost as { items: { status: string }[] }).items.map((i) => i.status),
    ).toEqual(["recorded", "duplicate"]);
    const firstReceipt = await receipt(first.id, OTHER_AGENT);
    expect(firstReceipt.cost.total).toEqual({ state: "known", amount_micros: "1000" });

    const unknown = await run("7000", "unknown", { state: "unknown" });
    expect(unknown.answer.body).toMatchObject({
      execution_status: "UNKNOWN",
      cost: { state: "unknown" },
    });
    const r = await receipt(unknown.id, HUMAN);
    expect(r.execution).toMatchObject({ status: "UNKNOWN", closed_at: null });
    expect(r.cost.lines[0]?.amount.state).toBe("pending");
    expect(r.cost.total.state).toBe("pending");

    // only a person settles it, never a resend (hard rule 5); the cost stays pending (§4.7)
    const resolve = (key: string, expected: number) =>
      call(url, "POST", "/v1/actions/{id}/resolution", `/v1/actions/${unknown.id}/resolution`, {
        key,
        body: { resolution: "confirmed_not_written", note: "Checked with the provider." },
        expect: expected,
      });
    expect((await resolve(OTHER_AGENT, 403)).body.code).toBe("forbidden_scope");
    const settled = await resolve(HUMAN, 200);
    expect(settled.body).toEqual({
      action_id: unknown.id,
      execution_status: "FAILED",
      evidence_level: "self_reported",
    });
    expect((await resolve(HUMAN, 200)).body).toEqual(settled.body);
    const s = await receipt(unknown.id, HUMAN);
    expect(s.execution.status).toBe("FAILED");
    expect(s.cost.total.state).toBe("pending");
  });
});

describe("the other answers of a proposal", () => {
  it("replays the same proposal, refuses another under the same key, and needs a key", async () => {
    const body = PROPOSAL("replay");
    const k = fresh();
    const first = await call(url, "POST", "/v1/actions", "/v1/actions", {
      key: AGENT,
      body,
      idem: k,
      expect: 201,
    });
    // `expires_at` is not in the fingerprint (§4.1): another one is still the same proposal
    const replay = await call(url, "POST", "/v1/actions", "/v1/actions", {
      key: AGENT,
      body: { ...body, expires_at: new Date(Date.now() + 3_600_000).toISOString() },
      idem: k,
      expect: 200,
    });
    expect(replay.body).toEqual(first.body);
    const other = await call(url, "POST", "/v1/actions", "/v1/actions", {
      key: AGENT,
      body: PROPOSAL("other"),
      idem: k,
      expect: 409,
    });
    expect(other.body.code).toBe("idempotency_key_mismatch");
    // a key is scoped to its agent: the other agent's same key is a new action
    const theirs = await call(url, "POST", "/v1/actions", "/v1/actions", {
      key: OTHER_AGENT,
      body,
      idem: k,
      expect: 201,
    });
    expect(theirs.body.action_id).not.toBe(first.body.action_id);
    const missing = await call(url, "POST", "/v1/actions", "/v1/actions", {
      key: AGENT,
      body,
      expect: 400,
    });
    expect(missing.body.code).toBe("idempotency_key_missing");
    const bare = await call(url, "POST", "/v1/actions", "/v1/actions", {
      key: AGENT,
      body,
      idem: "bare",
      expect: 400,
    });
    expect(bare.body.code).toBe("validation_failed");
    expect(
      (await token(first.body.action_id as string, { key: AGENT, expect: 400 })).body.code,
    ).toBe("idempotency_key_missing");
  });

  it("refuses a tenant in the body, money as a number, a human key, a bad payload, a bad expiry", async () => {
    for (const bad of [
      PROPOSAL("tenant", "1", { org_id: "01900000-0000-7000-8000-000000000001" }),
      PROPOSAL("agent", "1", { agent_id: "01900000-0000-7000-8000-000000000001" }),
      { ...PROPOSAL("number"), estimate: { amount_micros: 250000, currency: "USD" } },
      PROPOSAL("leading zero", "0250"),
    ]) {
      const r = await call(url, "POST", "/v1/actions", "/v1/actions", {
        key: AGENT,
        body: bad,
        idem: fresh(),
        expect: 400,
      });
      expect(r.body.code).toBe("validation_failed");
    }
    const human = await call(url, "POST", "/v1/actions", "/v1/actions", {
      key: HUMAN,
      body: PROPOSAL("h"),
      idem: fresh(),
      expect: 403,
    });
    expect(human.body.code).toBe("forbidden_scope");
    const cases: [unknown, number, string][] = [
      [
        {
          ...PROPOSAL("x"),
          payload: { method: "POST", url: "https://a.example.com/?q=1", summary: "x" },
        },
        422,
        "invalid_payload",
      ],
      [{ ...PROPOSAL("x"), type: "crm.update" }, 422, "unknown_action_type"],
      [{ ...PROPOSAL("x"), execution_mode: "managed" }, 403, "execution_mode_not_allowed"],
      [
        { ...PROPOSAL("x"), expires_at: new Date(Date.now() + 8 * 86_400_000).toISOString() },
        422,
        "invalid_expiry",
      ],
      [
        PROPOSAL("x", "1", { estimate: { amount_micros: "1", currency: "EUR" } }),
        422,
        "budget_unavailable",
      ],
      [PROPOSAL("x", "999999999999"), 409, "budget_exceeded"],
    ];
    for (const [body, status, code] of cases) {
      const r = await call(url, "POST", "/v1/actions", "/v1/actions", {
        key: AGENT,
        body,
        idem: fresh(),
        expect: status,
      });
      expect(r.body.code).toBe(code);
    }
    // a custom.<verb> is always accepted
    await propose(AGENT, {
      ...PROPOSAL("custom"),
      type: "custom.ping",
      payload: { anything: ["goes", 1] },
    });
  });
});

describe("whose action it is", () => {
  it("is another agent's 404, any human's to read, and an unknown key's 401", async () => {
    const mine = await propose(AGENT, PROPOSAL("mine"));
    const theirs = await propose(OTHER_AGENT, PROPOSAL("theirs"));
    const hidden = await call(url, "GET", "/v1/actions/{id}", `/v1/actions/${theirs.action_id}`, {
      key: AGENT,
      expect: 404,
    });
    expect(hidden.body).toMatchObject({
      code: "not_found",
      detail: "The resource does not exist or is not visible to this key.",
    });
    await call(url, "GET", "/v1/actions/{id}/receipt", `/v1/actions/${theirs.action_id}/receipt`, {
      key: AGENT,
      expect: 404,
    });
    await call(url, "POST", "/v1/actions/{id}/cancel", `/v1/actions/${theirs.action_id}/cancel`, {
      key: AGENT,
      body: {},
      expect: 404,
    });
    await token(theirs.action_id, { key: AGENT, idem: fresh(), expect: 404 });
    await call(url, "GET", "/v1/actions/{id}", "/v1/actions/not-a-uuid", {
      key: AGENT,
      expect: 404,
    });
    await read(mine.action_id, HUMAN);
    await read(theirs.action_id, OTHER_HUMAN);
    for (const key of [undefined, "lr_test_nobody00_x", `${AGENT}x`]) {
      const r = await call(url, "GET", "/v1/actions/{id}", `/v1/actions/${mine.action_id}`, {
        ...(key === undefined ? {} : { key }),
        expect: 401,
      });
      expect(r.headers.get("WWW-Authenticate")).toBe("Bearer");
    }
    // the list is the key's own for an agent, the org's for a person
    const own = (
      await call(url, "GET", "/v1/actions", "/v1/actions?limit=100", { key: AGENT, expect: 200 })
    ).body.data as { action_id: string }[];
    expect(own.some((a) => a.action_id === theirs.action_id)).toBe(false);
    const all = (
      await call(url, "GET", "/v1/actions", "/v1/actions?limit=100", { key: HUMAN, expect: 200 })
    ).body.data as { action_id: string }[];
    expect(all.map((a) => a.action_id)).toEqual(
      expect.arrayContaining([mine.action_id, theirs.action_id]),
    );
  });

  it("cancels before the token, by the agent or a person, idempotently, and too late after", async () => {
    const a = await propose(AGENT, PROPOSAL("cancel me"));
    const path = `/v1/actions/${a.action_id}/cancel`;
    const c1 = await call(url, "POST", "/v1/actions/{id}/cancel", path, {
      key: AGENT,
      body: { reason: "Not needed." },
      expect: 200,
    });
    expect(
      (await call(url, "POST", "/v1/actions/{id}/cancel", path, { key: HUMAN, expect: 200 })).body,
    ).toEqual(c1.body);
    const r = await receipt(a.action_id);
    expect(r.cost.lines[0]?.cost_status).toBe("RELEASED");
    expect(r.events.map((e) => `${e.to}:${e.actor.kind}`)).toEqual(["CANCELLED:agent"]);
    const b = await propose(AGENT, PROPOSAL("too late"));
    await decide(b.action_id, {
      key: HUMAN,
      body: { decision: "approve", snapshot_hash: b.snapshot_hash },
      expect: 201,
    });
    await token(b.action_id, { key: AGENT, idem: fresh(), expect: 201 });
    const late = await call(
      url,
      "POST",
      "/v1/actions/{id}/cancel",
      `/v1/actions/${b.action_id}/cancel`,
      { key: HUMAN, expect: 409 },
    );
    expect(late.body.code).toBe("too_late");
  });

  it("lists page after page, refuses a cursor it did not make, and counts the day's actions", async () => {
    const seen = new Set<string>();
    let cursor: string | null = null;
    do {
      const page: Answer = await call(
        url,
        "GET",
        "/v1/actions",
        `/v1/actions?limit=2${cursor === null ? "" : `&cursor=${cursor}`}`,
        { key: HUMAN, expect: 200 },
      );
      for (const a of page.body.data as { action_id: string }[]) seen.add(a.action_id);
      cursor = page.body.next_cursor as string | null;
    } while (cursor !== null);
    expect(seen.size).toBe(mock.actions.size);
    for (const bad of [
      "cursor=not-a-cursor",
      "cursor=LTE",
      "limit=0",
      "org_id=x",
      "execution_status=DONE",
    ]) {
      const r = await call(url, "GET", "/v1/actions", `/v1/actions?${bad}`, {
        key: AGENT,
        expect: 400,
      });
      expect(r.body.code, bad).toBe("validation_failed");
    }
    const usage = await call(url, "GET", "/v1/usage", "/v1/usage", { key: AGENT, expect: 200 });
    expect(usage.body.actions).toMatchObject({ limit: 100, used: mock.actions.size });
    const ks = await call(url, "GET", "/v1/kill-switch", "/v1/kill-switch", {
      key: HUMAN,
      expect: 200,
    });
    expect(ks.body.global).toEqual({ state: "off" });
  });
});

describe("the policy, the clock and the budget", () => {
  it("allows at once or denies, as the policy says, and a DENY holds nothing", async () => {
    for (const decision of ["ALLOW", "DENY"] as const) {
      const m = new MockLevyrail({ decision, budget: { currency: "USD", limitMicros: 1_000n } });
      const base = await m.start();
      try {
        // a DENY takes no hold, so it is created whatever the budget (§4.1)
        const p = await propose(AGENT, PROPOSAL("p", decision === "DENY" ? "5000" : "500"), base);
        expect(p.policy).toEqual({ version: 1, decision });
        const r = await receipt(p.action_id, AGENT, base);
        expect(r.authorization).toMatchObject({
          status: decision === "ALLOW" ? "AUTHORIZED" : "DENIED",
          approval: null,
        });
        expect(r.events).toEqual([
          expect.objectContaining({ source: "policy", actor: { kind: "system", id: null } }),
        ]);
        const t = await token(
          p.action_id,
          {
            key: AGENT,
            idem: fresh(),
            expect: decision === "ALLOW" ? 201 : 409,
          },
          base,
        );
        if (decision === "DENY") expect((await budget(base)).held_micros).toBe("0");
        else {
          // a cost above the hold is recorded and blocks the budget (§4.3)
          const cost = {
            state: "reported",
            items: [{ provider_id: "x", provider_request_id: "big", amount_micros: "900" }],
          };
          await report(
            p.action_id,
            {
              key: AGENT,
              idem: fresh(),
              body: REPORT(t.body.execution_token as string, cost),
              expect: 201,
            },
            base,
          );
          expect(await budget(base)).toMatchObject({
            blocked: true,
            spent_micros: "900",
            available_micros: "100",
          });
          const blocked = await call(base, "POST", "/v1/actions", "/v1/actions", {
            key: AGENT,
            body: PROPOSAL("q", "1"),
            idem: fresh(),
            expect: 409,
          });
          expect(blocked.body.code).toBe("budget_blocked");
        }
      } finally {
        await m.stop();
      }
    }
  });

  it("ends an offer and a token when their time is up, and a late report concludes nothing", async () => {
    let now = Date.now();
    const m = new MockLevyrail({ decision: "ALLOW", now: () => new Date(now) });
    const base = await m.start();
    try {
      const exp = (ms: number) => ({ expires_at: new Date(now + ms).toISOString() });
      const offer = await propose(AGENT, { ...PROPOSAL("offer"), ...exp(60_000) }, base);
      const run = await propose(AGENT, { ...PROPOSAL("run"), ...exp(3_600_000) }, base);
      const t = await token(
        run.action_id,
        {
          key: AGENT,
          idem: fresh(),
          body: { ttl_seconds: 60 },
          expect: 201,
        },
        base,
      );
      now += 120_000;
      const gone = await token(offer.action_id, { key: AGENT, idem: fresh(), expect: 409 }, base);
      expect(gone.body.code).toBe("action_not_executable");
      expect((await receipt(offer.action_id, AGENT, base)).authorization.status).toBe("EXPIRED");
      const late = await report(
        run.action_id,
        { key: AGENT, idem: fresh(), body: REPORT(t.body.execution_token as string), expect: 201 },
        base,
      );
      expect(late.body).toMatchObject({
        execution_status: "UNKNOWN",
        late: true,
        evidence_level: "self_reported",
      });
      const r = await receipt(run.action_id, AGENT, base);
      expect(r.execution).toMatchObject({
        status: "UNKNOWN",
        closed_at: null,
        report: { late: true },
        token: { state: "redeemed" },
      });
      expect(r.events.at(-1)).toMatchObject({ to: "UNKNOWN", source: "token_expiry" });
    } finally {
      await m.stop();
    }
  });
});

describe("what the mock had to decide, as main does (issue #675)", () => {
  it("ends an untouched offer by source expire, as the system", async () => {
    let now = Date.now();
    const m = new MockLevyrail({ decision: "REQUIRE_APPROVAL", now: () => new Date(now) });
    const base = await m.start();
    try {
      const expires_at = new Date(now + 60_000).toISOString();
      const offer = await propose(AGENT, { ...PROPOSAL("untouched", "250000"), expires_at }, base);
      now += 120_000;
      const r = await receipt(offer.action_id, AGENT, base);
      expect(r.events.at(-1)).toMatchObject({
        to: "EXPIRED",
        source: "expire",
        actor: { kind: "system" },
      });
    } finally {
      await m.stop();
    }
  });

  it("lists actions of the same moment by id, descending", async () => {
    const now = Date.now();
    const m = new MockLevyrail({ decision: "REQUIRE_APPROVAL", now: () => new Date(now) });
    const base = await m.start();
    try {
      for (const n of [1, 2, 3, 4])
        await propose(AGENT, PROPOSAL(`same moment ${String(n)}`), base);
      const page = await call(base, "GET", "/v1/actions", "/v1/actions", {
        key: HUMAN,
        expect: 200,
      });
      const ids = (page.body.data as { action_id: string }[]).map((a) => a.action_id);
      expect(ids).toHaveLength(4);
      expect(ids).toEqual([...ids].sort().reverse());
    } finally {
      await m.stop();
    }
  });
});

describe("the faults it can be told to make, for the retry rule of spec §1.8", () => {
  it("answers 503 and 429 as the document says, and drops a connection without an answer", async () => {
    mock.inject({ match: /GET \/v1\/usage/, fault: "503" });
    const unavailable = await call(url, "GET", "/v1/usage", "/v1/usage", {
      key: AGENT,
      expect: 503,
    });
    expect(unavailable.body).toMatchObject({ code: "service_unavailable", retryable: true });
    mock.inject({ match: /GET \/v1\/usage/, fault: "429" });
    const limited = await call(url, "GET", "/v1/usage", "/v1/usage", { key: AGENT, expect: 429 });
    expect(limited.headers.get("Retry-After")).toBe("1");
    mock.inject({ match: /GET \/v1\/usage/, fault: "drop" });
    await expect(
      fetch(`${url}/v1/usage`, { headers: { Authorization: `Bearer ${AGENT}` } }),
    ).rejects.toThrow();
    await call(url, "GET", "/v1/usage", "/v1/usage", { key: AGENT, expect: 200 });
  });

  it("can do the work and drop the answer; a resend with the same key gets the same action", async () => {
    const before = mock.actions.size;
    const body = PROPOSAL("drop after");
    const k = fresh();
    mock.inject({ match: /^POST \/v1\/actions$/, fault: "drop_after" });
    await expect(
      fetch(`${url}/v1/actions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${AGENT}`,
          "Content-Type": "application/json",
          "Idempotency-Key": k,
        },
        body: JSON.stringify(body),
      }),
    ).rejects.toThrow();
    expect(mock.actions.size).toBe(before + 1);
    const resent = await call(url, "POST", "/v1/actions", "/v1/actions", {
      key: AGENT,
      body,
      idem: k,
      expect: 200,
    });
    expect(mock.actions.has(resent.body.action_id as string)).toBe(true);
    expect(mock.actions.size).toBe(before + 1);
  });

  it("has control routes for a client in another language", async () => {
    const inject = await fetch(`${url}/__mock/inject`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ match: "GET /v1/budget", fault: "503", times: 1 }),
    });
    expect(inject.status).toBe(204);
    await call(url, "GET", "/v1/budget", "/v1/budget", { key: AGENT, expect: 503 });
    await budget();
    const seen = (await (await fetch(`${url}/__mock/requests`)).json()) as { path: string }[];
    expect(seen.filter((r) => r.path === "/v1/budget").length).toBeGreaterThanOrEqual(2);
    expect(seen.some((r) => r.path.startsWith("/__mock/"))).toBe(false);
    const bad = await fetch(`${url}/__mock/inject`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fault: "boom" }),
    });
    expect(bad.status).toBe(400);
  });
});

describe("review of the mock", () => {
  it("answers action_expired to a decision made after the offer's time is up (spec §3.4)", async () => {
    let now = Date.now();
    const m = new MockLevyrail({ now: () => new Date(now) });
    const base = await m.start();
    try {
      const p = await propose(
        AGENT,
        { ...PROPOSAL("late"), expires_at: new Date(now + 60_000).toISOString() },
        base,
      );
      now += 120_000;
      const late = await call(
        base,
        "POST",
        "/v1/approvals/{action_id}/decision",
        `/v1/approvals/${p.action_id}/decision`,
        {
          key: HUMAN,
          body: { decision: "approve", snapshot_hash: p.snapshot_hash },
          expect: 409,
        },
      );
      expect(late.body.code).toBe("action_expired");
    } finally {
      await m.stop();
    }
  });

  it("does not take another estimate under the same Idempotency-Key: the estimate is the money approved", async () => {
    const k = fresh();
    const base = PROPOSAL("estimate", "1000");
    await call(url, "POST", "/v1/actions", "/v1/actions", {
      key: AGENT,
      body: base,
      idem: k,
      expect: 201,
    });
    const changed = await call(url, "POST", "/v1/actions", "/v1/actions", {
      key: AGENT,
      body: PROPOSAL("estimate", "2000"),
      idem: k,
      expect: 409,
    });
    expect(changed.body.code).toBe("idempotency_key_mismatch");
  });

  it("counts a provider request once in the budget, however often it is reported (hard rule 7)", async () => {
    const m = new MockLevyrail({ decision: "ALLOW" });
    const base = await m.start();
    try {
      const p = await propose(AGENT, PROPOSAL("dup spend", "5000"), base);
      const t = await token(p.action_id, { key: AGENT, idem: fresh(), expect: 201 }, base);
      const item = {
        provider_id: "openai",
        provider_request_id: "req-once",
        amount_micros: "1000",
      };
      await report(
        p.action_id,
        {
          key: AGENT,
          idem: fresh(),
          body: REPORT(t.body.execution_token as string, {
            state: "reported",
            items: [item, item],
          }),
          expect: 201,
        },
        base,
      );
      expect((await budget(base)).spent_micros).toBe("1000");
    } finally {
      await m.stop();
    }
  });

  it("does no work for a dropped request (drop), unlike drop_after", async () => {
    const before = mock.actions.size;
    mock.inject({ match: /^POST \/v1\/actions$/, fault: "drop" });
    await expect(
      fetch(`${url}/v1/actions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${AGENT}`,
          "Content-Type": "application/json",
          "Idempotency-Key": fresh(),
        },
        body: JSON.stringify(PROPOSAL("dropped")),
      }),
    ).rejects.toThrow();
    expect(mock.actions.size).toBe(before);
  });

  it("refuses a control rule whose pattern is not a regular expression", async () => {
    const res = await fetch(`${url}/__mock/inject`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fault: "503", match: "(" }),
    });
    expect(res.status).toBe(400);
  });
});

// F1 (docs/debut/f1-connectors-spec.md §8.5): a delegated `stripe.refund` end to end. The mock
// stands in for the API AND the verifier: after the report it reads the (seeded) Stripe refunds
// through the same judge the worker will use, and the receipt shows that read as `connector_read`.
describe("a connector action: stripe.refund, read back by the verifier", () => {
  const REFUND_PAYLOAD = {
    payment_intent: "pi_3Abc",
    amount: { amount_micros: "50000000", currency: "USD" },
    reason: "requested_by_customer",
  };
  const refundProposal = (over: Record<string, unknown> = {}) => ({
    type: "stripe.refund",
    payload: REFUND_PAYLOAD,
    // a refund costs Levyrail nothing (§2a): the declared estimate is 0
    estimate: { amount_micros: "0", currency: "USD" },
    expires_at: new Date(Date.now() + 86_400_000).toISOString(),
    ...over,
  });
  /** Proposes, approves, takes the token and reports; returns the receipt and the token's second. */
  async function refundFlow(
    seed: (issuedSecond: number) => SeedRefund[],
    external: string | null = "re_1",
  ) {
    const p = await propose(AGENT, refundProposal());
    await decide(p.action_id, {
      key: HUMAN,
      body: { decision: "approve", snapshot_hash: p.snapshot_hash },
      expect: 201,
    });
    const t = await token(p.action_id, { key: AGENT, idem: fresh(), expect: 201 });
    const at = (await receipt(p.action_id)).execution.token as { issued_at: string } | null;
    const issued = Math.floor(Date.parse(at?.issued_at ?? "") / 1000);
    mock.setStripeRefunds(seed(issued));
    await report(p.action_id, {
      key: AGENT,
      idem: fresh(),
      body: {
        execution_token: t.body.execution_token,
        outcome: "succeeded",
        ...(external === null ? {} : { external_action_id: external }),
        cost: { state: "unknown" },
      },
      expect: 201,
    });
    return { id: p.action_id, issued };
  }
  const REFUND = (issued: number, over: Partial<SeedRefund> = {}): SeedRefund => ({
    id: "re_1",
    payment_intent: "pi_3Abc",
    amount: "5000",
    currency: "usd",
    status: "succeeded",
    created: issued + 30,
    ...over,
  });
  type Rec = Awaited<ReturnType<typeof receipt>> & {
    verification: {
      status: string;
      planned_checks: string[];
      results: { check: string; result: string; evidence: Record<string, unknown> }[];
    };
  };
  const rec = async (id: string) => (await receipt(id)) as Rec;

  it("plans one connector_read, and a refund of this payment, made after the token, is VERIFIED", async () => {
    const { id } = await refundFlow((s) => [REFUND(s)]);
    const r = await rec(id);
    expect(r.verification.planned_checks).toEqual(["connector_read"]);
    expect(r.verification.status).toBe("VERIFIED");
    expect(r.evidence_level).toBe("verified");
    expect(r.verification.results).toHaveLength(1);
    expect(r.verification.results[0]).toMatchObject({
      check: "connector_read",
      result: "pass",
      evidence: {
        provider: "stripe",
        verdict: "pass",
        object_id: "re_1",
        amount_minor: "5000",
        currency: "USD",
        matched_by: "reported",
        error: null,
        failed: null,
      },
    });
    expect(r.events.map((e) => `${e.axis}:${e.to}:${e.source}`).at(-1)).toBe(
      "verification:VERIFIED:verifier",
    );
    expect((await read(id)).body).toMatchObject({
      status: { execution: "SUCCEEDED", verification: "VERIFIED" },
      evidence_level: "verified",
    });
    // a refund moves no money of Levyrail's: the hold of the zero estimate stays 0
    expect(r.cost.total).toEqual({ state: "pending", known_micros: "0" });
  });

  it("a different amount, currency, payment or an older refund is a mismatch: FAILED, never verified", async () => {
    for (const [patch, failed] of [
      [{ amount: "4999" }, "amount"],
      [{ currency: "eur" }, "currency"],
      [{ status: "failed" }, "status"],
      [{ payment_intent: "pi_other" }, "wrong_parent"],
      [{ created: 1_000 }, "object_older_than_token"],
    ] as const) {
      const { id } = await refundFlow((s) => [REFUND(s, patch)]);
      const r = await rec(id);
      expect(r.verification.status, failed).toBe("FAILED");
      expect(r.evidence_level, failed).toBe("self_reported");
      expect(r.verification.results[0]).toMatchObject({
        result: "fail",
        evidence: { verdict: "mismatch", failed, error: null },
      });
    }
  });

  it("no refund found, one in the token's own second, or a pending one: UNKNOWN with the reason", async () => {
    for (const [seed, error] of [
      [() => [], "reported_not_in_payment"],
      [(s: number) => [REFUND(s, { created: s })], "same_second_as_token"],
      [(s: number) => [REFUND(s, { status: "pending" })], "pending"],
    ] as const) {
      const { id } = await refundFlow(seed);
      const r = await rec(id);
      expect(r.verification.status, error).toBe("UNKNOWN");
      expect(r.evidence_level, error).toBe("self_reported");
      expect(r.verification.results[0]).toMatchObject({
        result: "unknown",
        evidence: { verdict: "unknown", error, failed: null },
      });
    }
  });

  it("refuses a bad payload with the closed code and a non-zero estimate, creating nothing", async () => {
    const before = mock.actions.size;
    const bad = await call(url, "POST", "/v1/actions", "/v1/actions", {
      key: AGENT,
      idem: fresh(),
      body: refundProposal({ payload: { ...REFUND_PAYLOAD, extra: 1 } }),
      expect: 422,
    });
    expect(bad.body).toMatchObject({
      code: "invalid_payload",
      errors: [{ path: "$.extra", message: "unknown_field" }],
    });
    const priced = await call(url, "POST", "/v1/actions", "/v1/actions", {
      key: AGENT,
      idem: fresh(),
      body: refundProposal({ estimate: { amount_micros: "250000", currency: "USD" } }),
      expect: 422,
    });
    expect(priced.body.code).toBe("invalid_payload");
    expect(mock.actions.size).toBe(before);
  });

  it("an action of a type with no read, or with no id reported, is never verified", async () => {
    const g = await propose(AGENT, {
      type: "gmail.send_message",
      payload: {
        to: ["a@example.com"],
        subject: "Hello",
        body_sha256: "a".repeat(64),
      },
      estimate: { amount_micros: "0", currency: "USD" },
      expires_at: new Date(Date.now() + 86_400_000).toISOString(),
    });
    expect((await rec(g.action_id)).verification.planned_checks).toEqual([]);
    // the agent crashed after the call: no id, and the one matching refund is found by search
    const noId = await refundFlow((s) => [REFUND(s)], null);
    const r = await rec(noId.id);
    expect(r.verification.results[0]?.evidence).toMatchObject({ matched_by: "search" });
  });

  it("has a control route to seed the refunds, for a client in another language", async () => {
    const put = (body: unknown) =>
      fetch(`${url}/__mock/stripe-refunds`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    expect((await put([REFUND(Math.floor(Date.now() / 1000))])).status).toBe(204);
    expect((await put({ not: "a list" })).status).toBe(400);
    expect((await put([{ id: "re_x" }])).status).toBe(400);
    expect((await put([])).status).toBe(204);
  });
});
