// The Members screen (ADR-017, api-spec §6.3b): who is in the session's org and the role of each.
// - Only an owner (known from their own row) gets a role select and a "Change role" button per
//   row; everyone else reads the roles as text.
// - An owner lowering their own role is asked first ("You will lose owner rights").
// - Every answer to a change is said in that row's status region, which is always there.
// - An answer that is not a clear one says the outcome is unknown, never success or failure.
// Two tenants (rule 16): org A and org B, each with its own members.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ApiProblem } from "../src/api.js";
import type { Member, MemberRole } from "../src/members.js";
import { Members, type MembersApi } from "../src/Members.js";
import { button, focused, press } from "./keyboard-helpers.js";

afterEach(cleanup);

const A_OWNER = "00000000-0000-4000-8000-0000000000a1";
const A_OWNER2 = "00000000-0000-4000-8000-0000000000a2";
const A_VIEWER = "00000000-0000-4000-8000-0000000000a3";
const A_NONAME = "00000000-0000-4000-8000-0000000000a4";
const B_OWNER = "00000000-0000-4000-8000-0000000000b1";
const B_ADMIN = "00000000-0000-4000-8000-0000000000b2";

const m = (
  user_id: string,
  display_name: string | null,
  role: MemberRole,
  you = false,
): Member => ({
  user_id,
  display_name,
  role,
  you,
});
const orgA = (me: MemberRole = "owner") => [
  m(A_OWNER, "Owner A", me, true),
  m(A_OWNER2, "Second Owner A", "owner"),
  m(A_VIEWER, "Viewer A", "viewer"),
  m(A_NONAME, null, "approver"),
];
const orgB = () => [m(B_ADMIN, "Admin B", "admin"), m(B_OWNER, "Owner B", "owner", true)];

interface Fake extends MembersApi {
  lists: number;
  sets: Array<[string, MemberRole]>;
}
/** A server holding one org's members; `onSet` replaces the answer to a change. */
function fake(members: Member[], onSet?: (id: string, role: MemberRole) => Promise<Member>): Fake {
  let rows = members.map((x) => ({ ...x }));
  const api: Fake = {
    lists: 0,
    sets: [],
    listMembers: () => {
      api.lists++;
      return Promise.resolve(rows.map((x) => ({ ...x })));
    },
    setMemberRole: (id, role) => {
      api.sets.push([id, role]);
      if (onSet !== undefined) return onSet(id, role);
      const row = rows.find((x) => x.user_id === id);
      if (row === undefined)
        return Promise.reject(new ApiProblem({ status: 404, code: "not_found" }));
      rows = rows.map((x) => (x.user_id === id ? { ...x, role } : x));
      return Promise.resolve({ ...row, role });
    },
  };
  return api;
}
const refuse = (status: number, code: string) => () =>
  Promise.reject(new ApiProblem({ status, code }));

const rowOf = (name: string) => {
  const tr = screen.getByText(name, { selector: "td" }).closest("tr");
  if (tr === null) throw new Error(`no row for ${name}`);
  return tr;
};
const statusOf = (name: string) => within(rowOf(name)).getByRole("status");
const select = (label: string) => screen.getByRole<HTMLSelectElement>("combobox", { name: label });
const settle = () => act(() => new Promise<void>((r) => setTimeout(r, 0)));

async function shown(api: MembersApi) {
  render(<Members api={api} />);
  await screen.findByText("Owner A (you)", { selector: "td" });
}

/** Chooses `role` for `name` and presses that row's button by keyboard. */
async function change(name: string, role: MemberRole) {
  fireEvent.change(select(`Role for ${name}`), { target: { value: role } });
  press(button(`Change role for ${name}`));
  await settle();
}

