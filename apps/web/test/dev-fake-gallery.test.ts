// @vitest-environment node
import { describe, expect, it } from "vitest";
import { createFakeClient } from "../src/dev/fake-client.js";
import { createLevyrailApi } from "../src/levyrail-api.js";
import { createPlannedApi } from "../src/planned.js";

/** The gallery sample set (VITE_LEVYRAIL_FAKE_SET=gallery): real-looking, and still honest. */
async function gallery() {
  const client = createFakeClient(undefined, "gallery");
  const planned = createPlannedApi(client);
  const api = createLevyrailApi(client);
  const list = await planned.listActions({ limit: 25 });
  const receipts = await Promise.all(list.data.map((a) => api.getActionReceipt(a.action_id)));
  return { client, planned, list: list.data, receipts };
}

describe("the gallery sample set", () => {
  it("names a sample agency, with no dev wording in the workspace name", async () => {
    const { planned } = await gallery();
    const session = await planned.getSession();
    expect(session.org.name).toBe("Northwind Studio");
    expect(session.user.email).toMatch(/\.example\.test$/);
  });

  it("has a pending approval, a verified post, a self-reported, an unknown and a queued action", async () => {
    const { list } = await gallery();
    const shape = list.map((a) => [
      a.status.authorization,
      a.status.execution,
      a.status.verification,
      a.evidence_level,
    ]);
    expect(shape).toEqual([
      ["PENDING", "NOT_STARTED", "NOT_CHECKED", null],
      ["AUTHORIZED", "SUCCEEDED", "VERIFIED", "verified"],
      ["AUTHORIZED", "SUCCEEDED", "NOT_CHECKED", "self_reported"],
      ["AUTHORIZED", "UNKNOWN", "NOT_CHECKED", null],
      ["AUTHORIZED", "QUEUED", "NOT_CHECKED", null],
    ]);
  });

  it("keeps VERIFIED only with stored passing read-back evidence (hard rule 6)", async () => {
    const { receipts } = await gallery();
    for (const r of receipts) {
      if (r.verification.status !== "VERIFIED") continue;
      const results = r.verification.results;
      expect(results.length).toBeGreaterThan(0);
      expect(results.every((x) => x.result === "pass")).toBe(true);
      expect(results.some((x) => x.check === "rest_readback")).toBe(true);
    }
  });

  it("leaves the unknown outcome for a person to check (hard rule 5)", async () => {
    const { receipts } = await gallery();
    const unknown = receipts.filter((r) => r.execution.status === "UNKNOWN");
    expect(unknown).toHaveLength(1);
    expect(unknown[0]?.execution.manual_check_required).toBe(true);
  });

  it("never shows a cost that is still to come as a known 0 (hard rule 7)", async () => {
    const { receipts } = await gallery();
    for (const r of receipts)
      for (const line of r.cost.lines)
        if (line.cost_status === "PENDING" || line.cost_status === "RESERVED")
          expect(line.amount.state).toBe("pending");
    const settled = receipts.filter((r) => r.cost.total.state === "known");
    expect(
      settled.some((r) => r.cost.total.state === "known" && r.cost.total.amount_micros !== "0"),
    ).toBe(true);
  });

  it("has no placeholder hashes, no 2099 dates, and only example.test addresses", async () => {
    const { list, receipts } = await gallery();
    const hashes = list.map((a) => a.snapshot_hash);
    expect(new Set(hashes).size).toBe(hashes.length);
    for (const h of hashes) expect(h).not.toMatch(/^(.)\1{63}$/);
    const text = JSON.stringify(receipts);
    expect(text).not.toContain("2099");
    expect(text).not.toMatch(/Sample post|Second line/);
    for (const host of text.match(/https?:\/\/[^/"]+/g) ?? [])
      expect(host).toMatch(/\.example\.test$/);
  });

  it("spends about 40% of the month's budget, with a little held", async () => {
    const { client } = await gallery();
    const budget = await client.request<{
      limit_micros: string;
      spent_micros: string;
      held_micros: string;
    }>("GET", "/v1/budget");
    const share = Number((BigInt(budget.spent_micros) * 100n) / BigInt(budget.limit_micros));
    expect(share).toBeGreaterThanOrEqual(35);
    expect(share).toBeLessThanOrEqual(45);
    expect(BigInt(budget.held_micros)).toBeGreaterThan(0n);
  });

  it("leaves the default set as it was", async () => {
    const planned = createPlannedApi(createFakeClient());
    expect((await planned.getSession()).org.name).toContain("fake data");
  });
});
