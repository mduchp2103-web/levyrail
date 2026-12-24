import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeApi } from "../src/fake-api.js";
import type { ActionReceipt } from "../src/levyrail-api.js";
import { ReceiptPage } from "../src/Receipt.js";
import { ACTION_A1, ACTION_B1, ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

// Walk 20: a receipt with an unknown outcome said only "a manual check is required", with no way to
// the settle form and nothing on what Levyrail does next. Now a delegated action links to its page
// to settle it; a managed one says Levyrail will not send it again (hard rule 5).
type Mode = ActionReceipt["execution_mode"];

function show(org: string, id: string, mode: Mode, manual: boolean, status = "UNKNOWN" as const) {
  const fake = createFakeApi(twoOrgs());
  fake.signInAs(org);
  render(
    <ReceiptPage
      api={{
        getActionReceipt: async (x: string) => {
          const r = await fake.getActionReceipt(x);
          return {
            ...r,
            execution_mode: mode,
            execution: { ...r.execution, status, manual_check_required: manual },
          };
        },
      }}
      id={id}
    />,
  );
}

const card = async () => within(await screen.findByRole("region", { name: "Execution" }));

describe.each([
  [ORG_A, ACTION_A1],
  [ORG_B, ACTION_B1],
])("Receipt, unknown outcome (org %s)", (org, id) => {
  it("delegated: links to the action page to settle it", async () => {
    show(org, id, "delegated", true);
    const link = (await card()).getByRole("link", {
      name: "settle the unknown outcome on the action page",
    });
    expect(link.getAttribute("href")).toBe(`/actions/${id}`);
  });

  it("managed, manual check: Levyrail will not send it again", async () => {
    show(org, id, "managed", true);
    const c = await card();
    c.getByText(/^Levyrail will not send it again on its own\./);
    expect(c.queryByRole("link", { name: /settle/ })).toBeNull();
  });

  it("managed, read-only check still pending: no ask to check the site yet", async () => {
    show(org, id, "managed", false);
    expect((await card()).queryByText(/will not send it again/)).toBeNull();
  });
});
