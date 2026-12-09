import { obj, slackPayloadOf, slackWhoOf } from "./slack-payload.js";
import {
  PRESS_ANSWERS,
  type PressDecision,
  type PressResult,
  parseSlackAction,
} from "./message.js";

// A Slack button press (spec §4): the request Slack sends to the interactivity URL. The signature
// is checked first, on the raw body (`verifySlackSignature`); only then is the body read here.
// Pure: no database, no network. Anything that is not exactly one press of our Approve or Reject
// button answers `null`, and the route acknowledges it and does nothing.

/** Slack's own host for `response_url`: an answer is never posted anywhere else. */
const RESPONSE_URL = /^https:\/\/hooks\.slack\.com\/actions\/[A-Za-z0-9/_-]{1,400}$/;

export interface SlackPress {
  /** The installation the press came from: `resolve_chat_press` must find the prompt in it. */
  teamId: string;
  /** The person who pressed, from Slack's own fields, never from a message text. */
  userId: string;
  decision: PressDecision;
  promptId: string;
  /** Where the answer to the press goes (an ephemeral message), or `null` if Slack sent none. */
  responseUrl: string | null;
}

/**
 * Reads one press from the raw body of Slack's interactivity request:
 * `application/x-www-form-urlencoded` with a single `payload` field holding JSON of
 * `type: "block_actions"`, with exactly one action. The team and the user come from the payload's
 * `team.id` and `user.id`; `user.team_id` (the presser's home workspace, always sent by Slack) must
 * equal `team.id`: a Slack Connect guest or a Grid user homed elsewhere is refused, and the linking
 * of §2 must read the team the same way. An org-wide Grid install (`team: null` with an
 * `enterprise`) is refused on purpose: the installation is per workspace (spec §6).
 * The route posts to `responseUrl` with redirects refused (`redirect: "error"`): the regex checks
 * the address, not where Slack's host might send it.
 */
export function parseSlackInteraction(rawBody: string): SlackPress | null {
  const p = slackPayloadOf(rawBody);
  if (p === undefined || p["type"] !== "block_actions") return null;
  const who = slackWhoOf(p);
  if (who === null) return null;
  const actions = p["actions"];
  if (!Array.isArray(actions) || actions.length !== 1) return null;
  const action = obj(actions[0]);
  if (action === undefined) return null;
  const button = parseSlackAction(action["action_id"], action["value"]);
  if (button === null) return null;
  const url = p["response_url"];
  const responseUrl = typeof url === "string" && RESPONSE_URL.test(url) ? url : null;
  return { ...who, decision: button.decision, promptId: button.promptId, responseUrl };
}

/** The body posted to `response_url`: only the presser sees it; the prompt itself is not replaced. */
export function slackPressReply(result: PressResult): {
  response_type: "ephemeral";
  replace_original: false;
  text: string;
} {
  return { response_type: "ephemeral", replace_original: false, text: PRESS_ANSWERS[result] };
}
