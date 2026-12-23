// @ts-check
import process from "node:process";
import { setTimeout as wait } from "node:timers/promises";
import { createClient } from "../../packages/sdk-ts/src/index.js";

/** @param {string} name */
export function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name}`);
  return value;
}

export const clientFromEnv = () =>
  createClient({
    apiKey: required("LEVYRAIL_API_KEY"),
    baseUrl: process.env.LEVYRAIL_BASE_URL ?? "https://api.levyrail.com",
  });

/** @param {string} id */
export const receiptLink = (id) => `https://app.levyrail.com/actions/${id}`;

/**
 * @param {ReturnType<typeof createClient>} client
 * @param {Parameters<ReturnType<typeof createClient>["actions"]["propose"]>[0]} proposal
 * @param {{ work: () => Promise<void>, announced?: (id: string) => void, beforeToken?: () => void,
 *           requireHuman?: boolean, waitMs?: number }} options
 */
export async function runAction(client, proposal, options) {
  const { action_id: id, snapshot_hash: hash, policy } = await client.actions.propose(proposal);
  if (policy.decision === "DENY") throw new Error("Policy denied the proposal");
  if (options.requireHuman && policy.decision !== "REQUIRE_APPROVAL")
    throw new Error("Configure the policy to require approval before publishing");
  options.announced?.(id);
  const deadline = Date.now() + 180_000;
  for (;;) {
    const current = await client.actions.get(id);
    if (current.snapshot_hash !== hash) throw new Error("The approved snapshot changed");
    if (current.status.authorization === "AUTHORIZED") break;
    if (current.status.authorization !== "PENDING" || Date.now() >= deadline)
      throw new Error(`Action did not become authorized (${current.status.authorization})`);
    await wait(options.waitMs ?? 1500);
  }
  options.beforeToken?.(); // from here the action is handed to this script: see `notion-agent`
  const token = await client.actions.issueExecutionToken(id);
  if (token.snapshot_hash !== hash || Date.parse(token.expires_at) <= Date.now())
    throw new Error("The execution token no longer covers the proposed action");
  /** @type {"unknown" | "succeeded"} */
  let outcome = "unknown";
  try {
    await options.work();
    outcome = "succeeded";
  } finally {
    // One external attempt. An uncertain reply is recorded for reconciliation.
    await client.actions.reportResult(id, {
      execution_token: token.execution_token,
      outcome,
      cost: { state: "unknown" },
    });
  }
  return client.actions.receipt(id);
}

export const demoProposal = () => ({
  type: "custom.debut_demo",
  payload: { summary: "Run the demo task" },
  estimate: { amount_micros: "0", currency: "USD" },
  expires_at: new Date(Date.now() + 20 * 60_000).toISOString(),
});

if (import.meta.main) {
  const receipt = await runAction(clientFromEnv(), demoProposal(), {
    announced: (id) => process.stdout.write(`Review if requested: ${receiptLink(id)}\n`),
    work: () => Promise.resolve(),
  });
  process.stdout.write(`${receipt.execution.status} · ${receiptLink(receipt.action_id)}\n`);
}