describe("Members: states", () => {
  it("says it is loading, then lists every member in the server's order", async () => {
    render(<Members api={fake(orgA())} />);
    expect(screen.getByRole("heading", { level: 1, name: "Members" })).toBeTruthy();
    expect(screen.getByText("Loading…")).toBeTruthy();
    await screen.findByText("Owner A (you)", { selector: "td" });
    const names = screen
      .getAllByRole("row")
      .slice(1)
      .map((r) => r.querySelector("td")?.textContent);
    expect(names).toEqual(["Owner A (you)", "Second Owner A", "Viewer A", "(no name)"]);
    expect(screen.queryByText("Loading…")).toBeNull();
  });

  it("a list that cannot be read is an error with a retry, never an empty org", async () => {
    let fail = true;
    const api = fake(orgA());
    const list = api.listMembers;
    api.listMembers = () => (fail ? Promise.reject(new Error("offline")) : list());
    render(<Members api={api} />);
    expect((await screen.findByRole("alert")).textContent).toMatch(/^Could not load the members\./);
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.queryByText(/only member/)).toBeNull();
    fail = false;
    press(button("Try again"));
    await screen.findByText("Owner A (you)", { selector: "td" });
  });

  it("you alone is a valid org: the list and a note, no error", async () => {
    await shown(fake([m(A_OWNER, "Owner A", "owner", true)]));
    expect(screen.getByText("You are the only member of this organization.")).toBeTruthy();
    expect(screen.getAllByRole("row")).toHaveLength(2);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says inviting people comes later, and offers no invitation", async () => {
    await shown(fake(orgA()));
    expect(screen.getByText(/Inviting people comes later/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /invite/i })).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("explains each of the four roles", async () => {
    await shown(fake(orgA()));
    expect(screen.getByRole("heading", { level: 2, name: "What each role may do" })).toBeTruthy();
    const terms = [...document.querySelectorAll("dl dt")].map((t) => t.textContent);
    expect(terms).toEqual(["Viewer", "Approver", "Admin", "Owner"]);
  });

  it("every row has a status region before anything is changed", async () => {
    await shown(fake(orgA()));
    for (const name of ["Owner A (you)", "Second Owner A", "Viewer A", "(no name)"])
      expect(statusOf(name).textContent.trim()).toBe("");
  });

  it("uses the table-to-cards pattern, each value under its column's name", async () => {
    await shown(fake(orgA()));
    expect(screen.getByRole("table").classList.contains("lr-table--stack")).toBe(true);
    expect(
      within(rowOf("Viewer A"))
        .getAllByRole("cell")
        .map((c) => c.dataset["label"]),
    ).toEqual(["Member", "Role"]);
  });
});

describe("Members: who may change a role", () => {
  it("an owner gets a labelled select and a button on every row, their own included", async () => {
    await shown(fake(orgA()));
    for (const name of ["Owner A (you)", "Second Owner A", "Viewer A", "(no name)"]) {
      expect(select(`Role for ${name}`)).toBeTruthy();
      expect(button(`Change role for ${name}`)).toBeTruthy();
    }
    expect(select("Role for Viewer A").value).toBe("viewer");
    expect([...select("Role for Viewer A").options].map((o) => o.value)).toEqual([
      "viewer",
      "approver",
      "admin",
      "owner",
    ]);
  });

  for (const role of ["admin", "approver", "viewer"] as const)
    it(`an ${role} reads the roles as text, with nothing to change`, async () => {
      await shown(fake(orgA(role)));
      expect(screen.queryByRole("combobox")).toBeNull();
      expect(screen.queryByRole("button", { name: /Change role/ })).toBeNull();
      expect(within(rowOf("Viewer A")).getByText("viewer")).toBeTruthy();
      expect(within(rowOf("Owner A (you)")).getByText(role)).toBeTruthy();
    });
});

