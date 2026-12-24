// Walk 6, W6-2: the Approvals State filter lives in the address, so Back from an action's page
// returns to the same list. A filter change replaces the address (no new history step). Two orgs.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionQueue } from "../src/ActionQueue.js";
import { ORG_A, ORG_B } from "./fixtures.js";

afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/");
});

function apiFor(org: string) {
  const asked: (string | undefined)[] = [];
  return {
    asked,
    listActions: (q: { authorization_status?: string } = {}) => {
      asked.push(q.authorization_status);
      return Promise.resolve({
        data: [
          {
            action_id: `${org}-act`,
            type: "wordpress.update_post",
            site_id: `${org}-site`,
            status: {
              authorization: "AUTHORIZED",
              execution: "NOT_STARTED",
              verification: "NOT_CHECKED",
            },
          },
        ],
        next_cursor: null,
      });
    },
  };
}

const stateSelect = () => screen.getByLabelText<HTMLSelectElement>("State");

describe.each([ORG_A, ORG_B])("Approvals filter in the address, org %s", (org) => {
  it("a State choice replaces the address and survives a remount (Back)", async () => {
    window.history.replaceState(null, "", "/approvals");
    const before = window.history.length;
    const api = apiFor(org);
    render(<ActionQueue api={api as never} />);
    expect(stateSelect().value).toBe("PENDING");
    fireEvent.change(stateSelect(), { target: { value: "AUTHORIZED" } });
    expect(window.location.search).toBe("?state=AUTHORIZED");
    expect(window.history.length).toBe(before);
    cleanup();
    render(<ActionQueue api={api as never} />);
    expect(stateSelect().value).toBe("AUTHORIZED");
    await waitFor(() => {
      expect(api.asked.at(-1)).toBe("AUTHORIZED");
    });
  });

  it("All is kept as state=all; Pending leaves the address clean", () => {
    window.history.replaceState(null, "", "/approvals");
    render(<ActionQueue api={apiFor(org) as never} />);
    fireEvent.change(stateSelect(), { target: { value: "" } });
    expect(window.location.search).toBe("?state=all");
    cleanup();
    render(<ActionQueue api={apiFor(org) as never} />);
    expect(stateSelect().value).toBe("");
    fireEvent.change(stateSelect(), { target: { value: "PENDING" } });
    expect(window.location.search).toBe("");
  });

  it("an unknown state, or another path, falls back to Pending and writes nothing", () => {
    window.history.replaceState(null, "", "/approvals?state=DROP");
    render(<ActionQueue api={apiFor(org) as never} />);
    expect(stateSelect().value).toBe("PENDING");
    cleanup();
    window.history.replaceState(null, "", "/elsewhere?state=AUTHORIZED");
    render(<ActionQueue api={apiFor(org) as never} />);
    expect(stateSelect().value).toBe("PENDING");
    fireEvent.change(stateSelect(), { target: { value: "DENIED" } });
    expect(window.location.search).toBe("?state=AUTHORIZED");
  });
});
