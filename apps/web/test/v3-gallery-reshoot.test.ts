// The gallery set for the web-v3 re-shoot (C12, ops #5 8114806430): the sample workspace has three
// agents, each read by the page's own reader (counts that add up), and its sites name a public
// host, so a receipt's target leads with "Site". The default set and the second workspace keep one
// agent and no host (two workspaces, rule 16).
import { describe, expect, it } from "vitest";
import { createFakeClient, FAKE_ORGS } from "../src/dev/fake-client.js";
import { describeTarget, type ActionReceipt } from "../src/levyrail-api.js";
import type { ActionList } from "../src/planned.js";
import { verifiedRates } from "../src/verified-rate.js";

const [A, B] = FAKE_ORGS;
const week = {
  since: new Date("2026-12-17T00:00:00.000Z"),
  until: new Date("2026-12-24T00:00:00.000Z"),
};

describe("the gallery set's agents", () => {
  it("are three in the sample workspace, each read by the page's own reader", async () => {
    const rates = await verifiedRates(createFakeClient(A, "gallery"), week);
    expect(rates.agents.map((a) => a.agent_name)).toEqual([
      "Publishing agent",
      "Newsletter agent",
      "Catalog agent",
    ]);
    expect(rates.agents.map((a) => a.verified_rate_bp)).toEqual([7500, 8333, null]);
  });

  it.each([
    [A, "default"],
    [B, "gallery"],
    [B, "default"],
  ] as const)("stay one in workspace %s of the %s set", async (org, set) => {
    const rates = await verifiedRates(createFakeClient(org, set), week);
    expect(rates.agents.map((a) => a.agent_id)).toEqual([`${org}-agent`]);
  });
});

describe("the gallery set's sites", () => {
  const firstPostReceipt = async (org: string, set: "default" | "gallery") => {
    const client = createFakeClient(org as (typeof FAKE_ORGS)[number], set);
    const list = await client.request<ActionList>("GET", "/v1/actions");
    const post = list.data.find((a) => a.site_id !== null && a.post_id !== null);
    if (post === undefined) throw new Error("no post");
    return client.request<ActionReceipt>("GET", `/v1/actions/${post.action_id}/receipt`);
  };

  it("name a public host, so the target leads with the site's name", async () => {
    const receipt = await firstPostReceipt(A, "gallery");
    const rows = describeTarget(receipt.target);
    expect(rows[0]?.[0]).toBe("Site");
    expect(rows[0]?.[1]).toMatch(/\.example\.test$/);
    expect(rows[1]?.[0]).toBe("Site id");
  });

  it("keep no host in the default set", async () => {
    const rows = describeTarget((await firstPostReceipt(A, "default")).target);
    expect(rows[0]?.[0]).toBe("Site id");
  });
});
