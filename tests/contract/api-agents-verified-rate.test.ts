// `GET /v1/agents/verified-rate` (docs/api-spec-v1.md §4.18; ADR-016): each agent's verified rate,
// session only, `planned` until its route is served. The counts must add up, the rate follows from
// them, and the answer is ordered; a reader can never be shown a rate its own counts contradict.
import {
  AgentVerifiedRate,
  VERIFIED_RATE_CLASSES,
  VERIFIED_RATE_FINISHED,
  VerifiedRateQuery,
  VerifiedRateResponse,
  verifiedRateBp,
} from "../../packages/contracts/src/api/index.js";
import { describe, expect, it } from "vitest";
import { loadDoc, loadSpec, specTable } from "./doc.js";

/** The example of §4.18, as written there. */
const AGENT = {
  agent_id: "01900000-0000-7000-8000-0000000000a1",
  agent_name: "Content agent",
  proposed: 51,
  denied_by_policy: 2,
  rejected: 1,
  invalidated: 0,
  lapsed: 1,
  pending: 2,
  execution_failed: 1,
  unknown: 1,
  verification_failed: 1,
  verified: 42,
  not_checked: 0,
  sandbox: 7,
  finished: 45,
  verified_rate_bp: 9333,
};
const WINDOW = { since: "2026-11-16T10:00:00Z", until: "2026-12-16T10:00:00Z" };
const EXAMPLE = { window: WINDOW, agents: [AGENT] };

/** An agent with these class counts, its totals and rate computed as §4.18 says. */
const agent = (
  over: Partial<Record<(typeof VERIFIED_RATE_CLASSES)[number], number>>,
  id = "a1",
  name = "Agent",
) => {
  const classes = Object.fromEntries(VERIFIED_RATE_CLASSES.map((c) => [c, over[c] ?? 0])) as Record<
    (typeof VERIFIED_RATE_CLASSES)[number],
    number
  >;
  const finished = VERIFIED_RATE_FINISHED.reduce((n, c) => n + classes[c], 0);
  return {
    agent_id: `01900000-0000-7000-8000-0000000000${id}`,
    agent_name: name,
    ...classes,
    proposed: VERIFIED_RATE_CLASSES.reduce((n, c) => n + classes[c], 0),
    sandbox: 0,
    finished,
    verified_rate_bp: verifiedRateBp(classes.verified, finished),
  };
};
const ok = (v: unknown) => VerifiedRateResponse.safeParse(v).success;
const agentOk = (v: unknown) => AgentVerifiedRate.safeParse(v).success;
const queryOk = (v: unknown) => VerifiedRateQuery.safeParse(v).success;

describe("GET /v1/agents/verified-rate: the answer", () => {
  it("takes the example of §4.18, and an org with no agent", () => {
    expect(VerifiedRateResponse.safeParse(EXAMPLE).error).toBeUndefined();
    expect(ok({ window: WINDOW, agents: [] })).toBe(true);
  });

  it("refuses counts that do not add up: proposed is the ten classes, finished the five", () => {
    expect(agentOk({ ...AGENT, proposed: 50 })).toBe(false);
    // sandbox is in no class: counting it into proposed is wrong
    expect(agentOk({ ...AGENT, proposed: 58 })).toBe(false);
    expect(agentOk({ ...AGENT, finished: 44 })).toBe(false);
    // pending is outside finished
    expect(agentOk({ ...AGENT, finished: 47 })).toBe(false);
  });

  it("refuses a rate its counts contradict: floor(10000 × verified / finished), null below 5", () => {
    expect(agentOk({ ...AGENT, verified_rate_bp: 9334 })).toBe(false);
    expect(agentOk({ ...AGENT, verified_rate_bp: null })).toBe(false);
    // floor, never round: 4 of 6 is 6666, not 6667; 5 of 6 is 8333
    expect(verifiedRateBp(4, 6)).toBe(6666);
    expect(verifiedRateBp(5, 6)).toBe(8333);
    expect(agentOk({ ...agent({ verified: 4, unknown: 2 }), verified_rate_bp: 6667 })).toBe(false);
    expect(agent({ verified: 2, unknown: 1, not_checked: 2 }).verified_rate_bp).toBe(4000);
    expect(verifiedRateBp(2, 3)).toBeNull();
    expect(verifiedRateBp(2, 6)).toBe(3333);
    expect(verifiedRateBp(5, 5)).toBe(10000);
    expect(verifiedRateBp(0, 5)).toBe(0);
    // four finished: not enough data, never a rate, never 0
    const four = agent({ verified: 4 });
    expect(four.verified_rate_bp).toBeNull();
    expect(agentOk(four)).toBe(true);
    expect(agentOk({ ...four, verified_rate_bp: 10000 })).toBe(false);
    // an agent with no action at all: zero counts and a null rate
    expect(agentOk(agent({}))).toBe(true);
    expect(agentOk({ ...agent({}), verified_rate_bp: 0 })).toBe(false);
    // not_checked and unknown count against the rate (rule 6)
    expect(agent({ verified: 5, not_checked: 5 }).verified_rate_bp).toBe(5000);
    expect(agent({ verified: 5, unknown: 5 }).verified_rate_bp).toBe(5000);
    // the control working is outside the rate
    expect(
      agent({ verified: 5, denied_by_policy: 9, rejected: 9, lapsed: 9 }).verified_rate_bp,
    ).toBe(10000);
  });

  it("refuses a count that is not a whole number ≥ 0, a rate out of 0–10000, and any other field", () => {
    for (const field of ["invalidated", "sandbox", "proposed", "finished", "verified"])
      for (const bad of [-1, 1.5, "3", null])
        expect(agentOk({ ...AGENT, [field]: bad }), `${field} ${String(bad)}`).toBe(false);
    expect(agentOk({ ...AGENT, agent_name: "" })).toBe(false);
    expect(agentOk({ ...AGENT, agent_name: "a".repeat(64) })).toBe(true);
    expect(agentOk({ ...AGENT, agent_name: "a".repeat(65) })).toBe(false);
    // the answer's window is in UTC (§1.5)
    expect(ok({ ...EXAMPLE, window: { ...WINDOW, since: "2026-11-16T11:00:00+01:00" } })).toBe(
      false,
    );
    expect(agentOk({ ...AGENT, verified_rate_bp: 10001 })).toBe(false);
    expect(agentOk({ ...AGENT, trust_score: 93 })).toBe(false);
    expect(agentOk({ ...AGENT, agent_id: "a1" })).toBe(false);
    expect(ok({ ...EXAMPLE, org_id: "x" })).toBe(false);
    expect(ok({ ...EXAMPLE, window: { ...WINDOW, extra: 1 } })).toBe(false);
  });

  it("holds each agent once, in the server's order: no collation is checked (review S1)", () => {
    const a = agent({ verified: 5 }, "a1", "alpha");
    const b = agent({ verified: 5 }, "b1", "Beta");
    // a linguistic collation puts "alpha" first, a byte order "Beta": both are the server's to pick
    expect(ok({ window: WINDOW, agents: [a, b] })).toBe(true);
    expect(ok({ window: WINDOW, agents: [b, a] })).toBe(true);
    expect(ok({ window: WINDOW, agents: [a, a] })).toBe(false);
    expect(ok({ window: WINDOW, agents: [a, { ...b, agent_id: a.agent_id }] })).toBe(false);
  });

  it("refuses a window whose since is not before its until", () => {
    expect(ok({ ...EXAMPLE, window: { since: WINDOW.until, until: WINDOW.until } })).toBe(false);
    expect(ok({ ...EXAMPLE, window: { since: WINDOW.until, until: WINDOW.since } })).toBe(false);
  });
});

