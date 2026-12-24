// Walk 6, W6-6: right above Approve and Reject, one line says what each does. Who runs the action
// after Approve depends on its mode; an unknown mode names no one. Two orgs.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionDetail } from "../src/ActionDetail.js";
import { createFakeApi } from "../src/fake-api.js";
import type { FakeApi } from "../src/fake-api.js";
import { ACTION_A1, ACTION_B1, ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

describe.each([
  [ORG_A, ACTION_A1, 0],
  [ORG_B, ACTION_B1, 1],
])("the line above Approve and Reject, org %s", (org, id, index) => {
  function open(mode: string | undefined) {
    const orgs = twoOrgs();
    Object.assign(orgs[index]?.actions[0] ?? {}, { content: { title: "Winter opening hours" } });
    const fake = createFakeApi(orgs);
    fake.signInAs(org);
    const api: FakeApi = {
      ...fake,
      getAction: async (actionId) => {
        const status = await fake.getAction(actionId);
        return { ...status, execution_mode: mode } as typeof status;
      },
    };
    render(<ActionDetail api={api} id={id} />);
  }

  it.each([
    ["managed", "Approve lets Levyrail run this version now. Reject stops it: it will not run."],
    ["delegated", "Approve lets your agent run this version. Reject stops it: it will not run."],
    [undefined, "Approve lets this version run. Reject stops it: it will not run."],
  ])("mode %s", async (mode, line) => {
    open(mode);
    const approve = await screen.findByRole("button", { name: "Approve this version" });
    const hint = approve.parentElement?.previousElementSibling;
    expect(hint?.textContent).toBe(line);
  });
});
