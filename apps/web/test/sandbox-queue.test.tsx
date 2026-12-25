// The work queue marks a sandbox action (ADR-014 §2.6: "every list that returns actions carries
// the flag, and the web labels it"). Only `sandbox: true` is marked; `false`, a missing flag and
// anything else are not. Two workspaces: each sees only its own marks.
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionQueue } from "../src/ActionQueue.js";
import { createFakeApi } from "../src/fake-api.js";
import { ACTION_A1, ACTION_B1, ORG_A, ORG_B, SITE_A, SITE_B, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

const LINE =
  "Rows marked SANDBOX were proposed with a sandbox key. Open one to see what that means.";

/**
 * The fake signed in as `org`; `sandboxed` carries `sandbox: true` and a type a sandbox key may
 * propose (ADR-014 §2.4), the others carry `other`.
 */
function apiFor(org: string, sandboxed: string, other: unknown = false) {
  const fake = createFakeApi(twoOrgs());
  fake.signInAs(org);
  return {
    ...fake,
    listActions: async (q?: Parameters<typeof fake.listActions>[0]) => {
      const page = await fake.listActions(q);
      return {
        ...page,
        data: page.data.map((a) =>
          a.action_id === sandboxed
            ? { ...a, type: "http.request", sandbox: true }
            : other === "absent"
              ? a
              : { ...a, sandbox: other as boolean },
        ),
      };
    },
  };
}

const firstCell = () =>
  within(screen.getAllByRole("row")[1] as HTMLElement).getAllByRole("cell")[0]?.textContent;

describe("the work queue and sandbox actions", () => {
  it("marks a sandbox row next to its link and says what the mark means", async () => {
    render(<ActionQueue api={apiFor(ORG_A, ACTION_A1)} />);
    await screen.findByText(SITE_A, { selector: "td" });
    expect(firstCell()).toBe("HTTP requesthttp.request · SANDBOX");
    // The link keeps its name: the mark is beside it, not in it.
    expect(screen.getByRole("link", { name: "HTTP request" })).toBeTruthy();
    expect(screen.getByText(/^Rows marked SANDBOX/).textContent).toBe(LINE);
  });

  it.each<[string, unknown]>([
    ["false", false],
    ["missing", "absent"],
    ['"true" (a string)', "true"],
    ["1", 1],
  ])("with the flag %s marks nothing", async (_, other) => {
    render(<ActionQueue api={apiFor(ORG_A, "none", other)} />);
    await screen.findByText(SITE_A, { selector: "td" });
    expect(firstCell()).toBe("Publish a WordPress postcms.publish_post");
    expect(document.body.textContent).not.toContain("SANDBOX");
  });

  it("in two workspaces, each sees only its own sandbox action marked", async () => {
    render(<ActionQueue api={apiFor(ORG_B, ACTION_B1)} />);
    await screen.findByText(SITE_B, { selector: "td" });
    expect(firstCell()).toBe("HTTP requesthttp.request · SANDBOX");
    cleanup();
    render(<ActionQueue api={apiFor(ORG_A, ACTION_B1)} />);
    await screen.findByText(SITE_A, { selector: "td" });
    expect(document.body.textContent).not.toContain("SANDBOX");
  });
});
