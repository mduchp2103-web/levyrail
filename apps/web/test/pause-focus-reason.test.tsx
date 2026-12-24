// Walk 11, finding 7: "Pause all agents?" opened with the focus on Close (×), off screen while the
// sheet slid in. The Reason field, the one thing to fill, now takes it, for Pause and for Resume.
// The stand-in makes the page behind an open modal dialog inert, as a browser does, so a focus()
// that ran before showModal would not pass here. Two workspaces.
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createFakeAccountApi } from "../src/fake-account.js";
import { usePauseAll } from "../src/PauseAll.js";
import type { FakeAccountApi } from "../src/fake-account.js";
import { ORG_A, ORG_B, USER_A, USER_B } from "./fixtures.js";

const realFocus = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "focus")?.value as (
  this: HTMLElement,
  options?: FocusOptions,
) => void;
beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
    this.removeAttribute("open");
  };
  HTMLElement.prototype.focus = function focus(this: HTMLElement, options?: FocusOptions) {
    const modal = [...document.querySelectorAll("dialog")].find((d) => d.open);
    if (modal === undefined || modal.contains(this)) realFocus.call(this, options);
  };
});
afterAll(() => {
  HTMLElement.prototype.focus = realFocus;
});
afterEach(cleanup);

function Harness({ api, who }: { api: FakeAccountApi; who: string }) {
  const { button, banner, dialog } = usePauseAll(api, "/overview", who);
  return (
    <>
      <header>{button}</header>
      <main>
        {banner}
        {dialog}
      </main>
    </>
  );
}

describe.each([
  [ORG_A, USER_A],
  [ORG_B, USER_B],
])("workspace %s", (org, user) => {
  it("the Reason field takes the focus when Pause opens, and again when Resume opens", async () => {
    const api = createFakeAccountApi(
      [ORG_A, ORG_B].map((orgId, i) => ({
        orgId,
        user: { id: i === 0 ? USER_A : USER_B, display_name: i === 0 ? "Anna" : "Ben" },
        keys: [],
        dailyLimit: 100,
        usedToday: 0,
      })),
    );
    api.signInAs(org);
    render(<Harness api={api} who={`${org}:${user}`} />);
    fireEvent.click(await screen.findByRole("button", { name: "Pause all agents" }));
    const pause = await screen.findByRole("dialog", { name: "Pause all agents?" });
    expect(document.activeElement).toBe(within(pause).getByLabelText("Reason (required)"));

    fireEvent.change(within(pause).getByLabelText("Reason (required)"), {
      target: { value: "incident 42" },
    });
    fireEvent.click(within(pause).getByRole("button", { name: "Pause all agents" }));
    fireEvent.click(await screen.findByRole("button", { name: "Resume agents" }));
    const resume = await screen.findByRole("dialog", { name: "Resume all agents?" });
    expect(document.activeElement).toBe(within(resume).getByLabelText("Reason (required)"));
  });
});
