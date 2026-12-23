// The Overview's action tables (C12 O1, O2 on #1718): one result pill per row, the time, no raw
// site id, and each card as tall as its own rows.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { ActionStatus } from "../src/levyrail-api.js";
import { OverviewActions, resultOf } from "../src/OverviewActions.js";
import { ACTION_A1, ACTION_A2, SITE_A, SITE_B } from "./fixtures.js";

afterEach(cleanup);

const row = (
  id: string,
  site: string,
  [authorization, execution, verification]: [string, string, string],
  evidence: "verified" | "observed" | null = null,
  closed: string | null = null,
): ActionStatus =>
  ({
    action_id: id,
    type: "wordpress.update_post",
    site_id: site,
    status: { authorization, execution, verification },
    evidence_level: evidence,
    expires_at: "2026-12-19T03:00:00Z",
    closed_at: closed,
  }) as ActionStatus;

describe("one result per row", () => {
  it.each([
    [["PENDING", "NOT_STARTED", "NOT_CHECKED"], null, "PENDING"],
    [["REJECTED", "NOT_STARTED", "NOT_CHECKED"], null, "REJECTED"],
    [["AUTHORIZED", "DISPATCHING", "NOT_CHECKED"], null, "DISPATCHING"],
    [["AUTHORIZED", "FAILED", "NOT_CHECKED"], null, "FAILED"],
    [["AUTHORIZED", "UNKNOWN", "NOT_CHECKED"], null, "UNKNOWN"],
    [["AUTHORIZED", "SUCCEEDED", "NOT_CHECKED"], "observed", "NOT_CHECKED"],
    [["AUTHORIZED", "SUCCEEDED", "VERIFIED"], "verified", "VERIFIED"],
    // Hard rule 6: VERIFIED without verified evidence behind it reads UNKNOWN.
    [["AUTHORIZED", "SUCCEEDED", "VERIFIED"], "observed", "UNKNOWN"],
    [["AUTHORIZED", "SUCCEEDED", "VERIFIED"], null, "UNKNOWN"],
  ] as const)("%j with evidence %s reads %s", (status, evidence, shown) => {
    expect(resultOf(row(ACTION_A1, SITE_A, [...status], evidence))).toBe(shown);
  });
});

describe("the recent actions table", () => {
  it("two sites: one pill per row, when it closed, and no site id on screen", async () => {
    const rows = [
      row(
        ACTION_A1,
        SITE_A,
        ["AUTHORIZED", "SUCCEEDED", "VERIFIED"],
        "verified",
        "2026-12-18T01:00:00Z",
      ),
      row(ACTION_A2, SITE_B, ["PENDING", "NOT_STARTED", "NOT_CHECKED"]),
    ];
    render(
      <OverviewActions
        api={{ listActions: () => Promise.resolve({ data: rows, next_cursor: null }) }}
        title="Recent actions"
        query={{}}
        limit={5}
        allHref="/"
        empty="No actions yet."
      />,
    );
    // The table is there, with its placeholders, while the read is out: wait for the rows.
    await screen.findByText("Still open");
    const table = screen.getByRole("table", { name: "Recent actions" });
    const body = within(table).getAllByRole("row").slice(1);
    expect(body).toHaveLength(2);
    expect(body[0]?.querySelectorAll(".lr-badge")).toHaveLength(1);
    within(body[0] as HTMLElement).getByText("Verified");
    expect(body[0]?.querySelector("time")?.getAttribute("dateTime")).toBe("2026-12-18T01:00:00Z");
    within(body[1] as HTMLElement).getByText("Still open");
    expect(table.textContent).not.toContain(SITE_A);
    expect(table.textContent).not.toContain(SITE_B);
  });
});

describe("the two cards side by side (C12 O2)", () => {
  it("each card is as tall as its own rows", () => {
    const css = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "../src/styles.css"),
      "utf8",
    );
    expect(css).toMatch(/\.overview-lists \{[^}]*align-items: start;/);
  });
});
