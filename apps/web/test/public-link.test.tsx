// The public link of a private receipt (spec §6.6, ADR-005 §2.11): "Make public" sends
// `{ public: true }` for this action and nothing else, shows the link only from a readable 200, and
// says each refusal in words that claim nothing about the action's effect. A sandbox receipt has
// no button (ADR-014 §2.6). Two workspaces: each page publishes only its own action.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiProblem } from "../src/api.js";
import { createFakeApi } from "../src/fake-api.js";
import { createPublicationApi, type Publication } from "../src/publication.js";
import { ReceiptPage } from "../src/Receipt.js";
import { ACTION_A1, ACTION_B1, ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

const ID = "AbCdEfGhIjKlMnOpQrStUg";
const ID_2 = "ZyXwVuTsRqPoNmLkJiHgFA";
const AT = "2026-12-10T08:00:00Z";
const answer = (actionId: string, publicId: string | null): Publication => ({
  action_id: actionId,
  public: publicId !== null,
  public_id: publicId,
  occurred_at: AT,
});

type SetPublication = (actionId: string, isPublic: boolean) => Promise<Publication>;

/** Org `org` signed in; the receipt of `id` (with `sandbox` if given) and `setPublication`. */
async function page(
  setPublication: SetPublication | undefined,
  o: { org?: string; id?: string; sandbox?: boolean } = {},
) {
  const fake = createFakeApi(twoOrgs());
  fake.signInAs(o.org ?? ORG_A);
  const getActionReceipt = async (id: string) => {
    const r = await fake.getActionReceipt(id);
    return o.sandbox === undefined ? r : { ...r, type: "http.request", sandbox: o.sandbox };
  };
  const api =
    setPublication === undefined ? { getActionReceipt } : { getActionReceipt, setPublication };
  render(<ReceiptPage api={api} id={o.id ?? ACTION_A1} />);
  // The loaded receipt, not the loading state (which has the same "Receipt" heading).
  await screen.findByRole("region", { name: "Execution" });
  return screen.queryByRole("region", { name: "Public link" });
}
const click = async (name: string) => {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name }));
    await Promise.resolve();
  });
};

