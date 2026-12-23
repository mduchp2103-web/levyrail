// @ts-check
import { Buffer } from "node:buffer";
import process from "node:process";
import { setTimeout as wait } from "node:timers/promises";
import { URL } from "node:url";
import { clientFromEnv, receiptLink, required, runAction } from "../typescript-sdk/run.js";
import { APPROVAL_MINUTES, waitMessages } from "../typescript-sdk/wait.js";

/** @typedef {import("../typescript-sdk/wait.js").Phase} Phase */

export const { interruptedMessage, failedMessage, onInterrupt } = waitMessages("WordPress", "post");

/** @param {{origin: string, postId: string, publicUrl: string, marker: string, username: string, password: string}} config */
export function publishing(config) {
  const site = new URL(config.origin);
  const publicUrl = new URL(config.publicUrl);
  if ([site, publicUrl].some((url) => url.protocol !== "https:" || url.username || url.password))
    throw new Error("Use credential-free HTTPS URLs");
  if (!/^[1-9][0-9]*$/.test(config.postId)) throw new Error("Use a numeric draft ID");
  const url = new URL(`/wp-json/wp/v2/posts/${config.postId}`, site.origin).href;
  return {
    proposal: {
      type: "http.request",
      payload: {
        method: "POST",
        url,
        summary: `Publish WordPress draft ${config.postId} without editing its content`,
        verification: {
          check: "http_check",
          url: publicUrl.href,
          expect: { status: 200, body_contains: config.marker },
        },
      },
      estimate: { amount_micros: "0", currency: "USD" },
      expires_at: new Date(Date.now() + 20 * 60_000).toISOString(),
    },
    /** @param {typeof fetch} request */
    async work(request = globalThis.fetch) {
      const response = await request(url, {
        method: "POST",
        redirect: "error",
        signal: globalThis.AbortSignal.timeout(10_000),
        headers: {
          "Content-Type": "application/json",
          Authorization: `Basic ${Buffer.from(`${config.username}:${config.password}`).toString("base64")}`,
        },
        body: JSON.stringify({ status: "publish" }),
      });
      if (!response.ok) throw new Error(`WordPress returned ${response.status}`);
    },
  };
}

if (import.meta.main) {
  const { proposal, work } = publishing({
    origin: required("WORDPRESS_ORIGIN"),
    postId: required("WORDPRESS_DRAFT_ID"),
    publicUrl: required("WORDPRESS_PUBLIC_URL"),
    marker: required("WORDPRESS_EXPECTED_MARKER"),
    username: required("WORDPRESS_USER"),
    password: required("WORDPRESS_APP_PASSWORD"),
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
          `Approve the publish: ${receiptLink(id)}\n` +
            `Keep this window open: the script waits ${APPROVAL_MINUTES} minutes for your approval, then stops.\n` +
            "Press Ctrl+C to stop; nothing is written to WordPress until you approve.\n",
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
      receipt.verification.status === "NOT_CHECKED" && attempt < 10;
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
