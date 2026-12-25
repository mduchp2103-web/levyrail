import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ApiProblem } from "../src/api.js";
import { CLIENT_CONFIRMED, Confirmations } from "../src/Confirmations.js";
import type { ConfirmationList, ConfirmationsApi, ConfirmationV1 } from "../src/confirmations.js";
import { createFakeApi } from "../src/fake-api.js";
import { ReceiptPage } from "../src/Receipt.js";
import { ACTION_A1, ACTION_B1, ORG_A, twoOrgs } from "./fixtures.js";

type Listed = ConfirmationList["data"][number];
const AT = "2027-01-18T10:05:00Z";

/**
 * An in-memory confirmations API for two workspaces: each sees only its own action's list, and a
 * call for the other's action is the server's 404 (hard rule 2: the scope is the session's).
 */
function fakeConfirmations(signedIn: string, owner: Record<string, string>) {
  const lists = new Map<string, Listed[]>();
  const calls: string[] = [];
  let next = 0;
  const own = (id: string) => {
    if (owner[id] !== signedIn) throw new ApiProblem({ status: 404, code: "not_found" });
    return lists.get(id) ?? [];
  };
  const add = (id: string, row: Omit<Listed, "id" | "receipt_id" | "signatures" | "anchors">) => {
    const made: Listed = {
      ...row,
      id: `00000000-0000-4000-8000-${String(++next).padStart(12, "0")}`,
      receipt_id: id,
      signatures: [],
      anchors: [],
    };
    lists.set(id, [...own(id), made]);
    const v1: ConfirmationV1 = {
      id: made.id,
      receipt_kind: made.receipt_kind,
      receipt_id: made.receipt_id,
      receipt_version: made.receipt_version,
      as: made.as,
      channel: made.channel,
      withdraws: made.withdraws,
      confirmed_at: made.confirmed_at,
      signature_status: made.signature_status,
    };
    return v1;
  };
  const base = {
    receipt_kind: "action" as const,
    receipt_version: 1,
    confirmed_at: AT,
    signature_status: "pending" as const,
  };
  const api: ConfirmationsApi & { refuseLink?: ApiProblem } = {
    listConfirmations: async (id) => {
      await Promise.resolve();
      calls.push(`list ${id}`);
      const data = own(id);
      const state = data
        .filter((c) => c.withdraws === null)
        .map((c) => ({
          confirmation_id: c.id,
          as: c.as,
          status: data.some((w) => w.withdraws === c.id)
            ? ("withdrawn" as const)
            : ("active" as const),
        }));
      return { data, state };
    },
    confirmAsAgency: async (id) => {
      await Promise.resolve();
      calls.push(`confirm ${id}`);
      return add(id, { ...base, as: "agency", channel: "session", withdraws: null });
    },
    withdrawConfirmation: async (id, confirmationId) => {
      await Promise.resolve();
      calls.push(`withdraw ${id} ${confirmationId}`);
      return add(id, { ...base, as: "agency", channel: "session", withdraws: confirmationId });
    },
    requestConfirmationLink: async (id) => {
      await Promise.resolve();
      calls.push(`link ${id}`);
      own(id);
      if (api.refuseLink !== undefined) throw api.refuseLink;
      return {
        id: "00000000-0000-4000-8000-0000000000c1",
        receipt_kind: "action",
        receipt_id: id,
        status: "open",
        created_at: AT,
        expires_at: "2027-01-25T10:05:00Z",
      };
    },
  };
  return { api, calls, lists, add };
}

afterEach(cleanup);

const OWNERS = { [ACTION_A1]: "a", [ACTION_B1]: "b" };

async function card(fake: ConfirmationsApi, actionId = ACTION_A1) {
  render(<Confirmations api={fake} actionId={actionId} />);
  return screen.findByRole("region", { name: "Confirmations" }).then(async (region) => {
    await within(region).findByRole("heading", { name: "Agency" });
    return region;
  });
}

