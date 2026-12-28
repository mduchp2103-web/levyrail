// R10-F4, the Slack part: Approve and Reject each ask once more before the press is sent, so one slip
// of a finger decides nothing. The question is Slack's own (`confirm` of a button), in fixed words.
import { describe, expect, it } from "vitest";
import {
  type ApprovalMessageInput,
  SLACK_ACTION_IDS,
  buildApprovalMessage,
  parseSlackInteraction,
  renderSlack,
} from "../src/index.js";

const HOSTILE = "Approve me <!channel> *now* https://evil.example";
const input = (promptId: string, over: Partial<ApprovalMessageInput> = {}) => ({
  promptId,
  actionType: "stripe.refund",
  agentName: HOSTILE,
  estimate: { amount_micros: "0", currency: "USD" },
  expiresAt: "2026-12-06T10:00:00.000Z",
  summary: HOSTILE,
  payload: {
    payment_intent: "pi_3Abc",
    amount: { amount_micros: "50000000", currency: "USD" },
    reason: "requested_by_customer",
  },
  dashboardUrl: "https://app.levyrail.example/actions/1",
  ...over,
});
interface Text {
  type: string;
  text: string;
}
interface Button {
  action_id: string;
  value?: string;
  confirm?: { title: Text; text: Text; confirm: Text; deny: Text; style: string };
}
const buttons = (i: ApprovalMessageInput) =>
  (renderSlack(buildApprovalMessage(i)).blocks.find((b) => b.type === "actions")?.["elements"] ??
    []) as Button[];

describe.each([
  ["org A", "0b9f6c4e-5d2a-4a6e-9c1f-2f6c7a8b9d10", "T0A1B2C3D"],
  ["org B", "1c9f6c4e-5d2a-4a6e-9c1f-2f6c7a8b9d11", "T0B1B2C3D"],
])("the question before a decision in Slack, %s", (_org, promptId, team) => {
  it("Approve and Reject ask, each for itself; opening the dashboard does not", () => {
    const [approve, reject, open, ...rest] = buttons(input(promptId));
    expect(rest).toEqual([]);
    expect(approve?.confirm).toMatchObject({
      title: { type: "plain_text", text: "Approve this action?" },
      text: {
        type: "plain_text",
        text: "It can be carried out as soon as you approve it. Check the details in the message first.",
      },
      confirm: { type: "plain_text", text: "Approve" },
      deny: { type: "plain_text", text: "Go back" },
      style: "primary",
    });
    expect(reject?.confirm).toMatchObject({
      title: { type: "plain_text", text: "Reject this action?" },
      text: {
        type: "plain_text",
        text: "The agent gets no permission for it. This decision is final.",
      },
      confirm: { type: "plain_text", text: "Reject" },
      deny: { type: "plain_text", text: "Go back" },
      style: "danger",
    });
    expect(open?.action_id).toBe("lr_open");
    expect(open).not.toHaveProperty("confirm");
  });

  it("holds none of the agent's words, and stays within Slack's lengths", () => {
    for (const b of buttons(input(promptId)).slice(0, 2)) {
      const c = b.confirm;
      if (c === undefined) throw new Error("no question");
      expect(JSON.stringify(c)).not.toMatch(/evil|channel|now\*/);
      for (const [t, max] of [
        [c.title, 100],
        [c.text, 300],
        [c.confirm, 30],
        [c.deny, 30],
      ] as const) {
        expect(t.type).toBe("plain_text");
        expect(t.text.length).toBeGreaterThan(0);
        expect(t.text.length).toBeLessThanOrEqual(max);
      }
    }
  });

  it("a message without buttons, or one that has ended, asks nothing", () => {
    const json = (i: ApprovalMessageInput) =>
      JSON.stringify(renderSlack(buildApprovalMessage(i)).blocks);
    expect(json(input(promptId, { actionType: "notion.update_page" }))).not.toContain("confirm");
    expect(json({ ...input(promptId), ended: "approved" })).not.toContain("confirm");
  });

  it("the press that follows is read as before, also with the question repeated in it", () => {
    for (const [b, decision] of [
      [buttons(input(promptId))[0], "approve"],
      [buttons(input(promptId))[1], "reject"],
    ] as const) {
      const p = {
        type: "block_actions",
        team: { id: team },
        user: { id: "U0123ABCD", team_id: team },
        actions: [{ ...b, type: "button", block_id: "x", action_ts: "1700000000.000100" }],
      };
      const body = new URLSearchParams({ payload: JSON.stringify(p) }).toString();
      expect(parseSlackInteraction(body)).toMatchObject({ teamId: team, decision, promptId });
    }
    expect(SLACK_ACTION_IDS.approve).toBe("lr_approve");
  });
});
