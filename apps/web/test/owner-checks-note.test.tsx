// C14 on the owner's page (ops #6 8170393724): `owner_totals` leaves actions that ended
// NOT_CHECKED out of the checks, so a run the owner remembers may be missing from "Checks a day".
// The card says so in one line under its legend, so the run is not looked for.
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OwnerPage } from "../src/owner/OwnerPage.js";
import { sample } from "./owner-sample.js";

afterEach(cleanup);

const owner = () =>
  vi.fn((url: string) =>
    Promise.resolve(
      url === "/v1/owner/totals"
        ? Response.json(sample(), { status: 200 })
        : new Response(null, { status: 204 }),
    ),
  );

describe("Checks a day", () => {
  it("says that actions without a check are not counted", async () => {
    render(<OwnerPage fetcher={owner()} />);
    const card = await screen.findByRole("region", { name: "Checks a day" });
    const note = within(card).getByText("Actions without a check are not counted.");
    expect(note.tagName).toBe("P");
    expect(note.className).toContain("owner-note");
  });
});
