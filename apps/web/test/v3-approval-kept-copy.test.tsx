import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionDetail } from "../src/ActionDetail.js";
import { createFakeApi, type FakeApi } from "../src/fake-api.js";
import { ReadCache, ReadCacheProvider } from "../src/read-cache.js";
import { ACTION_A1, ACTION_B1, HASH_A, ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

/** Both orgs' first actions with content to review: org A's says "Winter opening hours". */
function orgs() {
  const o = twoOrgs();
  Object.assign(o[0]?.actions[0] ?? {}, { content: { title: "Winter opening hours" } });
  Object.assign(o[1]?.actions[0] ?? {}, { content: { title: "Summer menu" } });
  return o;
}

/**
 * Web v3: the approval page draws the session's kept copy at once (C12's slowness item 2), but
 * decides only on fresh reads (C8 8102150761; C7's four conditions 8102279818; C12 8102220763):
 * 1. Approve, Reject and Cancel come alive only when BOTH fresh reads have landed and agree;
 * 2. a failed fresh read never enables them, and says so with a retry;
 * 3. the fresh read replaces what is drawn (state, content, hash), and Approve sends its hash;
 * 4. the cache is the session's, in memory: another tenant's session never draws it.
 */
afterEach(cleanup);

interface Gate {
  open(): void;
  fail(): void;
}

/** The fake, with its two reads held until `gate.open()` (or failed by `gate.fail()`). */
function gated(fake: FakeApi): { api: FakeApi; gates: Gate[]; sent: string[] } {
  const gates: Gate[] = [];
  const sent: string[] = [];
  const hold =
    <T,>(real: () => Promise<T>) =>
    () =>
      new Promise<T>((resolve, reject) => {
        gates.push({
          open: () => {
            real().then(resolve, reject);
          },
          fail: () => {
            reject(new Error("network down"));
          },
        });
      });
  return {
    sent,
    gates,
    api: {
      ...fake,
      getAction: (id: string) => hold(() => fake.getAction(id))(),
      getActionReceipt: (id: string) => hold(() => fake.getActionReceipt(id))(),
      decideApproval: (id, body) => {
        sent.push(body.snapshot_hash);
        return fake.decideApproval(id, body);
      },
    },
  };
}

const approve = () => screen.queryByRole("button", { name: "Approve this version" });
const reject = () => screen.queryByRole("button", { name: "Reject" });
const cancelAction = () => screen.queryByRole("button", { name: "Cancel this action" });
const term = (name: string) =>
  screen.queryByText(name, { selector: "dt" })?.nextElementSibling?.textContent;

/** A first visit through the cache, so the second visit has a kept copy. */
async function firstVisit(cache: ReadCache, fake: FakeApi, id = ACTION_A1) {
  const { unmount } = render(
    <ReadCacheProvider cache={cache}>
      <ActionDetail api={fake} id={id} />
    </ReadCacheProvider>,
  );
  await waitFor(() => {
    expect(approve()?.hasAttribute("disabled")).toBe(false);
  });
  unmount();
}

function secondVisit(cache: ReadCache, api: FakeApi, id = ACTION_A1) {
  render(
    <ReadCacheProvider cache={cache}>
      <ActionDetail api={api} id={id} />
    </ReadCacheProvider>,
  );
}

describe("v3 approval page: a kept copy is drawn, decisions wait for fresh reads", () => {
  it("1. the kept copy is drawn at once, checking, with every decision disabled in place", async () => {
    const fake = createFakeApi(orgs());
    fake.signInAs(ORG_A);
    const cache = new ReadCache();
    await firstVisit(cache, fake);
    const { api, gates } = gated(fake);
    secondVisit(cache, api);
    // Drawn in the first frame: no "Loading", the content and the buttons are there.
    expect(screen.getByText("Winter opening hours")).toBeTruthy();
    expect(screen.getByText("Checking for changes…")).toBeTruthy();
    for (const b of [approve(), reject(), cancelAction()])
      expect(b?.hasAttribute("disabled")).toBe(true);
    // One fresh read is not enough.
    act(() => {
      gates[0]?.open();
    });
    expect(approve()?.hasAttribute("disabled")).toBe(true);
    act(() => {
      gates[1]?.open();
    });
    await waitFor(() => {
      expect(approve()?.hasAttribute("disabled")).toBe(false);
    });
    expect(screen.queryByText("Checking for changes…")).toBeNull();
    expect(approve()?.hasAttribute("disabled")).toBe(false);
    expect(reject()?.hasAttribute("disabled")).toBe(false);
  });

  it("2. a failed fresh read never enables the bar; it says so and offers a retry", async () => {
    const fake = createFakeApi(orgs());
    fake.signInAs(ORG_A);
    const cache = new ReadCache();
    await firstVisit(cache, fake);
    const { api, gates } = gated(fake);
    secondVisit(cache, api);
    act(() => {
      gates[0]?.fail();
      gates[1]?.fail();
    });
    await screen.findByText(/Could not check for changes/);
    expect(approve()?.hasAttribute("disabled")).toBe(true);
    expect(reject()?.hasAttribute("disabled")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    act(() => {
      gates[2]?.open();
      gates[3]?.open();
    });
    await waitFor(() => {
      expect(approve()?.hasAttribute("disabled")).toBe(false);
    });
    expect(approve()?.hasAttribute("disabled")).toBe(false);
  });

  it("3a. decided by someone else meanwhile: the fresh state is shown and Approve is gone", async () => {
    const fake = createFakeApi(orgs());
    fake.signInAs(ORG_A);
    const cache = new ReadCache();
    await firstVisit(cache, fake);
    await fake.decideApproval(ACTION_A1, { decision: "approve", snapshot_hash: HASH_A });
    const { api, gates } = gated(fake);
    secondVisit(cache, api);
    expect(approve()?.hasAttribute("disabled")).toBe(true);
    act(() => {
      gates[0]?.open();
      gates[1]?.open();
    });
    await waitFor(() => {
      expect(term("Authorization")).toBe("Authorized");
    });
    expect(approve()).toBeNull();
    expect(reject()).toBeNull();
  });

  it("3b. changed meanwhile (hard rule 4): the fresh state replaces the kept one, no Approve", async () => {
    const fake = createFakeApi(orgs());
    fake.signInAs(ORG_A);
    const cache = new ReadCache();
    await firstVisit(cache, fake);
    expect(fake.invalidate(ACTION_A1)).toBe(true);
    const { api, gates } = gated(fake);
    secondVisit(cache, api);
    act(() => {
      gates[0]?.open();
      gates[1]?.open();
    });
    await waitFor(() => {
      expect(term("Authorization")).toBe("Invalidated");
    });
    expect(approve()).toBeNull();
  });

  it("3c. Approve sends the hash of the fresh read on screen, and the kept copy is not drawn after it", async () => {
    const fake = createFakeApi(orgs());
    fake.signInAs(ORG_A);
    const cache = new ReadCache();
    await firstVisit(cache, fake);
    const { api, gates, sent } = gated(fake);
    secondVisit(cache, api);
    act(() => {
      gates[0]?.open();
      gates[1]?.open();
    });
    await waitFor(() => {
      expect(approve()?.hasAttribute("disabled")).toBe(false);
    });
    fireEvent.click(approve() as HTMLElement);
    // The reload after the decision asks again; the pre-decision copy is not drawn meanwhile.
    expect(screen.queryByText("Checking for changes…")).toBeNull();
    // The reload's two reads leave once the decision has been answered.
    await waitFor(() => {
      expect(gates).toHaveLength(4);
    });
    act(() => {
      for (const g of gates.slice(2)) g.open();
    });
    await screen.findByText("Approved.");
    expect(sent).toEqual([HASH_A]);
  });

  it("4. another tenant's session (a new cache) never draws org A's kept copy, not for one frame", async () => {
    const fakeA = createFakeApi(orgs());
    fakeA.signInAs(ORG_A);
    const cacheA = new ReadCache();
    await firstVisit(cacheA, fakeA);
    const fakeB = createFakeApi(orgs());
    fakeB.signInAs(ORG_B);
    const { api } = gated(fakeB);
    const before = [window.localStorage.length, window.sessionStorage.length];
    // App gives each session its own cache (keyed by org and user): B's session, A's action id.
    secondVisit(new ReadCache(), api, ACTION_A1);
    expect(screen.queryByText("Winter opening hours")).toBeNull();
    expect(approve()).toBeNull();
    // Memory only: nothing of the cache is written to storage.
    expect([window.localStorage.length, window.sessionStorage.length]).toEqual(before);
    cleanup();
    // And B's own action draws nothing of A's in its first frame either.
    secondVisit(new ReadCache(), api, ACTION_B1);
    expect(screen.queryByText("Winter opening hours")).toBeNull();
  });
});
