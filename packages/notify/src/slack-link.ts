// Linking a Slack account (spec §2 step 2): the person presses "Connect" in the Levyrail app's home
// tab, types the code from the dashboard in a modal, and submits it. Pure: the views Levyrail sends
// (`views.publish`, `views.open`) and the reading of Slack's two requests (the button press and the
// modal's submission). Each request is read only after `verifySlackSignature` on its raw body. The
// team and the user come from Slack's own fields, never from what was typed (spec §2 step 3).

/** The ids Levyrail gives its own Slack elements: anything else is not ours. */
export const SLACK_LINK_IDS = {
  connect: "lr_connect",
  modal: "lr_link",
  codeBlock: "lr_code",
  codeInput: "code",
} as const;

/** What a person may type: generous, as Telegram's route; the route spells it and checks it. */
export const SLACK_CODE_MAX = 64;

export const SLACK_LINK_TEXT = {
  home: "Levyrail sends approval requests here, to you only. To link this Slack account, make a code in the Levyrail dashboard (Settings, Notifications), then press Connect.",
  pending:
    "This Slack account is linked. Confirm it in the Levyrail dashboard (Settings, Notifications) before it can approve anything.",
  invalid:
    "This code is not valid. A code works once, for 10 minutes: make a new one in the Levyrail dashboard.",
} as const;

const TEAM_ID = /^T[A-Z0-9]{2,20}$/;
const USER_ID = /^[UW][A-Z0-9]{2,20}$/;
/** Slack's `trigger_id` (needed by `views.open`, valid 3 seconds): digits, dots and hex. */
const TRIGGER_ID = /^[0-9]{1,20}\.[0-9]{1,20}\.[0-9a-f]{16,64}$/;

const obj = (v: unknown): Record<string, unknown> | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;

/** The JSON `payload` of an interactivity request, or undefined: one form field and nothing else. */
function payloadOf(rawBody: string): Record<string, unknown> | undefined {
  const form = new URLSearchParams(rawBody);
  const all = form.getAll("payload");
  if (all.length !== 1 || [...form.keys()].length !== 1) return undefined;
  try {
    return obj(JSON.parse(all[0] ?? ""));
  } catch {
    return undefined;
  }
}

/** Team and user of a payload, as `parseSlackInteraction` reads them: the home team only. */
function whoOf(p: Record<string, unknown>): { teamId: string; userId: string } | null {
  const teamId = obj(p["team"])?.["id"];
  const user = obj(p["user"]);
  const userId = user?.["id"];
  if (typeof teamId !== "string" || !TEAM_ID.test(teamId)) return null;
  if (typeof userId !== "string" || !USER_ID.test(userId)) return null;
  if (user?.["team_id"] !== teamId) return null;
  return { teamId, userId };
}

/** The home tab (`views.publish`): the explanation and one Connect button. No data of the org. */
export function renderSlackHome(): { type: "home"; blocks: Record<string, unknown>[] } {
  return {
    type: "home",
    blocks: [
      { type: "section", text: { type: "mrkdwn", text: SLACK_LINK_TEXT.home } },
      {
        type: "actions",
        elements: [
          {
            type: "button",
            action_id: SLACK_LINK_IDS.connect,
            style: "primary",
            text: { type: "plain_text", text: "Connect" },
          },
        ],
      },
    ],
  };
}

/** The modal opened by Connect (`views.open`): one input for the code. */
export function renderSlackLinkModal(): Record<string, unknown> {
  return {
    type: "modal",
    callback_id: SLACK_LINK_IDS.modal,
    title: { type: "plain_text", text: "Link to Levyrail" },
    submit: { type: "plain_text", text: "Link" },
    close: { type: "plain_text", text: "Cancel" },
    blocks: [
      {
        type: "input",
        block_id: SLACK_LINK_IDS.codeBlock,
        label: { type: "plain_text", text: "Code from the dashboard" },
        element: {
          type: "plain_text_input",
          action_id: SLACK_LINK_IDS.codeInput,
          max_length: SLACK_CODE_MAX,
        },
      },
    ],
  };
}

/** A press of Connect in the home tab: who pressed, and the `trigger_id` that opens the modal. */
export function parseSlackConnectPress(
  rawBody: string,
): { teamId: string; userId: string; triggerId: string } | null {
  const p = payloadOf(rawBody);
  if (p === undefined || p["type"] !== "block_actions") return null;
  if (obj(p["view"])?.["type"] !== "home") return null;
  const who = whoOf(p);
  if (who === null) return null;
  const actions = p["actions"];
  if (!Array.isArray(actions) || actions.length !== 1) return null;
  if (obj(actions[0])?.["action_id"] !== SLACK_LINK_IDS.connect) return null;
  const triggerId = p["trigger_id"];
  if (typeof triggerId !== "string" || !TRIGGER_ID.test(triggerId)) return null;
  return { ...who, triggerId };
}

/**
 * The modal's submission: who submitted and what they typed (at most {@link SLACK_CODE_MAX}
 * characters, not yet spelled: the route normalises it and checks its HMAC, as for Telegram).
 */
export function parseSlackLinkSubmission(
  rawBody: string,
): { teamId: string; userId: string; typed: string } | null {
  const p = payloadOf(rawBody);
  if (p === undefined || p["type"] !== "view_submission") return null;
  const view = obj(p["view"]);
  if (view?.["callback_id"] !== SLACK_LINK_IDS.modal) return null;
  const who = whoOf(p);
  if (who === null) return null;
  const values = obj(obj(view["state"])?.["values"]);
  const input = obj(obj(values?.[SLACK_LINK_IDS.codeBlock])?.[SLACK_LINK_IDS.codeInput]);
  const typed = input?.["value"];
  if (typeof typed !== "string") return null;
  const trimmed = typed.trim();
  if (trimmed === "" || trimmed.length > SLACK_CODE_MAX) return null;
  return { ...who, typed: trimmed };
}

/**
 * The answer to a submission, sent as the HTTP response (Slack reads it within 3 seconds):
 * `pending` replaces the modal with the "confirm in the dashboard" text; `invalid` shows the error
 * under the input; `throttled` closes the modal and says nothing (spec §2 step 3).
 */
export function slackLinkAnswer(
  outcome: "pending" | "invalid" | "throttled",
): Record<string, unknown> {
  if (outcome === "throttled") return { response_action: "clear" };
  if (outcome === "invalid")
    return {
      response_action: "errors",
      errors: { [SLACK_LINK_IDS.codeBlock]: SLACK_LINK_TEXT.invalid },
    };
  return {
    response_action: "update",
    view: {
      type: "modal",
      title: { type: "plain_text", text: "Link to Levyrail" },
      close: { type: "plain_text", text: "Close" },
      blocks: [{ type: "section", text: { type: "plain_text", text: SLACK_LINK_TEXT.pending } }],
    },
  };
}
