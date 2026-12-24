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

const PRODUCTION = "https://api.levyrail.com";
/** @param {string} baseUrl */
const isProduction = (baseUrl) => baseUrl.replace(/\/+$/, "") === PRODUCTION;
const baseUrlFromEnv = () => process.env.LEVYRAIL_BASE_URL ?? PRODUCTION;

export const clientFromEnv = () =>
  createClient({ apiKey: required("LEVYRAIL_API_KEY"), baseUrl: baseUrlFromEnv() });

/** How long `runAction` waits for a person to approve, in milliseconds. */
export const APPROVAL_WAIT_MS = 180_000;

/** @param {string} id */
export const receiptLink = (id) => `https://app.levyrail.com/actions/${id}`;

/**
 * Where to look at an action afterwards: the dashboard link for the real API, and the action's id
 * for any other base URL (which has no dashboard page for it).
 * @param {string} baseUrl
 * @param {string} id
 */
export const whereIs = (baseUrl, id) => (isProduction(baseUrl) ? receiptLink(id) : `action ${id}`);

/**
 * What to tell a person while the action waits for approval, as lines of text. The dashboard link
 * only exists for the real API: on any other base URL (the contract mock, a local server) it would
 * point at a page that does not know the action, so the lines show the approval call instead. The
 * human key is never printed: the call names the variable that holds it.
 * @param {{ baseUrl: string, id: string, hash: string }} action
 */
export function waitHint({ baseUrl, id, hash }) {
  const minutes = APPROVAL_WAIT_MS / 60_000;
  const wait = `If the policy asks for approval, keep this window open: the script waits ${minutes} minutes for it, then stops.\n`;
  if (isProduction(baseUrl)) return `Approve it in the dashboard: ${receiptLink(id)}\n${wait}`;
  const url = `${baseUrl.replace(/\/+$/, "")}/v1/approvals/${id}/decision`;
  return (
    `This is not the real API, so there is no dashboard link. Approve it from a second terminal, ` +
    `with a human key in LEVYRAIL_HUMAN_KEY:\n` +
    `curl -sS -X POST ${url} -H "Authorization: Bearer $LEVYRAIL_HUMAN_KEY" ` +
    `-H "Content-Type: application/json" ` +
    `-d '{"decision":"approve","snapshot_hash":"${hash}"}'\n${wait}`
  );
}

/**
 * @param {ReturnType<typeof createClient>} client
 * @param {Parameters<ReturnType<typeof createClient>["actions"]["propose"]>[0]} proposal
 * @param {{ work: () => Promise<void>, announced?: (id: string, hash: string) => void,
 *           beforeToken?: () => void, requireHuman?: boolean, waitMs?: number }} options
 */
export async function runAction(client, proposal, options) {
  const { action_id: id, snapshot_hash: hash, policy } = await client.actions.propose(proposal);
  if (policy.decision === "DENY") throw new Error("Policy denied the proposal");
  if (options.requireHuman && policy.decision !== "REQUIRE_APPROVAL")
    throw new Error("Configure the policy to require approval before publishing");
  options.announced?.(id, hash);
  const deadline = Date.now() + APPROVAL_WAIT_MS;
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
    announced: (id, hash) =>
      process.stdout.write(waitHint({ baseUrl: baseUrlFromEnv(), id, hash })),
    work: () => Promise.resolve(),
  });
  process.stdout.write(
    `${receipt.execution.status} · ${whereIs(baseUrlFromEnv(), receipt.action_id)}\n`,
  );
}
