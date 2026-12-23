import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { FAKE_NOTICE, createFakeClient } from "../src/dev/fake-client.js";
import { Root } from "../src/Root.js";

afterEach(cleanup);

describe("the Policy route", () => {
  it("is reached by its path, and by the menu, and shows the fake's version", async () => {
    window.history.replaceState(null, "", "/approvals");
    render(
      <Root
        client={createFakeClient()}
        notice={FAKE_NOTICE}
        humanCheck={() => Promise.reject(new Error("unused"))}
      />,
    );
    fireEvent.click(await screen.findByRole("link", { name: "Policies" }));
    await screen.findByRole("heading", { level: 1, name: "Policies" });
    await screen.findByText(/^Version 1/);
    expect(document.querySelector('[data-rule="no-payments"]')).not.toBeNull();
    expect(window.location.pathname).toBe("/policies");
  });
});
