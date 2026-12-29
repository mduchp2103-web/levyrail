// The dev fake's 7-day sparklines were flat: every day answered 10 proposed, 8 finished, 6 verified
// (C12, ops #5 8062778384 nit 4). A one-day window now reads a row of the workspace's week, so the
// lines show a trend; the counts stay consistent, and the two workspaces differ.
import { describe, expect, it } from "vitest";
import { createFakeClient, FAKE_ORGS } from "../src/dev/fake-client.js";
import { lastSevenDays } from "../src/overview-stats.js";
import { verifiedRates } from "../src/verified-rate.js";

const NOW = new Date("2026-12-25T12:30:00.000Z");

type Org = (typeof FAKE_ORGS)[number];

async function week(org: Org) {
  return Promise.all(lastSevenDays(NOW).map((w) => verifiedRates(createFakeClient(org), w)));
}

describe.each(FAKE_ORGS)("the dev fake's week, workspace %s", (org) => {
  it("is not flat: the seven days differ in actions and in verified rate", async () => {
    const days = await week(org);
    const agents = days.map((d) => d.agents[0]);
    expect(new Set(agents.map((a) => a?.proposed)).size).toBeGreaterThan(2);
    expect(new Set(agents.map((a) => a?.verified_rate_bp)).size).toBeGreaterThan(2);
  });

  it("keeps each day's counts consistent", async () => {
    for (const d of await week(org)) {
      const a = d.agents[0];
      if (a === undefined) throw new Error("no agent");
      expect(a.pending + a.unknown + a.verification_failed + a.verified).toBe(a.proposed);
      expect(a.unknown + a.verification_failed + a.verified).toBe(a.finished);
      expect(a.verified_rate_bp).toBe(Math.floor((a.verified * 10_000) / a.finished));
    }
  });
});

it("the two workspaces have different weeks", async () => {
  const [a, b] = FAKE_ORGS;
  const proposed = async (org: Org) => (await week(org)).map((d) => d.agents[0]?.proposed);
  expect(await proposed(a)).not.toEqual(await proposed(b));
});
