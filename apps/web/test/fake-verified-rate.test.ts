// Walk 7, finding 1: the dev fake answers GET /v1/agents/verified-rate (§4.18), so the Overview's
// two rate cards read in the demo instead of "could not be read". The answer goes through the page's
// own reader, which refuses counts that do not add up or a window not asked. Two workspaces.
import { describe, expect, it } from "vitest";
import { createFakeClient, FAKE_ORGS } from "../src/dev/fake-client.js";
import { verifiedRates } from "../src/verified-rate.js";

describe.each(FAKE_ORGS)("the dev fake's verified rate, workspace %s", (org) => {
  it("is read by the page's own reader, for the window asked, for this workspace only", async () => {
    const w = {
      since: new Date("2026-12-17T00:00:00.000Z"),
      until: new Date("2026-12-24T00:00:00.000Z"),
    };
    const rates = await verifiedRates(createFakeClient(org), w);
    expect(rates.agents).toHaveLength(1);
    expect(rates.agents[0]?.agent_id).toBe(`${org}-agent`);
    expect(rates.agents[0]?.verified_rate_bp).toBe(7500);
  });
});
