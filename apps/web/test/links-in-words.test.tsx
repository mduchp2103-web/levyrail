// Approvals and the Overview's lists name an action in words, as the action page's title does:
// the link reads "Publish a WordPress post", and the exact type the agent ran sits on its own line
// under it, outside the link, in small mono. On Approvals a sandbox mark rides on that line. A type
// with no words keeps today's single line, the raw type as the link (C12 8064769961, C9 8064661907).
// Two workspaces.
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionQueue } from "../src/ActionQueue.js";
import { createFakeApi } from "../src/fake-api.js";
import { OverviewActions } from "../src/OverviewActions.js";
import { ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

/** The workspace's actions, with its first one as `type` (and marked sandbox when asked). */
function apiFor(org: string, type: string, sandbox = false) {
  const fake = createFakeApi(twoOrgs());
  fake.signInAs(org);
  return {
    ...fake,
    listActions: async (q?: Parameters<typeof fake.listActions>[0]) => {
      const page = await fake.listActions(q);
      return {
        ...page,
        data: page.data.map((a, i) =>
          i === 0 ? { ...a, type, ...(sandbox ? { sandbox } : {}) } : a,
        ),
      };
    },
  };
}

const pages = [
  ["Approvals", (api: ReturnType<typeof apiFor>) => <ActionQueue api={api} />],
  [
    "Overview",
    (api: ReturnType<typeof apiFor>) => (
      <OverviewActions
        api={api}
        title="Recent actions"
        query={{}}
        limit={5}
        allHref="/activity"
        empty="No actions yet."
      />
    ),
  ],
] as const;

describe.each([ORG_A, ORG_B])("workspace %s", (org) => {
  describe.each(pages)("%s", (_name, page) => {
    it("names the action in words, with the raw type on its own line outside the link", async () => {
      render(page(apiFor(org, "cms.publish_post")));
      const link = (await screen.findAllByRole("link", { name: "Publish a WordPress post" }))[0];
      if (link === undefined) throw new Error("no link");
      expect(link.textContent).toBe("Publish a WordPress post");
      const raw = link.parentElement?.querySelector(".row-type-raw");
      expect(raw?.textContent).toBe("cms.publish_post");
      expect(link.contains(raw ?? null)).toBe(false);
    });

    it("keeps one line, the raw type as the link, for a type with no words", async () => {
      render(page(apiFor(org, "custom.unlisted_type")));
      const link = await screen.findByRole("link", { name: "custom.unlisted_type" });
      expect(link.parentElement?.querySelector(".row-type-raw")).toBeNull();
    });
  });

  it("Approvals: the sandbox mark rides on the raw type's line", async () => {
    render(<ActionQueue api={apiFor(org, "http.request", true)} />);
    const link = await screen.findByRole("link", { name: "HTTP request" });
    const raw = link.parentElement?.querySelector(".row-type-raw");
    expect(raw?.textContent).toBe("http.request · SANDBOX");
    expect(within(link).queryByText(/SANDBOX/)).toBeNull();
  });
});
