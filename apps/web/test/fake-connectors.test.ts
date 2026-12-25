// Walk 9, finding 10: the demo's Connections page could not load its list ("Could not load the
// connectors"), which also hid the Mailchimp card. The dev fake now answers the list for each
// workspace, through the page's own reader, which refuses anything the API would not send.
import { describe, expect, it } from "vitest";
import { listConnectorAccounts } from "../src/connectors.js";
import { createFakeClient, FAKE_ORGS } from "../src/dev/fake-client.js";

describe("dev fake: GET /v1/connectors/accounts", () => {
  it("answers each workspace with its own account, readable by the page", async () => {
    const pages = await Promise.all(
      FAKE_ORGS.map((org) => listConnectorAccounts(createFakeClient(org))),
    );
    for (const page of pages) {
      expect(page.more).toBe(false);
      expect(page.data).toHaveLength(1);
    }
    const ids = pages.map((p) => p.data[0]?.id);
    expect(new Set(ids).size).toBe(FAKE_ORGS.length);
  });

  it("refuses a signed-out caller", async () => {
    const client = createFakeClient(FAKE_ORGS[0]);
    await client.request("DELETE", "/v1/session");
    await expect(listConnectorAccounts(client)).rejects.toMatchObject({ problem: { status: 401 } });
  });
});
