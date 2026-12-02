// Propose an action, wait for a person to approve it, run it, report, read the receipt.
// Against the mock:  pnpm exec tsx tests/contract/mock/cli.ts   (prints the URL and two keys)
//   LEVYRAIL_BASE_URL=<url> LEVYRAIL_API_KEY=<agent key> LEVYRAIL_HUMAN_KEY=<human key> \
//     pnpm exec tsx packages/sdk-ts/examples/quickstart.ts
// (the human key stands for the person who approves; in the product that is the dashboard).
import { LevyrailError, LevyrailNetworkError, createClient } from "../src/index.js";

const env = (name: string): string => {
  const v = process.env[name];
  if (v === undefined || v === "") throw new Error(`set ${name}`);
  return v;
};
const baseUrl = env("LEVYRAIL_BASE_URL");
const agent = createClient({ apiKey: env("LEVYRAIL_API_KEY"), baseUrl });
const human = createClient({ apiKey: env("LEVYRAIL_HUMAN_KEY"), baseUrl });

try {
  const action = await agent.actions.propose({
    type: "http.request",
    payload: { method: "POST", url: "https://api.example.com/v1/orders", summary: "Create order" },
    estimate: { amount_micros: "250000", currency: "USD" }, // a string of micro-units, never a number
    expires_at: new Date(Date.now() + 86_400_000).toISOString(),
  });
  console.log("policy says", action.policy.decision);
  if (action.policy.decision === "DENY") {
    console.log("denied: nothing to run");
    process.exit(0);
  }
  if (action.policy.decision === "REQUIRE_APPROVAL")
    await human.actions.decide(action.action_id, {
      decision: "approve",
      snapshot_hash: action.snapshot_hash,
    });
  const token = await agent.actions.issueExecutionToken(action.action_id);
  // ... do the work here, exactly once, with `token.execution_token` ...
  await agent.actions.reportResult(action.action_id, {
    execution_token: token.execution_token,
    outcome: "succeeded",
    cost: { state: "unknown" },
  });
  const receipt = await agent.actions.receipt(action.action_id);
  console.log("receipt", receipt.evidence_level, receipt.verification.status);
} catch (e) {
  if (e instanceof LevyrailError)
    console.error(
      "problem",
      e.code,
      e.retryable,
      "outcome unknown:",
      e.outcomeUnknown,
      e.remediation,
    );
  else if (e instanceof LevyrailNetworkError)
    console.error(
      "no answer; outcome unknown:",
      e.outcomeUnknown,
      "resend with key",
      e.idempotencyKey,
    );
  else throw e;
  process.exitCode = 1;
}
