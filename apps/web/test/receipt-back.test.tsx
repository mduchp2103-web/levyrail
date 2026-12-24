// Walk 6, W6-3: "Back to the action" on a receipt opened from that action's page steps back in
// history, so browser Back afterwards leaves for the list rather than returning to the receipt.
// Opened any other way (a shared link, a reload), it is an ordinary move. Two orgs.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakeApi } from "../src/fake-api.js";
import { ReceiptPage } from "../src/Receipt.js";
import { goBackTo, navigate, setLeaveCheck } from "../src/router.js";
import { ACTION_A1, ACTION_B1, ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

afterEach(() => {
  cleanup();
  setLeaveCheck(null);
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/");
});

describe.each([
  [ORG_A, ACTION_A1],
  [ORG_B, ACTION_B1],
])("the receipt's Back to the action, org %s", (org, id) => {
  const actionPath = `/actions/${encodeURIComponent(id)}`;

  async function open() {
    const fake = createFakeApi(twoOrgs());
    fake.signInAs(org);
    render(<ReceiptPage api={fake} id={id} />);
    return screen.findByRole("link", { name: "Back to the action" });
  }

  it("steps back when the receipt was opened from the action's page", async () => {
    window.history.replaceState(null, "", actionPath);
    navigate(`${actionPath}/receipt`);
    const back = vi.spyOn(window.history, "back").mockImplementation(() => undefined);
    const push = vi.spyOn(window.history, "pushState");
    fireEvent.click(await open());
    expect(back).toHaveBeenCalledTimes(1);
    expect(push).not.toHaveBeenCalled();
  });

  it("is an ordinary move when the receipt was opened directly", async () => {
    window.history.replaceState(null, "", `${actionPath}/receipt`);
    const back = vi.spyOn(window.history, "back").mockImplementation(() => undefined);
    fireEvent.click(await open());
    expect(back).not.toHaveBeenCalled();
    expect(window.location.pathname).toBe(actionPath);
  });

  it("is an ordinary move when the receipt was pushed from somewhere else", async () => {
    window.history.replaceState(null, "", "/activity");
    navigate(`${actionPath}/receipt`);
    const back = vi.spyOn(window.history, "back").mockImplementation(() => undefined);
    fireEvent.click(await open());
    expect(back).not.toHaveBeenCalled();
    expect(window.location.pathname).toBe(actionPath);
  });
});

describe("goBackTo and a page's leave check", () => {
  it("asks once; staying keeps the page and adds no history entry", () => {
    window.history.replaceState(null, "", "/actions/a1");
    navigate("/actions/a1/receipt");
    const back = vi.spyOn(window.history, "back").mockImplementation(() => undefined);
    const push = vi.spyOn(window.history, "pushState");
    let asked = 0;
    setLeaveCheck(() => {
      asked += 1;
      return false;
    });
    goBackTo("/actions/a1");
    expect(asked).toBe(1);
    expect(back).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
    expect(window.location.pathname).toBe("/actions/a1/receipt");
  });
});
