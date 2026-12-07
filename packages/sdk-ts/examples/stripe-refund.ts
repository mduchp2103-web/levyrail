// A connector action: refund a Stripe payment, then read what Levyrail verified.
// Against the mock:  pnpm exec tsx tests/contract/mock/cli.ts   (prints the URL and two keys)
//   LEVYRAIL_BASE_URL=<url> LEVYRAIL_API_KEY=<agent key> LEVYRAIL_HUMAN_KEY=<human key> \
//     LEVYRAIL_MOCK=1 pnpm exec tsx packages/sdk-ts/examples/stripe-refund.ts
// Your agent makes the Stripe call itself, with its own key. Levyrail never does it; after your
// report it READS the refund with your read-only key and the receipt says whether it saw it.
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
    type: "stripe.refund",
    payload: {
      payment_intent: "pi_3Abc",
      amount: { amount_micros: "50000000", currency: "USD" }, // 50.00 USD: a whole minor unit
      reason: "requested_by_customer",
    },
    // a refund is your customer's money, not a cost Levyrail meters: the estimate is a declared 0
    estimate: { amount_micros: "0", currency: "USD" },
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

  // ... call Stripe here, exactly once, with your own key, and keep the refund id it returns ...
  const refundId = "re_1";
  if (process.env["LEVYRAIL_MOCK"] === "1") {
    // Only the mock needs this: it plays the verifier, so tell it which refunds "Stripe" holds.
    // Stripe stamps whole seconds and a refund made in the token's own second is not counted,
    // so the mock stamps the refund a second after the token (a real refund made in the token's own
    // second would end unknown, same_second_as_token).
    const issuedAt = (await agent.actions.receipt(action.action_id)).execution.token?.issued_at;
    const created = Math.floor(Date.parse(issuedAt ?? "") / 1000) + 1;
    const seeded = await fetch(`${baseUrl}/__mock/stripe-refunds`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify([
        {
          id: refundId,
          payment_intent: "pi_3Abc",
          amount: "5000", // minor units: cents
          currency: "usd",
          status: "succeeded",
          created,
        },
      ]),
    });
    if (seeded.status !== 204) throw new Error(`the mock refused the refunds: ${seeded.status}`);
  }

  await agent.actions.reportResult(action.action_id, {
    execution_token: token.execution_token,
    outcome: "succeeded",
    external_action_id: refundId, // the refund id Stripe gave you: it is what gets read back
    cost: { state: "unknown" },
  });
  const receipt = await agent.actions.receipt(action.action_id);
  console.log("receipt", receipt.evidence_level, receipt.verification.status);
  // verified: the read matched. self_reported: it did not conclude (unknown) or it disagreed
  // (FAILED, see `failed`). Never treat the agent's own report as proof.
  for (const r of receipt.verification.results) {
    // no evidence: the content of the action was erased (`receipt.snapshot.erased_at`); the verdict stays
    if (r.check !== "connector_read" || r.evidence === null) continue;
    // a check Levyrail adds later may carry other fields: read the ones you know by name
    const e: Record<string, unknown> = r.evidence;
    console.log("read", r.result, e["object_id"] ?? "-", e["failed"] ?? e["error"] ?? "");
  }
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
      e.idempotencyKey === undefined
        ? "this call has no key: settle it by reading the receipt, never by repeating it"
        : `resend with key ${e.idempotencyKey} and the same body`,
    );
  else throw e;
  process.exitCode = 1;
}