describe("GET /v1/agents/verified-rate: the query", () => {
  it("takes no parameter, either bound alone, both, and any agent_id", () => {
    expect(queryOk({})).toBe(true);
    expect(queryOk({ since: WINDOW.since })).toBe(true);
    expect(queryOk({ until: "2026-12-16T12:00:00+01:00" })).toBe(true);
    expect(queryOk(WINDOW)).toBe(true);
    // not a UUID, or another org's agent: an empty list from the server, never a refusal
    expect(queryOk({ agent_id: "not-a-uuid" })).toBe(true);
  });

  it("refuses a time that is not RFC 3339, since not before until, a window over 366 days, and any other parameter", () => {
    expect(queryOk({ since: "2026-11-16" })).toBe(false);
    expect(queryOk({ until: "yesterday" })).toBe(false);
    expect(queryOk({ since: WINDOW.until, until: WINDOW.until })).toBe(false);
    expect(queryOk({ since: WINDOW.until, until: WINDOW.since })).toBe(false);
    expect(queryOk({ since: "2025-12-15T10:00:00Z", until: "2026-12-16T10:00:00Z" })).toBe(true);
    expect(queryOk({ since: "2025-12-15T09:59:59Z", until: "2026-12-16T10:00:00Z" })).toBe(false);
    expect(queryOk({ limit: "10" })).toBe(false);
    expect(queryOk({ org_id: "x" })).toBe(false);
    const errors = VerifiedRateQuery.safeParse({ since: WINDOW.until, until: WINDOW.since }).error
      ?.issues;
    expect(errors?.map((i) => i.path)).toEqual([["since"]]);
    const long = VerifiedRateQuery.safeParse({
      since: "2025-12-15T09:59:59Z",
      until: "2026-12-16T10:00:00Z",
    }).error?.issues;
    expect(long?.map((i) => [i.path, i.message])).toEqual([
      [["since"], "a window of at most 366 days"],
    ]);
  });
});

describe("GET /v1/agents/verified-rate: the published document", () => {
  const get = () =>
    loadDoc().paths["/v1/agents/verified-rate"]?.["get"] as
      | (Record<string, unknown> & {
          responses: Record<string, unknown>;
          parameters?: { name: string; in: string }[];
        })
      | undefined;

  it("is an implemented session read for the dashboard, with its three query parameters", () => {
    const op = get();
    expect(op?.["operationId"]).toBe("getAgentVerifiedRates");
    expect(op?.["x-levyrail-status"]).toBe("implemented");
    expect(op?.["x-levyrail-audience"]).toBe("dashboard");
    expect(op?.["x-levyrail-kind"]).toBe("session");
    expect(Object.keys(loadDoc().paths["/v1/agents/verified-rate"] ?? {})).toEqual(["get"]);
    expect(
      op?.parameters
        ?.filter((p) => p.in === "query")
        .map((p) => p.name)
        .sort(),
    ).toEqual(["agent_id", "since", "until"]);
    // a read: no CSRF token (§4.18)
    expect(op?.parameters?.some((p) => p.in === "header")).toBe(false);
    expect(JSON.stringify(op?.responses["200"])).toContain(
      '"#/components/schemas/VerifiedRateResponse"',
    );
  });

  it("is in the spec's endpoint index and its session-only list", () => {
    const spec = loadSpec();
    const index = specTable(spec, "## 2. Endpoint index");
    expect(index.find((r) => r[0]?.includes("GET /v1/agents/verified-rate"))?.slice(1, 4)).toEqual([
      "session",
      "–",
      "`implemented`",
    ]);
    expect(spec).toContain("| `GET /v1/agents/verified-rate` (§4.18)");
  });
});
