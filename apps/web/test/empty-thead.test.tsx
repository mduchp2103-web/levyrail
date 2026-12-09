// An empty list shows its empty state and no table: a header row with no body rows under the empty
// state looks broken. Two workspaces each: the empty one has no table and no column headers, the
// one with data still has its table. Loading and failed states are not covered here.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionQueue } from "../src/ActionQueue.js";
import { ApiKeys } from "../src/ApiKeys.js";
import { createFakeAccountApi } from "../src/fake-account.js";
import { createFakeApi } from "../src/fake-api.js";
import { twoAccounts } from "./fixtures-account.js";
import { ORG_A, ORG_B, SITE_A, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

describe("an empty list renders no header-only table", () => {
  it("work queue: the workspace without actions has no table; the other keeps it", async () => {
    // Workspace B without actions; workspace A keeps its pending one.
    const orgs = twoOrgs().map((o) => (o.session.org.id === ORG_B ? { ...o, actions: [] } : o));

    const empty = createFakeApi(orgs);
    empty.signInAs(ORG_B);
    render(<ActionQueue api={empty} />);
    await screen.findByText("No actions.");
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.queryAllByRole("columnheader")).toHaveLength(0);
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    cleanup();

    const full = createFakeApi(orgs);
    full.signInAs(ORG_A);
    render(<ActionQueue api={full} />);
    await screen.findByText(SITE_A, { selector: "td" });
    expect(screen.getByRole("table")).not.toBeNull();
    expect(screen.getAllByRole("columnheader").length).toBeGreaterThan(0);
    expect(screen.queryByText("No actions.")).toBeNull();
  });

  it("API keys: the workspace without keys has no table; the other keeps it", async () => {
    const empty = createFakeAccountApi(twoAccounts());
    empty.signInAs(ORG_A);
    render(<ApiKeys api={empty} />);
    await screen.findByText("No keys yet.");
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.queryAllByRole("columnheader")).toHaveLength(0);
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    cleanup();

    const full = createFakeAccountApi(twoAccounts());
    full.signInAs(ORG_B);
    render(<ApiKeys api={full} />);
    await screen.findByText("lr_test_bbbbbbbb…");
    expect(screen.getByRole("table", { name: "API keys" })).not.toBeNull();
    expect(screen.getAllByRole("columnheader")).toHaveLength(6);
    expect(screen.queryByText("No keys yet.")).toBeNull();
  });
});
