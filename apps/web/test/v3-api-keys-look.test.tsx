import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ApiKeys } from "../src/ApiKeys.js";
import { createFakeAccountApi } from "../src/fake-account.js";
import { twoAccounts } from "./fixtures-account.js";
import { ORG_A, ORG_B } from "./fixtures.js";

/**
 * Web v3: the API keys form is made of the shared parts (ops #5 8101556059): each field is the
 * Field part, its label above it, and Create key is the kit's primary button, not a style of its
 * own. Two orgs: the same form for each.
 */
afterEach(cleanup);

describe.each([ORG_A, ORG_B])("API keys form, org %s", (org) => {
  it("fields are the Field part, and Create key is the kit's primary button", async () => {
    const fake = createFakeAccountApi(twoAccounts(), { maxKeys: 2 });
    fake.signInAs(org);
    render(<ApiKeys api={fake} />);
    const kind = await screen.findByLabelText("Kind");
    expect(kind.closest(".v3-field")).not.toBeNull();
    expect(screen.getByLabelText("Agent name").closest(".v3-field")).not.toBeNull();
    expect(screen.getByRole("button", { name: "Create key" }).className).toContain(
      "lr-btn--primary",
    );
  });
});