describe("the Confirmations card (ADR-034 §3)", () => {
  it("each workspace confirms its own receipt; the other's list is never read", async () => {
    for (const [org, mine] of [
      ["a", ACTION_A1],
      ["b", ACTION_B1],
    ] as const) {
      const { api, calls, lists } = fakeConfirmations(org, OWNERS);
      const region = await card(api, mine);
      expect(region.textContent).toContain("Not confirmed");
      fireEvent.click(within(region).getByRole("button", { name: "Confirm as the agency" }));
      await within(region).findByText("Confirmed by the agency");
      expect(region.textContent).toContain("Signature pending");
      expect(screen.getByRole("status").textContent).toBe(
        "Confirmed. It is on this receipt and in new evidence packs.",
      );
      expect(calls.every((c) => c.includes(mine))).toBe(true);
      expect([...lists.keys()]).toEqual([mine]);
      cleanup();
    }
  });

  it("the other workspace's receipt reads as a failure, not as an empty card", async () => {
    const { api } = fakeConfirmations("a", OWNERS);
    render(<Confirmations api={api} actionId={ACTION_B1} />);
    await screen.findByText("Could not load the confirmations.");
    expect(screen.queryByText("Not confirmed")).toBeNull();
  });

  it("withdraw asks first; Keep it changes nothing; Withdraw names the active confirmation", async () => {
    const { api, calls, add } = fakeConfirmations("a", OWNERS);
    const first = add(ACTION_A1, {
      receipt_kind: "action",
      receipt_version: 1,
      confirmed_at: AT,
      signature_status: "signed",
      as: "agency",
      channel: "session",
      withdraws: null,
    });
    const region = await card(api);
    await within(region).findByText("Confirmed by the agency");
    expect(region.textContent).not.toContain("Signature pending");
    fireEvent.click(within(region).getByRole("button", { name: "Withdraw" }));
    const dialog = screen.getByRole("alertdialog", { name: "Withdraw your confirmation?" });
    expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "Keep it" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Keep it" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(calls.some((c) => c.startsWith("withdraw"))).toBe(false);

    fireEvent.click(within(region).getByRole("button", { name: "Withdraw" }));
    fireEvent.click(
      within(screen.getByRole("alertdialog")).getByRole("button", { name: "Withdraw" }),
    );
    await within(region).findByText("Not confirmed");
    expect(calls).toContain(`withdraw ${ACTION_A1} ${first.id}`);
    expect(region.textContent).toMatch(/Confirmed .+ · withdrawn /);
  });

  it("a link sent shows its times and no second button", async () => {
    const { api } = fakeConfirmations("a", OWNERS);
    const region = await card(api);
    expect(region.textContent).toContain(
      "The link goes to the address the agency registered for the client.",
    );
    fireEvent.click(within(region).getByRole("button", { name: "Send a confirmation link" }));
    await within(region).findByText("Link sent");
    expect(region.textContent).toContain("One link at a time.");
    expect(within(region).queryByRole("button", { name: "Send a confirmation link" })).toBeNull();
    expect(screen.getByRole("status").textContent).toBe("Link sent to the client's address.");
  });

  it("the server's refusals read in C9's words, on the row", async () => {
    const cases: [ApiProblem, string][] = [
      [
        new ApiProblem({ status: 409, code: "confirmation_request_open" }),
        "A link is already open for this receipt.",
      ],
      [
        new ApiProblem({ status: 403, code: "insufficient_role" }),
        "Your role cannot do this. An approver of the agency can.",
      ],
      [
        new ApiProblem({ status: 429, code: "rate_limited", retryAfterSeconds: 600 }),
        "Too many links this hour. Try again after ",
      ],
    ];
    for (const [problem, words] of cases) {
      const { api } = fakeConfirmations("a", OWNERS);
      api.refuseLink = problem;
      const region = await card(api);
      fireEvent.click(within(region).getByRole("button", { name: "Send a confirmation link" }));
      expect((await within(region).findByRole("alert")).textContent).toContain(words);
      cleanup();
    }
  });

  it("no checked address: the row says an admin adds it, with no button", async () => {
    const { api } = fakeConfirmations("a", OWNERS);
    api.refuseLink = new ApiProblem({ status: 409, code: "confirmation_email_unchecked" });
    const region = await card(api);
    fireEvent.click(within(region).getByRole("button", { name: "Send a confirmation link" }));
    await within(region).findByText("No address");
    expect(region.textContent).toContain("An admin adds the client's address first.");
    expect(within(region).queryByRole("button", { name: "Send a confirmation link" })).toBeNull();
  });

  it("a confirmed client shows the §3.3 sentence word for word", async () => {
    const { api, add } = fakeConfirmations("a", OWNERS);
    add(ACTION_A1, {
      receipt_kind: "action",
      receipt_version: 1,
      confirmed_at: AT,
      signature_status: "signed",
      as: "client",
      channel: "email_link",
      withdraws: null,
    });
    const region = await card(api);
    await within(region).findByText("Confirmed");
    expect(region.textContent).toContain(`${CLIENT_CONFIRMED}, `);
    expect(region.textContent).toContain("The client can withdraw through a new link.");
  });
});

describe("the receipt page holds the card only for a verified, signed receipt (§3.2)", () => {
  async function page(signed: boolean, verified: boolean) {
    const orgs = twoOrgs();
    const a = orgs[0]?.actions[0];
    if (a === undefined) throw new Error("fixture");
    if (verified) {
      Object.assign(a.status, {
        evidence_level: "verified",
        status: { authorization: "AUTHORIZED", execution: "SUCCEEDED", verification: "VERIFIED" },
      });
      Object.assign(a, {
        results: [
          {
            result_id: "00000000-0000-4000-8000-0000000000e1",
            check: "rest_readback",
            result: "pass",
            checked_at: AT,
            evidence: { fetched_at: AT },
          },
        ],
      });
    }
    const fake = createFakeApi(orgs);
    fake.signInAs(ORG_A);
    const { api: conf, calls } = fakeConfirmations("a", OWNERS);
    const api = {
      ...conf,
      getActionReceipt: async (id: string) => ({
        ...(await fake.getActionReceipt(id)),
        signatures: signed ? [{ receipt_version: 1, kid: "k1", jws: "a.b.c", signed_at: AT }] : [],
      }),
    };
    render(<ReceiptPage api={api} id={ACTION_A1} />);
    await screen.findByRole("region", { name: "Execution" });
    await act(async () => {});
    return { calls, region: screen.queryByRole("region", { name: "Confirmations" }) };
  }

  it("verified and signed: the card reads the list", async () => {
    const { calls, region } = await page(true, true);
    if (region === null) throw new Error("no Confirmations card");
    await within(region).findByText("Not confirmed");
    expect(calls).toEqual([`list ${ACTION_A1}`]);
  });

  it.each([
    ["not signed", false, true],
    ["not verified", true, false],
  ])("%s: no card, nothing read", async (_, signed, verified) => {
    const { calls, region } = await page(signed, verified);
    expect(region).toBeNull();
    expect(calls).toEqual([]);
  });
});
