import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeClient } from "../src/dev/fake-client.js";
import { Root } from "../src/Root.js";

afterEach(cleanup);

/** The whole app over the development fake: every screen is reached by its link and by its path. */
function open(path: string) {
  window.history.replaceState(null, "", path);
  render(
    <Root client={createFakeClient()} humanCheck={() => Promise.reject(new Error("unused"))} />,
  );
}

describe("routes of the signed-in app", () => {
  it.each([
    ["/", "Approvals"],
    ["/keys", "API keys"],
    ["/usage", "Usage and kill switch"],
    ["/start", "Get started"],
  ])("%s opens the %s screen", async (path, heading) => {
    open(path);
    await screen.findByRole("heading", { level: 1, name: heading });
  });

  it("the navigation links lead to the same screens without a reload", async () => {
    open("/");
    for (const name of ["API keys", "Usage and kill switch", "Get started", "Approvals"]) {
      fireEvent.click(await screen.findByRole("link", { name }));
      await screen.findByRole("heading", { level: 1, name });
    }
    expect(window.location.pathname).toBe("/");
  });

  it("from the queue to the action, its receipt and back", async () => {
    open("/");
    fireEvent.click(await screen.findByRole("link", { name: "cms.publish_post" }));
    fireEvent.click(await screen.findByRole("link", { name: "Receipt" }));
    await screen.findByRole("heading", { level: 1, name: "Receipt" });
    expect(window.location.pathname).toMatch(/^\/actions\/[0-9a-f-]{36}\/receipt$/);
    fireEvent.click(screen.getByRole("link", { name: "Back to the action" }));
    await screen.findByRole("button", { name: "Approve this version" });
  });
});
