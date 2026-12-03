import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFakeAccountApi } from "../src/fake-account.js";
import { Onboarding } from "../src/Onboarding.js";
import { SDK_PUBLISHED } from "../src/QuickstartTs.js";
import { twoAccounts } from "./fixtures-account.js";
import { ORG_A, ORG_B, USER_A, USER_B } from "./fixtures.js";

// docs/lev-005/screen-quickstart-ts.md: the TypeScript section of /start.

afterEach(cleanup);
beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
});

function page(org: string, userId: string, sdkPublished?: boolean) {
  const account = createFakeAccountApi(twoAccounts());
  account.signInAs(org);
  const api = {
    listActions: () => Promise.resolve({ data: [], next_cursor: null }),
    createApiKey: (body: Parameters<typeof account.createApiKey>[0]) => account.createApiKey(body),
  };
  return render(
    <Onboarding
      api={api}
      userId={userId}
      workspace="Sample workspace"
      pollMs={5}
      {...(sdkPublished === undefined ? {} : { sdkPublished })}
    />,
  );
}
const section = () => screen.getByTestId("quickstart-ts").closest("details");
const snippet = () => screen.getByTestId("quickstart-ts").textContent;

describe("quickstart in TypeScript (screen-quickstart-ts §2–§4)", () => {
  it("is a section closed by default, with the three SDK calls and the key from the environment", () => {
    page(ORG_A, USER_A);
    expect(section()?.open).toBe(false);
    expect(screen.getByText("TypeScript")).toBeTruthy();
    const code = snippet();
    expect(code).toContain(window.location.origin);
    expect(code).toContain("process.env.LEVYRAIL_API_KEY");
    expect(code).toContain("actions.propose");
    expect(code).toContain("actions.issueExecutionToken");
    expect(code).toContain("actions.reportResult");
    expect(code).toContain('type: "custom.hello"');
    expect(code).toContain('cost: { state: "unknown" }');
  });

  it("never holds the key, and writes nothing to browser storage", async () => {
    page(ORG_A, USER_A);
    fireEvent.click(screen.getByRole("button", { name: "Create the key for sample-agent" }));
    const secret = (await screen.findByTestId("new-key")).textContent;
    expect(secret).toMatch(/^lr_test_/);
    expect(snippet()).not.toContain(secret);
    expect(JSON.stringify(window.sessionStorage)).not.toContain(secret);
    expect(JSON.stringify(window.localStorage)).not.toContain(secret);
  });

  it("writes the estimate as a string of micro-units, never a bare number (rule 1)", () => {
    page(ORG_A, USER_A);
    expect(snippet()).toContain('amount_micros: "0"');
    expect(snippet()).not.toMatch(/amount_micros:\s*\d/);
  });

  it("says the SDK is not on npm while SDK_PUBLISHED is false, and has no npm install line", () => {
    expect(SDK_PUBLISHED).toBe(false);
    page(ORG_A, USER_A);
    expect(section()?.textContent).toContain(
      "The TypeScript SDK is not on npm yet; in the closed beta you get the package from us.",
    );
    expect(document.body.textContent).not.toContain("npm install");
  });

  it("switches to npm install when the constant is true, and drops the 'not on npm' line", () => {
    page(ORG_A, USER_A, true);
    expect(section()?.textContent).toContain("npm install @levyrail/sdk");
    expect(section()?.textContent).not.toContain("not on npm");
  });

  it("says an unknown outcome is not a licence to resend, and never calls a receipt verified (rules 5, 6)", () => {
    page(ORG_A, USER_A);
    expect(snippet()).toContain("outcomeUnknown");
    expect(snippet()).toMatch(/do not resend/i);
    expect(section()?.textContent).toContain("self-reported");
    expect(section()?.textContent).not.toMatch(/\bverified\b/i);
  });

  it("takes the origin from the page, and a second sign-in shows nothing of the first key (rule 16)", async () => {
    const first = page(ORG_A, USER_A);
    fireEvent.click(screen.getByRole("button", { name: "Create the key for sample-agent" }));
    const secret = (await screen.findByTestId("new-key")).textContent;
    first.unmount();
    page(ORG_B, USER_B);
    expect(document.body.textContent).not.toContain(secret);
    expect(snippet()).toContain(window.location.origin);
  });
});
