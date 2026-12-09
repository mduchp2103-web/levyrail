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

/** Slack ids: a workspace `T…`, a user `U…` or `W…` (Enterprise Grid). Upper case, no space. */
const TEAM_ID = /^T[A-Z0-9]{2,20}$/;
const USER_ID = /^[UW][A-Z0-9]{2,20}$/;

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

const obj = (v: unknown): Record<string, unknown> | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;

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
  const form = new URLSearchParams(rawBody);
  const all = form.getAll("payload");
  if (all.length !== 1 || [...form.keys()].length !== 1) return null;
  let payload: unknown;
  try {
    payload = JSON.parse(all[0] ?? "");
  } catch {
    return null;
  }
  const p = obj(payload);
  if (p === undefined || p["type"] !== "block_actions") return null;
  const teamId = obj(p["team"])?.["id"];
  const user = obj(p["user"]);
  const userId = user?.["id"];
  if (typeof teamId !== "string" || !TEAM_ID.test(teamId)) return null;
  if (typeof userId !== "string" || !USER_ID.test(userId)) return null;
  if (user?.["team_id"] !== teamId) return null;
  const actions = p["actions"];
  if (!Array.isArray(actions) || actions.length !== 1) return null;
  const action = obj(actions[0]);
  if (action === undefined) return null;
  const button = parseSlackAction(action["action_id"], action["value"]);
  if (button === null) return null;
  const url = p["response_url"];
  const responseUrl = typeof url === "string" && RESPONSE_URL.test(url) ? url : null;
  return { teamId, userId, decision: button.decision, promptId: button.promptId, responseUrl };
}

/** The body posted to `response_url`: only the presser sees it; the prompt itself is not replaced. */
export function slackPressReply(result: PressResult): {
  response_type: "ephemeral";
  replace_original: false;
  text: string;
} {
  return { response_type: "ephemeral", replace_original: false, text: PRESS_ANSWERS[result] };
}
