import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { FAKE_NOTICE, createFakeClient } from "../src/dev/fake-client.js";
import { Root } from "../src/Root.js";

afterEach(cleanup);

describe("the address-check page is a route of the signed-in app", () => {
  it("/settings/notifications/email#token=… opens the confirm page and keeps the token out of the address bar", async () => {
    window.history.replaceState(null, "", "/settings/notifications/email#token=tok-canary-77");
    render(
      <Root
        client={createFakeClient()}
        notice={FAKE_NOTICE}
        humanCheck={() => Promise.reject(new Error("unused"))}
      />,
    );
    await screen.findByRole("heading", { level: 1, name: "Confirm an address for alerts" });
    await screen.findByRole("button", { name: "Confirm this address" });
    expect(window.location.href).not.toContain("tok-canary-77");
  });
});