describe("the public link of a receipt", () => {
  it("publishes this action, shows the link, and withdraws it", async () => {
    const set = vi.fn<SetPublication>((id, on) => Promise.resolve(answer(id, on ? ID : null)));
    const region = await page(set);
    expect(region).not.toBeNull();
    expect(within(region as HTMLElement).getByRole("heading", { level: 2 }).textContent).toBe(
      "Public link",
    );
    // True for every receipt type (a cms_post public receipt shows its cost, spec §6.6.1).
    expect(within(region as HTMLElement).getByText(/^A public link shows/).textContent).toBe(
      "A public link shows part of this receipt to anyone who has it. It never shows the ids of your workspace, people, agents or keys, nor any credential.",
    );
    await click("Make public");
    expect(set.mock.calls).toEqual([[ACTION_A1, true]]);
    const link = await screen.findByRole("link", { name: `${window.location.origin}/r/${ID}` });
    expect(link.getAttribute("href")).toBe(`/r/${ID}`);
    await click("Withdraw the public link");
    expect(set.mock.calls).toEqual([
      [ACTION_A1, true],
      [ACTION_A1, false],
    ]);
    expect(screen.queryByRole("link", { name: /\/r\// })).toBeNull();
    expect(screen.getByRole("status").textContent).toBe(
      'The public link is withdrawn; it now answers "not found". Making the receipt public again gives a new link.',
    );
    expect(screen.getByRole("button", { name: "Make public" })).toBeTruthy();
  });

  it.each<[string, Error, string]>([
    [
      "409 not_publishable",
      new ApiProblem({ status: 409, code: "not_publishable" }),
      "This receipt cannot be made public: it does not meet the conditions, which include a succeeded execution verified with stored evidence, read from a public address or at the source with the org's connected read-only account.",
    ],
    [
      "409 sandbox_receipt_not_public",
      new ApiProblem({ status: 409, code: "sandbox_receipt_not_public" }),
      "This receipt cannot be made public: the action was proposed with a sandbox key.",
    ],
    [
      "404",
      new ApiProblem({ status: 404, code: "not_found" }),
      "Not found. The action does not exist or is not visible to you.",
    ],
    [
      "429",
      new ApiProblem({ status: 429, code: "rate_limited" }),
      "Too many requests for now. Try again later.",
    ],
    [
      "a lost answer",
      new TypeError("network"),
      "No usable answer arrived, so it is not known whether the link changed. Making it public again shows the link if it is public.",
    ],
    [
      "a 5xx",
      new ApiProblem({ status: 503, code: "service_unavailable" }),
      "No usable answer arrived, so it is not known whether the link changed. Making it public again shows the link if it is public.",
    ],
  ])("%s: says so, shows no link, and keeps the button", async (_, err, text) => {
    await page(() => Promise.reject(err));
    await click("Make public");
    expect(screen.getByRole("alert").textContent).toBe(text);
    expect(screen.queryByRole("link", { name: /\/r\// })).toBeNull();
    expect(screen.getByRole("button", { name: "Make public" })).toBeTruthy();
  });

  it("a refused withdrawal keeps the link that stands and Withdraw", async () => {
    const set = vi.fn<SetPublication>((id, on) =>
      on
        ? Promise.resolve(answer(id, ID))
        : Promise.reject(new ApiProblem({ status: 429, code: "rate_limited" })),
    );
    await page(set);
    await click("Make public");
    await click("Withdraw the public link");
    expect(screen.getByRole("alert").textContent).toBe(
      "Too many requests for now. Try again later.",
    );
    expect(
      screen.getByRole("link", { name: `${window.location.origin}/r/${ID}` }).getAttribute("href"),
    ).toBe(`/r/${ID}`);
    expect(screen.getByRole("button", { name: "Withdraw the public link" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Make public" })).toBeNull();
  });

  it("a withdrawal with no answer no longer says where it is public, and offers Withdraw again", async () => {
    let fail = true;
    const set = vi.fn<SetPublication>((id, on) =>
      on || !fail
        ? Promise.resolve(answer(id, on ? ID : null))
        : Promise.reject(new TypeError("network")),
    );
    await page(set);
    await click("Make public");
    await click("Withdraw the public link");
    expect(screen.getByRole("alert").textContent).toBe(
      "No usable answer arrived, so it is not known whether the link changed. Withdrawing again is safe if it was already withdrawn.",
    );
    expect(screen.queryByRole("link", { name: /\/r\// })).toBeNull();
    expect(screen.queryByRole("button", { name: "Make public" })).toBeNull();
    fail = false;
    await click("Withdraw the public link");
    expect(set.mock.calls.at(-1)).toEqual([ACTION_A1, false]);
    expect(screen.getByRole("status").textContent).toMatch(/^The public link is withdrawn/);
  });

  it("a sandbox receipt has no public link section; a real one does", async () => {
    expect(await page(vi.fn<SetPublication>(), { sandbox: true })).toBeNull();
    cleanup();
    expect(await page(vi.fn<SetPublication>(), { sandbox: false })).not.toBeNull();
  });

  it("is not offered where the app gives no publication call", async () => {
    expect(await page(undefined)).toBeNull();
  });

  it("in a second workspace, publishes only that workspace's action", async () => {
    const set = vi.fn<SetPublication>((id) => Promise.resolve(answer(id, ID_2)));
    await page(set, { org: ORG_B, id: ACTION_B1 });
    await click("Make public");
    expect(set.mock.calls).toEqual([[ACTION_B1, true]]);
    await screen.findByRole("link", { name: `${window.location.origin}/r/${ID_2}` });
  });
});

describe("the publication call", () => {
  const client = (reply: unknown) => {
    const calls: unknown[][] = [];
    return {
      calls,
      client: {
        request: <T,>(...args: unknown[]) => {
          calls.push(args);
          return Promise.resolve(reply as T);
        },
        resetScope: () => undefined,
      },
    };
  };

  it("sends only { public } to this action's path", async () => {
    const c = client(answer(ACTION_A1, ID));
    await createPublicationApi(c.client).setPublication(ACTION_A1, true);
    expect(c.calls).toEqual([["POST", `/v1/actions/${ACTION_A1}/publication`, { public: true }]]);
  });

  it.each<[string, unknown]>([
    ["another action's answer", answer(ACTION_B1, ID)],
    ["public without an id", { ...answer(ACTION_A1, ID), public_id: null }],
    ["an id of the wrong shape", answer(ACTION_A1, "short")],
    ["not public when asked to publish", answer(ACTION_A1, null)],
    ["no time", { action_id: ACTION_A1, public: true, public_id: ID }],
    ["not an object", "ok"],
  ])("refuses %s as unreadable, and the page shows no link", async (_, reply) => {
    const api = createPublicationApi(client(reply).client);
    await expect(api.setPublication(ACTION_A1, true)).rejects.toMatchObject({
      problem: { status: 200, code: "invalid_response" },
    });
    await page((id, on) => api.setPublication(id, on));
    await click("Make public");
    expect(screen.getByRole("alert").textContent).toBe(
      "The answer could not be read, so it is not known whether the link changed. Making it public again shows the link if it is public.",
    );
    expect(screen.queryByRole("link", { name: /\/r\// })).toBeNull();
  });

  it("a withdrawal must come back with no id", async () => {
    const api = createPublicationApi(client(answer(ACTION_A1, ID)).client);
    await expect(api.setPublication(ACTION_A1, false)).rejects.toMatchObject({
      problem: { code: "invalid_response" },
    });
  });
});
