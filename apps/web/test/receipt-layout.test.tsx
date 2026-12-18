// The private receipt's layout (redesign spec v1, Receipt): the record beside a side panel with the
// public link; cost and events run the full width under both, as the four cost values stay one
// table (hard rule 7), each part a C12 card surface. Two tenants.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeApi } from "../src/fake-api.js";
import { ReceiptPage } from "../src/Receipt.js";
import { ACTION_A1, ACTION_B1, ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

describe("receipt page: record and side panel", () => {
  it.each([
    [ORG_A, ACTION_A1],
    [ORG_B, ACTION_B1],
  ])(
    "org %s: the record is beside the side panel; cost and events run the full width under it",
    async (org, id) => {
      const fake = createFakeApi(twoOrgs());
      fake.signInAs(org);
      const setPublication = () => Promise.reject(new Error("not asked in this test"));
      render(<ReceiptPage api={{ ...fake, setPublication }} id={id} />);
      await screen.findByRole("region", { name: "Execution" });
      const side = screen.getByRole("complementary", { name: "Summary" });
      expect(side.textContent).toMatch(/Public link/);
      for (const name of ["Authorization", "Execution", "Verification", "Cost", "Events"]) {
        const section = screen.getByRole("region", { name });
        expect(side.contains(section)).toBe(false);
        expect(section.closest(".lr-card")).not.toBeNull();
      }
      for (const name of ["Cost", "Events"]) {
        expect(screen.getByRole("region", { name }).closest(".receipt-full")).not.toBeNull();
      }
      expect(document.body.textContent).toContain(id);
    },
  );
});

it("without a public link to offer, there is no empty side panel", async () => {
  const fake = createFakeApi(twoOrgs());
  fake.signInAs(ORG_A);
  render(<ReceiptPage api={fake} id={ACTION_A1} />);
  await screen.findByRole("region", { name: "Execution" });
  expect(screen.queryByRole("complementary")).toBeNull();
  expect(document.querySelector(".receipt-layout--side")).toBeNull();
});
