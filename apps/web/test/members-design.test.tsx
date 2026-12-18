// Members on the design system: the list is a ui/Table that stacks on a phone and is named by its
// own caption, the role controls are ui buttons, and the role guide is a ui/Card. Two tenants
// (rule 16): org A's owner sees controls; org B's admin reads each role as a badge, and nothing of
// org A is shown there.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { Member, MemberRole } from "../src/members.js";
import { Members, type MembersApi } from "../src/Members.js";

afterEach(cleanup);

const m = (user_id: string, display_name: string, role: MemberRole, you = false): Member => ({
  user_id,
  display_name,
  role,
  you,
});
const ORG_A = [
  m("00000000-0000-4000-8000-0000000000a1", "Owner A", "owner", true),
  m("00000000-0000-4000-8000-0000000000a3", "Viewer A", "viewer"),
];
const ORG_B = [
  m("00000000-0000-4000-8000-0000000000b1", "Owner B", "owner"),
  m("00000000-0000-4000-8000-0000000000b2", "Admin B", "admin", true),
];
const api = (rows: Member[]): MembersApi => ({
  listMembers: () => Promise.resolve(rows.map((x) => ({ ...x }))),
  setMemberRole: () => Promise.reject(new Error("not used")),
});
async function shown(a: MembersApi) {
  render(<Members api={a} />);
  await act(() => new Promise<void>((r) => setTimeout(r, 0)));
}

describe("Members on the design system", () => {
  it("lists the members in a stacking ui/Table named by its caption", async () => {
    await shown(api(ORG_A));
    const table = screen.getByRole("table", { name: "Members of this organization" });
    expect(table.classList.contains("lr-table")).toBe(true);
    expect(table.classList.contains("lr-table--stack")).toBe(true);
    expect(table.closest(".lr-table-frame")).not.toBeNull();
  });

  it("an owner's role controls are ui buttons", async () => {
    await shown(api(ORG_A));
    const change = screen.getByRole("button", { name: "Change role for Viewer A" });
    expect(change.classList.contains("lr-btn")).toBe(true);
  });

  it("another org's admin reads each role as a badge, and sees no member of org A", async () => {
    await shown(api(ORG_B));
    const row = screen.getByText("Owner B", { selector: "td" }).closest("tr");
    if (row === null) throw new Error("no row for Owner B");
    expect(within(row).getByText("owner").classList.contains("lr-badge")).toBe(true);
    expect(screen.queryByRole("button", { name: /Change role/ })).toBeNull();
    expect(screen.queryByText(/Owner A|Viewer A/)).toBeNull();
  });

  it("the role guide is a card with its own heading", async () => {
    await shown(api(ORG_A));
    const heading = screen.getByRole("heading", { level: 2, name: "What each role may do" });
    const card = heading.closest(".lr-card");
    expect(card).not.toBeNull();
    expect(card?.querySelectorAll("dl dt")).toHaveLength(4);
  });

  it("a row with no answer yet has an empty status line, which takes no room", async () => {
    await shown(api(ORG_A));
    const row = screen.getByText("Viewer A", { selector: "td" }).closest("tr");
    if (row === null) throw new Error("no row for Viewer A");
    const status = within(row).getByRole("status");
    expect(status.textContent).toBe("");
    expect(status.classList.contains("member-status")).toBe(true);
  });

  it("both hints under the owner's own select share one style", async () => {
    await shown(api(ORG_A));
    fireEvent.change(screen.getByRole("combobox", { name: "Role for Owner A (you)" }), {
      target: { value: "admin" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Change role for Owner A (you)" }));
    const lose = screen.getByText("You will lose owner rights.");
    const remains = screen.getByText(/another owner remains/);
    expect(lose.classList.contains("member-hint")).toBe(true);
    expect(remains.classList.contains("member-hint")).toBe(true);
  });

  it("the select shows each role as the guide names it, the API word as its value", async () => {
    await shown(api(ORG_A));
    const options = [
      ...screen.getByRole<HTMLSelectElement>("combobox", { name: "Role for Viewer A" }).options,
    ];
    expect(options.map((o) => o.textContent)).toEqual(["Viewer", "Approver", "Admin", "Owner"]);
    expect(options.map((o) => o.value)).toEqual(["viewer", "approver", "admin", "owner"]);
  });

  it("a role read as text is marked to show as the guide names it", async () => {
    await shown(api(ORG_B));
    const row = screen.getByText("Owner B", { selector: "td" }).closest("tr");
    if (row === null) throw new Error("no row for Owner B");
    expect(within(row).getByText("owner").closest(".member-role")).not.toBeNull();
  });
});
