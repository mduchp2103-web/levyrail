import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { FAKE_NOTICE, createFakeClient } from "../src/dev/fake-client.js";
import { Root } from "../src/Root.js";

afterEach(cleanup);

function open() {
  window.history.replaceState(null, "", "/policy");
  render(
    <Root
      client={createFakeClient()}
      notice={FAKE_NOTICE}
      humanCheck={() => Promise.reject(new Error("unused"))}
    />,
  );
}
const typeDoc = (text: string) => {
  fireEvent.change(screen.getByLabelText(/^Policy document/), { target: { value: text } });
};

describe("publishing through the whole app over the fake", () => {
  it("publishes version 2 and then shows what the server holds", async () => {
    open();
    await screen.findByText(/^Version 1/);
    typeDoc(
      JSON.stringify({
        schema: "levyrail.policy.v1",
        default: "DENY",
        rules: [{ id: "later", effect: "REQUIRE_APPROVAL" }],
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Review before publishing" }));
    expect(document.body.textContent).toContain("1 rule, 0 of them allow without asking (ALLOW)");
    fireEvent.click(screen.getByRole("button", { name: "Publish this version" }));
    await screen.findByText(/^Version 2/);
    expect(document.querySelector('[data-rule="later"]')).not.toBeNull();
    expect(document.querySelector('[data-rule="no-payments"]')).toBeNull();
  });

  it("a document the fake server refuses stays in the box with the server's words", async () => {
    open();
    await screen.findByText(/^Version 1/);
    typeDoc('{"rules": 3}');
    fireEvent.click(screen.getByRole("button", { name: "Review before publishing" }));
    fireEvent.click(screen.getByRole("button", { name: "Publish this version" }));
    await screen.findByText(/^Not published: the document was refused: rules must be a list/);
    expect(screen.getByLabelText<HTMLTextAreaElement>(/^Policy document/).value).toBe(
      '{"rules": 3}',
    );
    expect(screen.getByText(/^Version 1/)).toBeTruthy();
  });
});
