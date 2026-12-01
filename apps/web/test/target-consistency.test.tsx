import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionDetail } from "../src/ActionDetail.js";
import { createFakeApi, type FakeApi } from "../src/fake-api.js";
import { ACTION_A1, ORG_A, SITE_A, SITE_B, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

const APPROVE = "Approve this version";

/** Org A's action, the status answer changed by `over` (a read that raced a change). */
function page(over: Record<string, unknown>) {
  const orgs = twoOrgs();
  Object.assign(orgs[0]?.actions[0] ?? {}, { content: { title: "Hello" }, draftVersion: "7" });
  const fake = createFakeApi(orgs);
  fake.signInAs(ORG_A);
  const api: FakeApi = {
    ...fake,
    getAction: async (id) => ({ ...(await fake.getAction(id)), ...over }),
  };
  render(<ActionDetail api={api} id={ACTION_A1} />);
}

describe("status and receipt must name the same site and post (api-spec §4.9)", () => {
  it("a status for another site than the receipt's target offers no decision", async () => {
    page({ site_id: SITE_B });
    await screen.findByText(/changed while it was loading/);
    expect(screen.queryByRole("button", { name: APPROVE })).toBeNull();
  });

  it("another post is not the same action either", async () => {
    page({ post_id: "43" });
    await screen.findByText(/changed while it was loading/);
    expect(screen.queryByRole("button", { name: APPROVE })).toBeNull();
  });

  it("a status without site and post for a receipt that names them is not the same action", async () => {
    page({ site_id: null, post_id: null });
    await screen.findByText(/changed while it was loading/);
    expect(screen.queryByRole("button", { name: APPROVE })).toBeNull();
  });

  it.each([
    ["a site and a post", {}],
    ["a post alone", { site_id: null }],
    ["a site alone", { post_id: null }],
  ])("a generic target for a status that names %s is not the same action", async (_, over) => {
    const orgs = twoOrgs();
    Object.assign(orgs[0]?.actions[0] ?? {}, { content: { title: "Hello" } });
    const fake = createFakeApi(orgs);
    fake.signInAs(ORG_A);
    const api: FakeApi = {
      ...fake,
      getAction: async (id) => ({ ...(await fake.getAction(id)), ...over }),
      getActionReceipt: async (id) => ({
        ...(await fake.getActionReceipt(id)),
        target: { kind: "generic", host: "api.example.com" },
      }),
    };
    render(<ActionDetail api={api} id={ACTION_A1} />);
    await screen.findByText(/changed while it was loading/);
    expect(screen.queryByRole("button", { name: APPROVE })).toBeNull();
  });

  it("the same site and post offer the decision as before", async () => {
    page({ site_id: SITE_A });
    expect(await screen.findByRole("button", { name: APPROVE })).toBeTruthy();
    expect(screen.queryByText(/changed while it was loading/)).toBeNull();
  });
});
