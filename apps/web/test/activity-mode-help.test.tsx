// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Activity } from "../src/Activity.js";
import { createFakeApi } from "../src/fake-api.js";
import { ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

describe.each([ORG_A, ORG_B])("Activity in org %s", (org) => {
  it("says under the table what each Mode word means (walk 4, finding 8)", async () => {
    window.history.replaceState(null, "", "/activity");
    const fake = createFakeApi(twoOrgs());
    fake.signInAs(org);
    render(<Activity api={fake} />);
    await screen.findByRole("columnheader", { name: "Mode" });
    const help = screen.getByText(/^Mode:/);
    expect(help.textContent).toMatch(/delegated means your own agent ran the action/);
    expect(help.textContent).toMatch(/managed means Levyrail ran it/);
    expect(help.textContent).toMatch(/sandbox is a test action/);
    expect(help.closest("table")).toBeNull();
  });
});
