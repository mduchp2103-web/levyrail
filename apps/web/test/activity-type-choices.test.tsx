// Fourth first-user walk (24/12, finding 6): the Activity type filter suggested
// "wordpress.update_post" whatever the workspace held, and offered no list, so a first-time user
// typed a guess and met "No … actions here.". The field now offers the types of the actions on the
// page (a datalist, which a person may still ignore) and its placeholder is one of them. Each org
// sees only its own types. Two orgs.
import { cleanup, render, screen } from "@testing-library/react";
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

const api = (types: readonly string[], id: string, site: string) => ({
  listActions: () =>
    Promise.resolve({
      data: types.map((t, i) => row(`${id.slice(0, -1)}${String(i)}`, site, t)),
      next_cursor: null,
    }),
});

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
});
