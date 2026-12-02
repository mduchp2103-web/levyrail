import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionDetail } from "../src/ActionDetail.js";
import { ApiProblem, createApiClient } from "../src/api.js";
import { PublicReceiptPage } from "../src/PublicReceipt.js";
import { ReceiptPage } from "../src/Receipt.js";
import { ACTION_A1 } from "./fixtures.js";

afterEach(cleanup);

// A 404 from a proxy, or the static site answering for an API path, has no problem code of the
// API's own: `createApiClient` turns it into code "unknown". It says nothing about the resource.
const proxy404 = () => Promise.reject(new ApiProblem({ status: 404, code: "unknown" }));
const api404 = () => Promise.reject(new ApiProblem({ status: 404, code: "not_found" }));
const NOT_FOUND = /^Not found\./;

describe("'Not found' is shown only for the API's own 404 (say only what the API said, cf. hard rule 5)", () => {
  it("action page: the API's 404 is not found; a proxy's 404 is a failure with a retry", async () => {
    const one = render(
      <ActionDetail
        api={{ getAction: api404, getActionReceipt: api404, decideApproval: api404 }}
        id={ACTION_A1}
      />,
    );
    expect((await screen.findByRole("alert")).textContent).toMatch(NOT_FOUND);
    one.unmount();
    render(
      <ActionDetail
        api={{ getAction: proxy404, getActionReceipt: proxy404, decideApproval: api404 }}
        id={ACTION_A1}
      />,
    );
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).not.toMatch(NOT_FOUND);
    expect(alert.textContent).toContain("Could not load the action.");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("private receipt: the API's 404 is not found; a proxy's 404 is a failure with a retry", async () => {
    const one = render(<ReceiptPage api={{ getActionReceipt: api404 }} id={ACTION_A1} />);
    expect((await screen.findByRole("alert")).textContent).toMatch(NOT_FOUND);
    one.unmount();
    render(<ReceiptPage api={{ getActionReceipt: proxy404 }} id={ACTION_A1} />);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).not.toMatch(NOT_FOUND);
    expect(alert.textContent).toContain("Could not load the receipt.");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it.each([
    ["the API's own 404 (JSON problem)", '{"code":"not_found"}', "application/json", true],
    ["a proxy's HTML 404 page", "<html>404</html>", "text/html", false],
    ["a 404 with an empty body", "", "text/plain", false],
    ["a 404 whose JSON has no code", '{"error":"nope"}', "application/json", false],
  ])("public receipt, %s", async (_, body, type, apiWord) => {
    const client = createApiClient(
      () => Promise.resolve(new Response(body, { status: 404, headers: { "Content-Type": type } })),
      () => "",
    );
    render(<PublicReceiptPage client={client} publicId="dev_1" />);
    const alert = await screen.findByRole("alert");
    if (apiWord) {
      expect(alert.textContent).toBe("Not found. This receipt does not exist or is not public.");
    } else {
      expect(alert.textContent).toBe("Could not load the receipt.");
    }
  });
});
