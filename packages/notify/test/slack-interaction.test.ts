import { describe, expect, it } from "vitest";
import {
  PRESS_ANSWERS,
  SLACK_ACTION_IDS,
  parseSlackInteraction,
  slackPressReply,
} from "../src/index.js";

const PROMPT = "0b6f3a52-6c8e-4d1a-9b2f-7e4c1d0a9f31";
const RESPONSE_URL = "https://hooks.slack.com/actions/T0A1B2C3D/12345/AbCdEf";

/** The payload Slack sends for a press of one button (block_actions), with overrides. */
function payload(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "block_actions",
    team: { id: "T0A1B2C3D", domain: "acme" },
    user: { id: "U0123ABCD", username: "alex", team_id: "T0A1B2C3D" },
    actions: [{ action_id: SLACK_ACTION_IDS.approve, value: PROMPT, type: "button" }],
    response_url: RESPONSE_URL,
    ...over,
  };
}
const body = (p: unknown): string => new URLSearchParams({ payload: JSON.stringify(p) }).toString();

describe("parseSlackInteraction", () => {
  it("reads one press of Approve or Reject: team, user, decision, prompt, response URL", () => {
    expect(parseSlackInteraction(body(payload()))).toEqual({
      teamId: "T0A1B2C3D",
      userId: "U0123ABCD",
      decision: "approve",
      promptId: PROMPT,
      responseUrl: RESPONSE_URL,
    });
    const reject = payload({
      actions: [{ action_id: SLACK_ACTION_IDS.reject, value: PROMPT, type: "button" }],
    });
    expect(parseSlackInteraction(body(reject))?.decision).toBe("reject");
  });

  it("an Enterprise Grid user id (W…) is a person too", () => {
    const p = payload({ user: { id: "W0123ABCD", team_id: "T0A1B2C3D" } });
    expect(parseSlackInteraction(body(p))?.userId).toBe("W0123ABCD");
  });

  it("the Open in dashboard button, another action id or a bad prompt id is not a press", () => {
    for (const a of [
      { action_id: "lr_open", url: "https://app.example/actions/x", type: "button" },
      { action_id: "other", value: PROMPT },
      { action_id: SLACK_ACTION_IDS.approve, value: "not-a-uuid" },
      { action_id: SLACK_ACTION_IDS.approve, value: PROMPT.toUpperCase() },
      { action_id: SLACK_ACTION_IDS.approve },
    ])
      expect(parseSlackInteraction(body(payload({ actions: [a] })))).toBeNull();
  });

  it("zero or two actions in one payload is not a press", () => {
    const one = { action_id: SLACK_ACTION_IDS.approve, value: PROMPT };
    expect(parseSlackInteraction(body(payload({ actions: [] })))).toBeNull();
    expect(parseSlackInteraction(body(payload({ actions: [one, one] })))).toBeNull();
    expect(parseSlackInteraction(body(payload({ actions: one })))).toBeNull();
  });

  it("another interaction type (a modal, a shortcut) is not a press", () => {
    for (const type of ["view_submission", "shortcut", "message_action", undefined])
      expect(parseSlackInteraction(body(payload({ type })))).toBeNull();
  });

  it("the team and the user come from Slack's fields and must be well-formed", () => {
    for (const over of [
      { team: undefined },
      { team: { id: "" } },
      { team: { id: "t0a1b2c3d" } },
      { team: { id: 12 } },
      { user: undefined },
      { user: { id: "B0123ABCD" } },
      { user: { id: "U0123 ABCD" } },
    ])
      expect(parseSlackInteraction(body(payload(over)))).toBeNull();
  });

  it("a person of another workspace (user.team_id differs from team.id) is refused", () => {
    const p = payload({ user: { id: "U0123ABCD", team_id: "T9Z9Z9Z9Z" } });
    expect(parseSlackInteraction(body(p))).toBeNull();
  });

  it("user.team_id is required and must be a string (Slack always sends it)", () => {
    for (const user of [{ id: "U0123ABCD" }, { id: "U0123ABCD", team_id: 12 }])
      expect(parseSlackInteraction(body(payload({ user })))).toBeNull();
  });

  it("an org-wide Grid install (team null, an enterprise object) is refused", () => {
    const p = payload({ team: null, enterprise: { id: "E0A1B2C3D" } });
    expect(parseSlackInteraction(body(p))).toBeNull();
  });

  it("the body must be exactly one `payload` field holding a JSON object", () => {
    const json = JSON.stringify(payload());
    for (const raw of [
      "",
      json,
      "payload=",
      "payload=%7Bnot%20json",
      "payload=%5B%5D",
      `${body(payload())}&payload=${encodeURIComponent(json)}`,
      `${body(payload())}&extra=1`,
    ])
      expect(parseSlackInteraction(raw)).toBeNull();
  });

  it("a response URL that is not Slack's own is dropped, never followed", () => {
    for (const url of [
      "http://hooks.slack.com/actions/T0A1B2C3D/1/x",
      "https://hooks.slack.com.evil.example/actions/x",
      "https://evil.example/actions/x",
      "https://hooks.slack.com/services/T0/B0/x",
      "https://hooks.slack.com/actions/x?y=1",
      42,
      undefined,
    ]) {
      const press = parseSlackInteraction(body(payload({ response_url: url })));
      expect(press?.promptId).toBe(PROMPT);
      expect(press?.responseUrl).toBeNull();
    }
  });
});

describe("slackPressReply", () => {
  it("answers only the presser, with the closed text, and leaves the prompt in place", () => {
    for (const r of Object.keys(PRESS_ANSWERS) as (keyof typeof PRESS_ANSWERS)[])
      expect(slackPressReply(r)).toEqual({
        response_type: "ephemeral",
        replace_original: false,
        text: PRESS_ANSWERS[r],
      });
  });
});
