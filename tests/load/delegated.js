/* global __ENV, console */
import http from "k6/http";
import { check } from "k6";
import { scenario } from "k6/execution";
import { Counter } from "k6/metrics";

const base = __ENV.LEVYRAIL_BASE_URL;
if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(base ?? ""))
  throw new Error("Use an HTTP loopback origin (127.0.0.1 with an explicit port)");
const smoke = __ENV.LOAD_SMOKE === "1";
const quotaSmoke = __ENV.LOAD_QUOTA_SMOKE === "1";
const run = __ENV.LOAD_RUN_ID;
if (!/^[a-z0-9-]{1,24}$/.test(run ?? "")) throw new Error("Set a unique LOAD_RUN_ID");

function key(name) {
  const value = __ENV[name];
  if (!value) throw new Error(`Set ${name}`);
  return value;
}

const tenants = ["A", "B"].map((side) => ({
  agents: [key(`LOAD_${side}_AGENT_1`), key(`LOAD_${side}_AGENT_2`)],
  approver: key(`LOAD_${side}_HUMAN`),
}));
if (new Set(tenants.flatMap(({ agents, approver }) => [...agents, approver])).size !== 6)
  throw new Error("Each fixture credential must be distinct");
const violations = new Counter("levyrail_invariant_violations");
const calls = new Counter("levyrail_workload_requests");
const expected = quotaSmoke
  ? http.expectedStatuses(201, 429)
  : http.expectedStatuses(200, 201, 404, 409);
const VUs = { preAllocatedVUs: 30, maxVUs: 100 };

export const options = {
  maxRedirects: 0,
  // Avoid recording URL/id tags with an unbounded number of unique action IDs.
  systemTags: ["status", "method", "name", "scenario", "expected_response"],
  scenarios: quotaSmoke
    ? { quota: { executor: "shared-iterations", vus: 1, iterations: 1, exec: "quota" } }
    : smoke
      ? { smoke: { executor: "shared-iterations", vus: 2, iterations: 6, maxDuration: "30s" } }
      : {
          ramp: {
            ...VUs,
            executor: "ramping-arrival-rate",
            timeUnit: "1m",
            startRate: 60,
            stages: [{ duration: "1m", target: 577 }],
          },
          sustained: {
            ...VUs,
            executor: "constant-arrival-rate",
            startTime: "1m",
            timeUnit: "1m",
            duration: "10m",
            rate: 577,
          },
        },
  thresholds: {
    http_req_duration: ["p(95)<500"],
    "http_req_duration{name:propose}": ["p(95)<500"],
    ...(quotaSmoke
      ? {}
      : {
          "http_req_duration{name:token}": ["p(95)<500"],
          "http_req_duration{name:result}": ["p(95)<500"],
        }),
    http_req_failed: ["rate==0"],
    checks: ["rate==1"],
    levyrail_invariant_violations: ["count==0"],
    dropped_iterations: ["count==0"],
  },
};

function requireCheck(ok, label) {
  check(ok, { [label]: Boolean });
  violations.add(ok ? 0 : 1);
  if (!ok) console.error(label);
  return ok;
}

function params(credential, name, idem) {
  return {
    headers: {
      Authorization: `Bearer ${credential}`,
      "Content-Type": "application/json",
      ...(idem ? { "Idempotency-Key": `"${idem}"` } : {}),
    },
    tags: { name },
    responseCallback: expected,
    timeout: "5s",
  };
}

function send(method, path, credential, name, body = null, idem, count = true) {
  if (count) calls.add(1);
  return http.request(
    method,
    `${base}${path}`,
    body && JSON.stringify(body),
    params(credential, name, idem),
  );
}

function json(response) {
  try {
    return response.json();
  } catch {
    return null;
  }
}

function proposal(agent, id, type, amount, count) {
  return send(
    "POST",
    "/v1/actions",
    agent,
    "propose",
    {
      type,
      payload: { purpose: "local synthetic test" },
      estimate: { amount_micros: amount, currency: "USD" },
      expires_at: new Date(Date.now() + 30 * 60_000).toISOString(),
    },
    `${id}:propose`,
    count,
  );
}

export function setup() {
  if (quotaSmoke) return [];
  // IDs of real fixtures are handed to VUs without sharing any mutable per-VU state.
  return tenants.map(({ agents }, i) => {
    const made = proposal(agents[0], `load:${run}:seed:${i}`, "custom.load_fast", "0", false);
    const id = json(made)?.action_id;
    if (made.status !== 201 || typeof id !== "string")
      throw new Error("Could not seed fixture action");
    return id;
  });
}

export function quota() {
  const agent = tenants[0].agents[0];
  const first = proposal(agent, `load:${run}:quota:first`, "custom.load_fast", "0");
  const excess = proposal(agent, `load:${run}:quota:excess`, "custom.load_fast", "0");
  requireCheck(first.status === 201, "quota allows its first proposal");
  requireCheck(
    excess.status === 429 &&
      json(excess)?.code === "quota_exceeded" &&
      Number(excess.headers["Retry-After"]) > 0,
    "quota denial has Retry-After",
  );
}

