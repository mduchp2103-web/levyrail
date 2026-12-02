import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionDetail } from "../src/ActionDetail.js";
import { createFakeApi, type FakeApi } from "../src/fake-api.js";
import { ACTION_A1, HASH_B, ORG_A, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

describe("action page: the Reload of a page whose two answers disagree", () => {
  it("asks both again, and a consistent pair offers the decision (never before)", async () => {
    const orgs = twoOrgs();
    Object.assign(orgs[0]?.actions[0] ?? {}, { content: { title: "Hello" } });
    const fake = createFakeApi(orgs);
    fake.signInAs(ORG_A);
    let statusCalls = 0;
    let receiptCalls = 0;
    const api: FakeApi = {
      ...fake,
      // The first status answer is for another snapshot than the receipt (a change raced the reads).
      getAction: async (id) => {
        statusCalls += 1;
        const status = await fake.getAction(id);
        return statusCalls === 1 ? { ...status, snapshot_hash: HASH_B } : status;
      },
      getActionReceipt: (id) => {
        receiptCalls += 1;
        return fake.getActionReceipt(id);
      },
    };
    render(<ActionDetail api={api} id={ACTION_A1} />);
    await screen.findByText(/changed while it was loading/);
    expect(screen.queryByRole("button", { name: "Approve this version" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Reject" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    await screen.findByRole("button", { name: "Approve this version" });
    expect(screen.queryByText(/changed while it was loading/)).toBeNull();
    expect([statusCalls, receiptCalls]).toEqual([2, 2]);
  });

  it("a page that is still inconsistent after Reload still offers no decision", async () => {
    const orgs = twoOrgs();
    Object.assign(orgs[0]?.actions[0] ?? {}, { content: { title: "Hello" } });
    const fake = createFakeApi(orgs);
    fake.signInAs(ORG_A);
    const api: FakeApi = {
      ...fake,
      getAction: async (id) => ({ ...(await fake.getAction(id)), snapshot_hash: HASH_B }),
    };
    render(<ActionDetail api={api} id={ACTION_A1} />);
    await screen.findByText(/changed while it was loading/);
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    await screen.findByText(/changed while it was loading/);
    expect(screen.queryByRole("button", { name: "Approve this version" })).toBeNull();
  });
});
