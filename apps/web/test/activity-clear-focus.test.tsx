// Walk 11, finding 1: Clear removes itself when pressed, so the focus fell to <body> and a keyboard
// user started again from the top of the page. The emptied Action type field now takes it. Two
// workspaces.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Activity } from "../src/Activity.js";
import { createFakeApi } from "../src/fake-api.js";
import { ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  window.history.replaceState(null, "", "/");
});

describe.each([ORG_A, ORG_B])("Activity in workspace %s", (org) => {
  it("Clear gives the focus to the Action type field, now empty", async () => {
    vi.stubEnv("VITE_ACTIVITY", "1");
    window.history.replaceState(null, "", "/activity?type=http.request");
    const fake = createFakeApi(twoOrgs());
    fake.signInAs(org);
    render(<Activity api={fake} />);
    const clear = await screen.findByRole("button", { name: "Clear" });
    clear.focus();
    fireEvent.click(clear);
    const field = screen.getByLabelText<HTMLInputElement>("Action type");
    expect(screen.queryByRole("button", { name: "Clear" })).toBeNull();
    expect(document.activeElement).toBe(field);
    expect(field.value).toBe("");
  });
});