function twice(path, agent, name, body, keys) {
  calls.add(2);
  const encoded = JSON.stringify(body);
  return http.batch(
    keys.map((idem) => ["POST", `${base}${path}`, encoded, params(agent, name, idem)]),
  );
}

export default function (seed) {
  const i = scenario.iterationInTest;
  const side = i % 2;
  const { agents, approver } = tenants[side];
  const agent = agents[Math.floor(i / 2) % 2];
  const id = `load:${run}:${scenario.name}:${i}`;
  const manual = i % 10 === Math.floor(i / 10) % 2;
  const double = i % 20 === Math.floor(i / 20) % 2;
  const made = proposal(
    agent,
    id,
    manual ? "custom.load_review" : "custom.load_fast",
    String(100 + (i % 4901)),
  );
  const action = json(made);
  if (!requireCheck(made.status === 201 && Boolean(action?.action_id), "proposal created")) return;
  const pending = action.policy?.decision === "REQUIRE_APPROVAL";
  if (
    !requireCheck(
      smoke || (manual ? pending : action.policy?.decision === "ALLOW"),
      "fixture policy matches scenario",
    )
  )
    return;
  if (pending) {
    const approval = send(
      "POST",
      `/v1/approvals/${action.action_id}/decision`,
      approver,
      "approve",
      {
        decision: "approve",
        snapshot_hash: action.snapshot_hash,
      },
    );
    if (!requireCheck(approval.status === 201, "human approved the bound snapshot")) return;
  } else if (!requireCheck(action.policy?.decision === "ALLOW", "policy permitted execution"))
    return;

  const path = `/v1/actions/${action.action_id}`;
  const tokenPath = `${path}/execution-token`;
  let tokenReply;
  if (double) {
    const replies = twice(tokenPath, agent, "token", {}, [`${id}:token`, `${id}:parallel`]);
    const loser = replies.find(({ status }) => status === 409);
    if (
      !requireCheck(
        replies
          .map(({ status }) => status)
          .sort()
          .join() === "201,409" && json(loser)?.code === "token_already_issued",
        "one token wins",
      )
    )
      return;
    tokenReply = replies.find(({ status }) => status === 201);
  } else {
    tokenReply = send("POST", tokenPath, agent, "token", {}, `${id}:token`);
  }
  const token = json(tokenReply)?.execution_token;
  if (!requireCheck(tokenReply?.status === 201 && typeof token === "string", "single usable token"))
    return;

  // 2 in 100 actions share one provider ID in their own tenant. Arrival order is unspecified.
  const reuseOffset = Math.floor(i / 100) % 2;
  const reuse = i % 100 === 2 + reuseOffset || i % 100 === 4 + reuseOffset;
  const providerId = reuse ? `load:${run}:${scenario.name}:pair:${Math.floor(i / 100)}` : id;
  const report = {
    execution_token: token,
    outcome: "succeeded",
    cost: {
      state: "reported",
      items: [
        { provider_id: "load-fixture", provider_request_id: providerId, amount_micros: "17" },
      ],
    },
  };
  const resultPath = `${path}/result`;
  const reportKey = `${id}:result`;
  let result;
  if (double) {
    const replies = twice(resultPath, agent, "result", report, [reportKey, reportKey]);
    const first = replies.find(({ status }) => status === 201);
    const replay = replies.find(({ status }) => status === 200);
    if (
      !requireCheck(Boolean(first && replay) && first.body === replay.body, "exact report replay")
    ) {
      console.error(`report statuses: ${replies.map(({ status }) => status).join(", ")}`);
      return;
    }
    result = first;
  } else {
    result = send("POST", resultPath, agent, "result", report, reportKey);
  }
  const item = json(result)?.cost?.items?.[0];
  requireCheck(
    result?.status === 201 &&
      (item?.status === "recorded" || (reuse && item?.status === "duplicate")),
    "cost recorded or expected duplicate",
  );

  // Replace 2% of action reads with a preseeded foreign-fixture check. Always read own receipt.
  const foreign = i % 50 === Math.floor(i / 50) % 2;
  const read = send("GET", foreign ? `/v1/actions/${seed[1 - side]}` : path, agent, "action");
  requireCheck(
    foreign
      ? read.status === 404 && json(read)?.code === "not_found"
      : read.status === 200 && json(read)?.action_id === action.action_id,
    "action read scoped to credential",
  );
  const receipt = send("GET", `${path}/receipt`, agent, "receipt");
  const proof = json(receipt);
  requireCheck(
    receipt.status === 200 &&
      proof?.action_id === action.action_id &&
      proof.execution?.status === "SUCCEEDED" &&
      proof.evidence_level === "self_reported",
    "one reported outcome in own receipt",
  );
}