describe("Members: changing a role", () => {
  it("sends that member's id and the chosen role, and shows the server's answer", async () => {
    const api = fake(orgA(), (id, role) =>
      Promise.resolve(m(id, "Viewer A (renamed)", role === "admin" ? "approver" : role)),
    );
    await shown(api);
    fireEvent.change(select("Role for Viewer A"), { target: { value: "admin" } });
    expect(api.sets).toEqual([]); // choosing sends nothing
    press(button("Change role for Viewer A"));
    await settle();
    expect(api.sets).toEqual([[A_VIEWER, "admin"]]);
    // The row is the server's: its name and the role it now holds.
    const row = rowOf("Viewer A (renamed)");
    expect(within(row).getByRole<HTMLSelectElement>("combobox").value).toBe("approver");
    expect(within(row).getByRole("status").textContent).toBe("Saved: approver.");
  });

  it("the same role again is sent and answered like any change", async () => {
    const api = fake(orgA());
    await shown(api);
    await change("Viewer A", "viewer");
    expect(api.sets).toEqual([[A_VIEWER, "viewer"]]);
    expect(statusOf("Viewer A").textContent).toBe("Saved: viewer.");
  });

  const answers: Array<[string, () => Promise<Member>, string]> = [
    [
      "409 last_owner",
      refuse(409, "last_owner"),
      "An organization needs at least one owner. Nothing was changed.",
    ],
    ["403 insufficient_role", refuse(403, "insufficient_role"), "Only an owner can change roles."],
    [
      "a network failure",
      () => Promise.reject(new TypeError("Failed to fetch")),
      "No clear answer arrived; reload to see the current role.",
    ],
    [
      "a 502 from a proxy",
      refuse(502, "unknown"),
      "No clear answer arrived; reload to see the current role.",
    ],
    [
      "an unreadable 200",
      refuse(200, "invalid_response"),
      "No clear answer arrived; reload to see the current role.",
    ],
    [
      "another refusal",
      refuse(400, "validation_failed"),
      "The role was not changed (validation_failed).",
    ],
  ];
  for (const [name, onSet, text] of answers)
    it(`${name} is said in that row only, and the row keeps its role`, async () => {
      await shown(fake(orgA(), onSet));
      await change("Viewer A", "approver");
      expect(statusOf("Viewer A").textContent).toBe(text);
      expect(statusOf("Second Owner A").textContent.trim()).toBe("");
      expect(select("Role for Viewer A").value).toBe("viewer");
    });

  it("a 404 says the member left and reads the list again", async () => {
    const api = fake(orgA());
    await shown(api);
    const gone = fake(orgA().filter((x) => x.user_id !== A_VIEWER));
    api.setMemberRole = refuse(404, "not_found");
    api.listMembers = gone.listMembers;
    await change("Viewer A", "approver");
    expect(gone.lists).toBe(1);
    expect(screen.queryByText("Viewer A", { selector: "td" })).toBeNull();
    expect(screen.getByText("This member is no longer in the organization.")).toBeTruthy();
  });

  it("an answer after a 403 reads the list again, so the page shows the role held now", async () => {
    const api = fake(orgA(), refuse(403, "insufficient_role"));
    await shown(api);
    const now = fake(orgA("admin"));
    api.listMembers = now.listMembers;
    await change("Viewer A", "approver");
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(statusOf("Viewer A").textContent).toBe("Only an owner can change roles.");
  });

  it("every button waits while a change is in flight", async () => {
    let answer: (x: Member) => void = () => undefined;
    await shown(fake(orgA(), () => new Promise<Member>((r) => (answer = r))));
    fireEvent.change(select("Role for Viewer A"), { target: { value: "approver" } });
    press(button("Change role for Viewer A"));
    expect(button("Change role for Second Owner A").hasAttribute("disabled")).toBe(true);
    await act(async () => {
      answer(m(A_VIEWER, "Viewer A", "approver"));
      await Promise.resolve();
    });
    expect(button("Change role for Second Owner A").hasAttribute("disabled")).toBe(false);
  });
});

describe("Members: an owner lowering their own role", () => {
  it("is asked first; keeping owner sends nothing", async () => {
    const api = fake(orgA());
    await shown(api);
    await change("Owner A (you)", "admin");
    expect(api.sets).toEqual([]);
    expect(statusOf("Owner A (you)").textContent).toMatch(/You will lose owner rights/);
    press(button("Keep owner"));
    expect(api.sets).toEqual([]);
    expect(focused()).toBe(button("Change role for Owner A (you)"));
    expect(statusOf("Owner A (you)").textContent.trim()).toBe("");
  });

  it("confirming sends it, and the page then shows roles as text", async () => {
    const api = fake(orgA());
    await shown(api);
    await change("Owner A (you)", "admin");
    expect(focused()).toBe(button("Confirm: lower my role"));
    press(button("Confirm: lower my role"));
    await settle();
    expect(api.sets).toEqual([[A_OWNER, "admin"]]);
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(statusOf("Owner A (you)").textContent).toBe("Saved: admin.");
    // The button is gone with the owner's rights: the focus goes to that row's status.
    expect(focused()).toBe(statusOf("Owner A (you)"));
  });

  it("the last owner is refused by the server and stays owner", async () => {
    await shown(fake(orgA(), refuse(409, "last_owner")));
    await change("Owner A (you)", "viewer");
    press(button("Confirm: lower my role"));
    await settle();
    expect(statusOf("Owner A (you)").textContent).toBe(
      "An organization needs at least one owner. Nothing was changed.",
    );
    expect(select("Role for Owner A (you)").value).toBe("owner");
  });

  it("raising another member to owner is not asked", async () => {
    const api = fake(orgA());
    await shown(api);
    await change("Viewer A", "owner");
    expect(api.sets).toEqual([[A_VIEWER, "owner"]]);
  });
});

