import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { PackApi, PackTarget } from "../src/evidence-pack.js";
import { createFakeApi } from "../src/fake-api.js";
import { ReceiptPage } from "../src/Receipt.js";
import { ACTION_A1, ACTION_B1, ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

/** A pack API that records what it was asked for and answers "failed". */
function recordingPack() {
  const asked: PackTarget[] = [];
  const pack: PackApi = {
    downloadPack: async (t) => {
      await Promise.resolve();
      asked.push(t);
      return { kind: "failed" };
    },
  };
  return { pack, asked };
}

async function page(org: string, id: string, pack?: PackApi) {
  const fake = createFakeApi(twoOrgs());
  fake.signInAs(org);
  render(<ReceiptPage api={fake} id={id} pack={pack} />);
  await screen.findByRole("region", { name: "Execution" });
}

describe("the evidence pack button on the owner's action receipt (ADR-034 §4.1)", () => {
  it("sits in the header next to the one h1 and asks for this workspace's own action", async () => {
    for (const [org, id] of [
      [ORG_A, ACTION_A1],
      [ORG_B, ACTION_B1],
    ] as const) {
      const { pack, asked } = recordingPack();
      await page(org, id, pack);
      expect(screen.getAllByRole("heading", { level: 1 }).map((h) => h.textContent)).toEqual([
        "Receipt",
      ]);
      const header = screen.getByRole("heading", { level: 1 }).closest("header");
      if (header === null) throw new Error("no page header");
      fireEvent.click(within(header).getByRole("button", { name: "Download evidence pack" }));
      await screen.findByText(/./, { selector: ".evidence-pack-status" });
      expect(asked).toEqual([{ kind: "action", id }]);
      cleanup();
    }
  });

  it("without the pack (flag off) the page has no button and keeps its plain h1", async () => {
    await page(ORG_A, ACTION_A1);
    expect(screen.queryByRole("button", { name: "Download evidence pack" })).toBeNull();
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Receipt");
  });
});
