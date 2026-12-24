// @ts-check
import process from "node:process";
import { setTimeout as wait } from "node:timers/promises";
import { clientFromEnv, receiptLink, required, runAction } from "../typescript-sdk/run.js";
import { APPROVAL_MINUTES, waitMessages } from "../typescript-sdk/wait.js";

const PAGE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PROPERTY_TYPES = ["rich_text", "title"];

/** A page address from Notion's share link: 32 hex digits become the hyphenated lower-case UUID. */
/** @param {string} raw */
export function pageIdOf(raw) {
  const hex = raw.replaceAll("-", "").toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(hex)) throw new Error("Use the page's 32-character id");
  const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  if (!PAGE_ID.test(id)) throw new Error("Use the page's 32-character id");
  return id;
}

/**
 * One delegated `notion.update_page`: the agent writes one text property with its own Notion
 * integration; Levyrail reads the page back with the connected read-only integration.
 * @param {{pageId: string, property: string, propertyType?: string, value: string, token: string, account?: string}} config
 */
export function update(config) {
  const pageId = pageIdOf(config.pageId);
  const type = config.propertyType ?? "rich_text";
  if (!PROPERTY_TYPES.includes(type)) throw new Error("Use rich_text or title");
  if (config.property === "" || config.property.length > 100)
    throw new Error("Use a property name");
  if (config.value.length > 2000) throw new Error("Use at most 2000 characters");
  const payload = {
    page_id: pageId,
    properties: { [config.property]: config.value },
    ...(config.account === undefined ? {} : { account: config.account }),
  };
  return {
    proposal: {
      type: "notion.update_page",
      payload,
      estimate: { amount_micros: "0", currency: "USD" },
      expires_at: new Date(Date.now() + 20 * 60_000).toISOString(),
    },
    /** @param {typeof fetch} request */
    async work(request = globalThis.fetch) {
      const response = await request(`https://api.notion.com/v1/pages/${pageId}`, {
        method: "PATCH",
        redirect: "error",
        signal: globalThis.AbortSignal.timeout(10_000),
        headers: {
          "Content-Type": "application/json",
          "Notion-Version": "2022-06-28",
          Authorization: `Bearer ${config.token}`,
        },
        body: JSON.stringify({
          properties: { [config.property]: { [type]: [{ text: { content: config.value } }] } },
        }),
      });
      if (!response.ok) throw new Error(`Notion returned ${response.status}`);
    },
  };
}

/** @typedef {import("../typescript-sdk/wait.js").Phase} Phase */

export { APPROVAL_MINUTES };
export const { interruptedMessage, failedMessage, onInterrupt } = waitMessages("Notion", "page");

if (import.meta.main) {
  const { proposal, work } = update({
    pageId: required("NOTION_PAGE_ID"),
    property: process.env.NOTION_PROPERTY ?? "Status",
    propertyType: process.env.NOTION_PROPERTY_TYPE,
    value:
      process.env.NOTION_VALUE ??
      `Updated through Levyrail ${new Date().toISOString().slice(0, 16)}Z`,
    token: required("NOTION_TOKEN"),
    account: process.env.LEVYRAIL_NOTION_ACCOUNT,
  });
  const client = clientFromEnv();
  /** @type {{ phase: Phase, id?: string }} */
  const state = { phase: "proposing" };
  const say = (/** @type {string} */ line) => process.stdout.write(line);
  onInterrupt(process, state, say);
  try {
    let receipt = await runAction(client, proposal, {
      announced: (id) => {
        state.id = id;
        state.phase = "waiting";
        say(
          `Approve the page update in the dashboard: ${receiptLink(id)}\n` +
            `Keep this window open: the script waits ${APPROVAL_MINUTES} minutes for your approval, then stops.\n` +
            "Press Ctrl+C to stop; nothing is written to Notion until you approve.\n",
        );
      },
      beforeToken: () => {
        state.phase = "handed";
      },
      work: () => {
        state.phase = "writing";
        return work();
      },
      requireHuman: true,
    });
    state.phase = "checking";
    for (
      let attempt = 0;
      receipt.verification.status === "NOT_CHECKED" && attempt < 20;
      attempt++
    ) {
      await wait(3000);
      receipt = await client.actions.receipt(receipt.action_id);
    }
    say(`Verification ${receipt.verification.status} · ${receiptLink(receipt.action_id)}\n`);
  } catch (error) {
    say(`${failedMessage(error, state.id)}\n`);
    process.exitCode = 1;
  }
}
