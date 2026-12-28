import { ENDED_TEXT, type ApprovalMessage, SLACK_ACTION_IDS } from "./message.js";

// Slack's escaping: `&`, `<` and `>` only; the rest is mrkdwn. Escaping `<` defuses `<!channel>`,
// `<@U…>` and link syntax in anything the agent wrote. What the agent wrote also goes in a code span
// (its name and its summary): Slack makes a link of a bare URL or a domain anywhere else, and
// reads `*`, `_` and `~` as formatting.
const esc = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const code = (s: string): string => `\`${esc(s).replace(/`/g, "'")}\``;

export interface SlackBlock {
  type: "section" | "actions" | "context";
  [key: string]: unknown;
}
export interface SlackMessage {
  /** The notification text and the fallback where blocks cannot be shown. */
  text: string;
  blocks: SlackBlock[];
  unfurl_links: false;
  unfurl_media: false;
}

/**
 * Slack's own question before a decision counts: a slip of the finger on a phone decides nothing. Slack
 * sends the press only after the second button. Fixed words, never the agent's.
 */
const confirm = (decision: "Approve" | "Reject", text: string) => ({
  title: { type: "plain_text", text: `${decision} this action?` },
  text: { type: "plain_text", text },
  confirm: { type: "plain_text", text: decision },
  deny: { type: "plain_text", text: "Go back" },
  style: decision === "Approve" ? "primary" : "danger",
});

export function renderSlack(m: ApprovalMessage): SlackMessage {
  const body = m.fields
    .map((f) => `*${esc(f.label)}:* ${f.code ? code(f.value) : esc(f.value)}`)
    .join("\n");
  const blocks: SlackBlock[] = [
    { type: "section", text: { type: "mrkdwn", text: `*${esc(m.title)}*\n${body}` } },
  ];
  if (m.summary !== null)
    blocks.push({
      type: "section",
      text: { type: "mrkdwn", text: `_The agent's own words:_\n> ${code(m.summary)}` },
    });
  if (m.ended !== null)
    blocks.push({
      type: "context",
      elements: [{ type: "mrkdwn", text: esc(ENDED_TEXT[m.ended]) }],
    });
  else {
    const elements: Record<string, unknown>[] = [];
    if (m.buttons) {
      elements.push(
        {
          type: "button",
          action_id: SLACK_ACTION_IDS.approve,
          value: m.promptId,
          style: "primary",
          text: { type: "plain_text", text: "Approve" },
          confirm: confirm(
            "Approve",
            "It can be carried out as soon as you approve it. Check the details in the message first.",
          ),
        },
        {
          type: "button",
          action_id: SLACK_ACTION_IDS.reject,
          value: m.promptId,
          style: "danger",
          text: { type: "plain_text", text: "Reject" },
          confirm: confirm(
            "Reject",
            "The agent gets no permission for it. This decision is final.",
          ),
        },
      );
    } else
      blocks.push({
        type: "context",
        elements: [
          { type: "mrkdwn", text: "This action must be read in the dashboard: no buttons here." },
        ],
      });
    elements.push({
      type: "button",
      action_id: "lr_open",
      url: m.dashboardUrl,
      text: { type: "plain_text", text: "Open in dashboard" },
    });
    blocks.push({ type: "actions", elements });
  }
  return {
    text: m.ended === null ? "Levyrail: approval needed" : "Levyrail: approval closed",
    blocks,
    unfurl_links: false,
    unfurl_media: false,
  };
}