describe("Members: keyboard", () => {
  it("Tab reaches each select then its button, and the focus stays on the button after a save", async () => {
    await shown(fake(orgA()));
    const order = [...document.querySelectorAll<HTMLElement>("select, button")].map(
      (el) => el.getAttribute("aria-label") ?? el.textContent,
    );
    expect(order.slice(0, 4)).toEqual([
      "Role for Owner A (you)",
      "Change role for Owner A (you)",
      "Role for Second Owner A",
      "Change role for Second Owner A",
    ]);
    for (const el of document.querySelectorAll("select, button"))
      expect(el.getAttribute("tabindex")).toBeNull();
    select("Role for Viewer A").focus();
    fireEvent.change(select("Role for Viewer A"), { target: { value: "admin" } });
    press(button("Change role for Viewer A"));
    await settle();
    expect(focused()).toBe(button("Change role for Viewer A"));
  });

  it("after a refusal the focus stays on the button too", async () => {
    await shown(fake(orgA(), refuse(409, "last_owner")));
    await change("Second Owner A", "viewer");
    expect(focused()).toBe(button("Change role for Second Owner A"));
  });
});

describe("Members: two tenants", () => {
  it("a new session's list replaces the old one; nothing of org A remains", async () => {
    const view = render(<Members api={fake(orgA())} />);
    await screen.findByText("Owner A (you)", { selector: "td" });
    fireEvent.change(select("Role for Viewer A"), { target: { value: "admin" } });
    view.rerender(<Members api={fake(orgB())} />);
    expect(document.body.textContent).not.toMatch(/Owner A|Viewer A/); // not even while B loads
    await screen.findByText("Owner B (you)", { selector: "td" });
    expect(document.body.textContent).not.toMatch(/Owner A|Viewer A|Second Owner A/);
    expect(screen.getAllByRole("row")).toHaveLength(3);
    expect(select("Role for Admin B").value).toBe("admin");
  });

  it("an answer for org A arriving after the switch to org B is dropped", async () => {
    let answer: (x: Member) => void = () => undefined;
    const a = fake(orgA(), () => new Promise<Member>((r) => (answer = r)));
    const view = render(<Members api={a} />);
    await screen.findByText("Owner A (you)", { selector: "td" });
    fireEvent.change(select("Role for Viewer A"), { target: { value: "admin" } });
    press(button("Change role for Viewer A"));
    view.rerender(<Members api={fake(orgB())} />);
    await screen.findByText("Owner B (you)", { selector: "td" });
    await act(async () => {
      answer(m(A_VIEWER, "Viewer A", "admin"));
      await Promise.resolve();
    });
    expect(document.body.textContent).not.toMatch(/Viewer A|Saved/);
    expect(button("Change role for Admin B").hasAttribute("disabled")).toBe(false);
  });

  it("a late refusal for org A after the switch reads nothing of org A into org B", async () => {
    let refuseLate: (e: unknown) => void = () => undefined;
    const a = fake(orgA(), () => new Promise<Member>((_, no) => (refuseLate = no)));
    const view = render(<Members api={a} />);
    await screen.findByText("Owner A (you)", { selector: "td" });
    fireEvent.change(select("Role for Viewer A"), { target: { value: "admin" } });
    press(button("Change role for Viewer A"));
    view.rerender(<Members api={fake(orgB())} />);
    await screen.findByText("Owner B (you)", { selector: "td" });
    await act(async () => {
      refuseLate(new ApiProblem({ status: 404, code: "not_found" }));
      await new Promise<void>((r) => setTimeout(r, 0));
    });
    await settle();
    expect(document.body.textContent).not.toMatch(/Owner A|Viewer A|Second Owner A/);
    expect(screen.getAllByRole("row")).toHaveLength(3);
  });

  it("an org B member who is not an owner sees org B's roles as text", async () => {
    render(
      <Members
        api={fake([m(B_OWNER, "Owner B", "owner"), m(B_ADMIN, "Admin B", "viewer", true)])}
      />,
    );
    await screen.findByText("Admin B (you)", { selector: "td" });
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(document.body.textContent).not.toMatch(/Owner A|Viewer A/);
  });
});
