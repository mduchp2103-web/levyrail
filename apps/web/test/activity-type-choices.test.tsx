// Fourth first-user walk (24/12, finding 6): the Activity type filter suggested
// "wordpress.update_post" whatever the workspace held, and offered no list, so a first-time user
// typed a guess and met "No … actions here.". The field now offers the types of the actions on the
// page (a datalist, which a person may still ignore) and its placeholder is one of them. Each org
// sees only its own types. Two orgs.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Activity } from "../src/Activity.js";
import type { ActionStatus } from "../src/levyrail-api.js";
import { ACTION_A1, ACTION_B1, ORG_A, ORG_B, SITE_A, SITE_B } from "./fixtures.js";

afterEach(cleanup);

const row = (id: string, site: string, type: string): ActionStatus =>
  ({
    action_id: id,
    type,
    site_id: site,
    status: { authorization: "AUTHORIZED", execution: "SUCCEEDED", verification: "VERIFIED" },
    evidence_level: null,
    execution_mode: "managed",
    sandbox: false,
    expires_at: "2099-01-01T00:00:00Z",
    closed_at: "2026-12-18T03:00:00Z",
  }) as ActionStatus;

const ORGS = [
  [ORG_A, ["wordpress.update_post", "http.request", "wordpress.update_post"], ACTION_A1, SITE_A],
  [ORG_B, ["mailchimp.create_campaign"], ACTION_B1, SITE_B],
] as const;

/** The list read, filtered by type as the API does. */
const api = (types: readonly string[], id: string, site: string) => ({
  listActions: (q?: { type?: string }) =>
    Promise.resolve({
      data: types
        .map((t, i) => row(`${id.slice(0, -1)}${String(i)}`, site, t))
        .filter((a) => q?.type === undefined || a.type === q.type),
      next_cursor: null,
    }),
});
const offered = () => {
  const input = screen.getByLabelText<HTMLInputElement>("Action type");
  return [
    ...(document.getElementById(input.getAttribute("list") ?? "")?.querySelectorAll("option") ??
      []),
  ].map((o) => o.value);
};

describe.each(ORGS)("org %s", (_org, types, id, site) => {
  it("offers the types on the page, each once, and shows one of them as the example", async () => {
    render(<Activity api={api(types, id, site)} />);
    await screen.findAllByRole("link", { name: types[0] });
    const input = screen.getByLabelText<HTMLInputElement>("Action type");
    const listId = input.getAttribute("list") ?? "";
    const options = [...(document.getElementById(listId)?.querySelectorAll("option") ?? [])].map(
      (o) => o.value,
    );
    expect(options).toEqual([...new Set(types)].sort());
    expect(options).toContain(input.placeholder);
    const other = ORGS.find(([o]) => o !== _org)?.[1] ?? [];
    for (const t of other) expect(options).not.toContain(t);
  });

  it("a filter, even a wrong guess, still offers every type seen unfiltered (C12 S1)", async () => {
    render(<Activity api={api(types, id, site)} />);
    await screen.findAllByRole("link", { name: types[0] });
    fireEvent.change(screen.getByLabelText("Action type"), { target: { value: "nope.nothing" } });
    fireEvent.click(screen.getByRole("button", { name: "Filter" }));
    await screen.findByText("No nope.nothing actions here.");
    expect(offered()).toEqual([...new Set(types)].sort());
  });
});

describe("another workspace", () => {
  it("never offers the types seen in the last one", async () => {
    window.history.replaceState(null, "", "/activity");
    const [, aTypes, aId, aSite] = ORGS[0];
    const [, bTypes, bId, bSite] = ORGS[1];
    const view = render(<Activity api={api(aTypes, aId, aSite)} />);
    await screen.findAllByRole("link", { name: aTypes[0] });
    view.rerender(<Activity api={api(bTypes, bId, bSite)} />);
    await screen.findAllByRole("link", { name: bTypes[0] });
    expect(offered()).toEqual([...new Set(bTypes)].sort());
  });

  it("offers none of the last one's types while its own read is still out (C7 S1)", async () => {
    window.history.replaceState(null, "", "/activity");
    const [, aTypes, aId, aSite] = ORGS[0];
    const view = render(<Activity api={api(aTypes, aId, aSite)} />);
    await screen.findAllByRole("link", { name: aTypes[0] });
    view.rerender(<Activity api={{ listActions: () => new Promise<never>(() => undefined) }} />);
    expect(offered()).toEqual([]);
  });
});
