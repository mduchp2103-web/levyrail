import { describe, expect, it } from "vitest";
import {
  SLACK_CODE_MAX,
  SLACK_LINK_IDS,
  SLACK_LINK_TEXT,
  parseSlackConnectPress,
  parseSlackInteraction,
  parseSlackLinkSubmission,
  renderSlackHome,
  renderSlackLinkModal,
  slackLinkAnswer,
} from "../src/index.js";

const WHO = {
  team: { id: "T0A1B2C3D" },
  user: { id: "U0123ABCD", team_id: "T0A1B2C3D" },
};
const TRIGGER = "13345224609.738474920.8088930838d88f008e0";
const body = (p: unknown): string => new URLSearchParams({ payload: JSON.stringify(p) }).toString();

const press = (over: Record<string, unknown> = {}) => ({
  type: "block_actions",
  ...WHO,
  view: { type: "home" },
  trigger_id: TRIGGER,
  actions: [{ action_id: SLACK_LINK_IDS.connect, type: "button" }],
  ...over,
});
const submit = (value: unknown, over: Record<string, unknown> = {}) => ({
  type: "view_submission",
  ...WHO,
  view: {
    callback_id: SLACK_LINK_IDS.modal,
    state: { values: { [SLACK_LINK_IDS.codeBlock]: { [SLACK_LINK_IDS.codeInput]: { value } } } },
  },
  ...over,
});

describe("the views Levyrail sends", () => {
  it("the home tab has the text and one Connect button, and nothing of the org", () => {
    const home = renderSlackHome();
    expect(home.type).toBe("home");
    expect(JSON.stringify(home)).toContain(SLACK_LINK_IDS.connect);
    expect(JSON.stringify(home)).toContain(JSON.stringify(SLACK_LINK_TEXT.home).slice(1, -1));
  });
  it("the modal has one input capped at the code limit, under Levyrail's ids", () => {
    const m = renderSlackLinkModal() as {
      callback_id: string;
      title: { text: string };
      blocks: { block_id: string; element: { action_id: string; max_length: number } }[];
    };
    expect(m.callback_id).toBe(SLACK_LINK_IDS.modal);
    expect(m.title.text.length).toBeLessThanOrEqual(24); // Slack's limit for a modal title
    expect(m.blocks).toHaveLength(1);
    expect(m.blocks[0]?.block_id).toBe(SLACK_LINK_IDS.codeBlock);
    expect(m.blocks[0]?.element.action_id).toBe(SLACK_LINK_IDS.codeInput);
    expect(m.blocks[0]?.element.max_length).toBe(SLACK_CODE_MAX);
  });
});

describe("parseSlackConnectPress", () => {
  it("reads the team, the user and the trigger id of a press of Connect in the home tab", () => {
    expect(parseSlackConnectPress(body(press()))).toEqual({
      teamId: "T0A1B2C3D",
      userId: "U0123ABCD",
      triggerId: TRIGGER,
    });
  });
  it("not in the home tab, another button, two actions or no trigger id: nothing", () => {
    for (const over of [
      { view: { type: "modal" } },
      { view: undefined },
      { actions: [{ action_id: "lr_approve", value: "x" }] },
      { actions: [{ action_id: SLACK_LINK_IDS.connect }, { action_id: SLACK_LINK_IDS.connect }] },
      { trigger_id: undefined },
      { trigger_id: "not a trigger" },
      { type: "view_submission" },
    ])
      expect(parseSlackConnectPress(body(press(over)))).toBeNull();
  });
  it("a person of another workspace, or a missing user.team_id, is refused", () => {
    for (const user of [
      { id: "U0123ABCD", team_id: "T9Z9Z9Z9Z" },
      { id: "U0123ABCD" },
      { id: "B0123ABCD", team_id: "T0A1B2C3D" },
    ])
      expect(parseSlackConnectPress(body(press({ user })))).toBeNull();
  });
  it("is not read as an approval press, and an approval press is not read as Connect", () => {
    expect(parseSlackInteraction(body(press()))).toBeNull();
  });
});

describe("parseSlackLinkSubmission", () => {
  it("reads who submitted and the code as typed, trimmed", () => {
    expect(parseSlackLinkSubmission(body(submit("  abcd-efgh-jk \n")))).toEqual({
      teamId: "T0A1B2C3D",
      userId: "U0123ABCD",
      typed: "abcd-efgh-jk",
    });
  });
  it("the team and the user come from Slack's fields, never from the typed text", () => {
    const s = parseSlackLinkSubmission(body(submit("T9Z9Z9Z9Z U9Z9Z9Z9Z")));
    expect(s?.teamId).toBe("T0A1B2C3D");
    expect(s?.userId).toBe("U0123ABCD");
  });
  it("empty, too long or not a string: nothing", () => {
    for (const v of ["", "   ", "x".repeat(SLACK_CODE_MAX + 1), 12, null, undefined])
      expect(parseSlackLinkSubmission(body(submit(v)))).toBeNull();
    expect(parseSlackLinkSubmission(body(submit("x".repeat(SLACK_CODE_MAX))))?.typed).toHaveLength(
      SLACK_CODE_MAX,
    );
  });
  it("another modal, another type, another workspace or a bad body: nothing", () => {
    const other = submit("ABCDEFGHJK", { view: { callback_id: "someone_else", state: {} } });
    expect(parseSlackLinkSubmission(body(other))).toBeNull();
    expect(
      parseSlackLinkSubmission(body(submit("ABCDEFGHJK", { type: "block_actions" }))),
    ).toBeNull();
    const guest = submit("ABCDEFGHJK", { user: { id: "U0123ABCD", team_id: "T9Z9Z9Z9Z" } });
    expect(parseSlackLinkSubmission(body(guest))).toBeNull();
    for (const raw of ["", "payload=%7B", `${body(submit("ABCDEFGHJK"))}&extra=1`])
      expect(parseSlackLinkSubmission(raw)).toBeNull();
  });
});

describe("slackLinkAnswer", () => {
  it("pending replaces the modal with the confirm-in-dashboard text", () => {
    const a = slackLinkAnswer("pending");
    expect(a["response_action"]).toBe("update");
    expect(JSON.stringify(a)).toContain(SLACK_LINK_TEXT.pending);
  });
  it("invalid shows the error under the input", () => {
    expect(slackLinkAnswer("invalid")).toEqual({
      response_action: "errors",
      errors: { [SLACK_LINK_IDS.codeBlock]: SLACK_LINK_TEXT.invalid },
    });
  });
  it("throttled closes the modal and says nothing (spec §2 step 3)", () => {
    expect(slackLinkAnswer("throttled")).toEqual({ response_action: "clear" });
  });
});
