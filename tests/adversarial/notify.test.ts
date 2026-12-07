import { expect, it } from "vitest";
import {
  buildApprovalMessage,
  renderSlack,
  renderTelegram,
} from "../../packages/notify/src/index.js";

it("renders decisive values as code and derives buttons from the action type", () => {
  const input = {
    promptId: "0b9f6c4e-5d2a-4a6e-9c1f-2f6c7a8b9d10",
    actionType: "http.request",
    agentName: "report-agent",
    estimate: { amount_micros: "0", currency: "USD" },
    expiresAt: "2026-12-07T10:00:00.000Z",
    summary: "Requested the daily report",
    payload: { method: "GET", url: "https://api.example.test/report" },
    dashboardUrl: "https://app.example.test/actions/fixture",
  };
  const supported = buildApprovalMessage(input);
  const telegram = renderTelegram(supported);
  const slack = renderSlack(supported);
  expect(telegram.text).toContain("<code>https://api.example.test/report</code>");
  expect(telegram.link_preview_options.is_disabled).toBe(true);
  expect(JSON.stringify(slack.blocks[0])).toContain("`https://api.example.test/report`");
  expect(slack.unfurl_links).toBe(false);

  const unsupported = buildApprovalMessage({ ...input, actionType: "custom.report" });
  expect(renderTelegram(unsupported).reply_markup.inline_keyboard).toEqual([
    [{ text: "Open in dashboard", url: input.dashboardUrl }],
  ]);
  expect(renderSlack(unsupported).blocks.filter(({ type }) => type === "actions")).toMatchObject([
    { elements: [{ action_id: "lr_open", url: input.dashboardUrl }] },
  ]);
});
