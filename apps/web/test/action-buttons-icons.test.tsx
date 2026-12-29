import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionDetail } from "../src/ActionDetail.js";
import { createFakeApi } from "../src/fake-api.js";
import { ACTION_A1, ACTION_B1, ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

/** The icon a button shows: the hidden svg's path data, read from the icon span. */
function iconOf(name: string): string | null {
  const b = screen.getByRole("button", { name });
  const span = b.querySelector(".lr-btn-icon");
  if (span === null) return null;
  expect(span.getAttribute("aria-hidden")).toBe("true");
  return span.innerHTML;
}

const CHECK = 'd="M20 6 9 17l-5-5"';
const X = 'd="M18 6 6 18"';
const BAN = 'd="m4.9 4.9 14.2 14.2"';

/** One primary, an icon on each control (C12 8056263742, pre-walk point 5 and question 6). */
describe("the action page's decision buttons", () => {
  it.each([
    [ORG_A, ACTION_A1],
    [ORG_B, ACTION_B1],
  ])("workspace %s: Approve is the one primary; each button its own icon", async (org, id) => {
    const orgs = twoOrgs();
    for (const o of orgs) Object.assign(o.actions[0] ?? {}, { content: { title: "Hello" } });
    const api = createFakeApi(orgs);
    api.signInAs(org);
    render(<ActionDetail api={api} id={id} />);
    const approve = await screen.findByRole("button", { name: "Approve this version" });

    expect(approve.className).toContain("lr-btn--primary");
    expect(document.querySelectorAll(".lr-btn--primary")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Reject" }).className).toContain("lr-btn--secondary");
    expect(screen.getByRole("button", { name: "Cancel this action" }).className).toContain(
      "lr-btn--ghost",
    );

    expect(iconOf("Approve this version")).toContain(CHECK);
    expect(iconOf("Reject")).toContain(X);
    expect(iconOf("Cancel this action")).toContain(BAN);

    // Each confirm takes its opener's icon and the danger look; the way back has none.
    fireEvent.click(screen.getByRole("button", { name: "Reject" }));
    expect(iconOf("Confirm: reject")).toContain(X);
    expect(screen.getByRole("button", { name: "Confirm: reject" }).className).toContain(
      "lr-btn--danger",
    );
    expect(iconOf("Keep reviewing")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Keep reviewing" }));

    fireEvent.click(screen.getByRole("button", { name: "Cancel this action" }));
    expect(iconOf("Confirm: cancel")).toContain(BAN);
    expect(iconOf("Keep the action")).toBeNull();
  });
});
