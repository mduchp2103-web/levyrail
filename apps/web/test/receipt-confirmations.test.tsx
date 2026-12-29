import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ApiProblem } from "../src/api.js";
import {
  ADDRESS_CHANGED,
  CLIENT_CONFIRMED,
  CLIENT_WITHDRAWN,
  Confirmations,
  OUTCOME_UNKNOWN,
} from "../src/Confirmations.js";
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
  const add = (id: string, row: Partial<Listed> & Pick<Listed, "as" | "withdraws">) => {
    const made: Listed = {
      receipt_kind: "action",
      receipt_version: 1,
      confirmed_at: AT,
      signature_status: "signed",
      channel: row.as === "agency" ? "session" : "email_link",
      address_changed_since_confirmation: false,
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
  const api: ConfirmationsApi & { refuseLink?: ApiProblem; loseAnswer?: boolean } = {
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
      const made = add(id, {
        ...base,
        as: "agency",
        channel: "session",
        withdraws: confirmationId,
      });
      // The row is saved, then the answer is lost on the way back (a timeout).
      if (api.loseAnswer === true) throw new TypeError("network timeout");
      return made;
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
  render(<Confirmations api={fake} actionId={actionId} currentVersion={1} />);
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
    render(<Confirmations api={api} actionId={ACTION_B1} currentVersion={1} />);
    await screen.findByText("Could not load the confirmations.");
    expect(screen.queryByText("Not confirmed")).toBeNull();
  });

  it("withdraw asks first; Keep it changes nothing; Withdraw names the active confirmation", async () => {
    const { api, calls, add } = fakeConfirmations("a", OWNERS);
    const first = add(ACTION_A1, { as: "agency", withdraws: null });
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
    expect(region.textContent).toMatch(/Withdrawn by the agency, .+ \(confirmed .+\)\./);
    // Focus does not fall to the page: it is on the row's heading (C7 S2).
    expect(document.activeElement?.textContent).toBe("Agency");
  });

  it("a link sent shows its times and no second button", async () => {
    const { api } = fakeConfirmations("a", OWNERS);
    const region = await card(api);
    expect(region.textContent).toContain(
      "The link goes to the address the agency registered for the client.",
    );
    fireEvent.click(within(region).getByRole("button", { name: "Send a confirmation link" }));
    fireEvent.click(within(region).getByRole("button", { name: "Send the link" }));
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
      fireEvent.click(within(region).getByRole("button", { name: "Send the link" }));
      expect((await within(region).findByRole("alert")).textContent).toContain(words);
      cleanup();
    }
  });

  it("no checked address: the row says an admin adds it, with no button", async () => {
    const { api } = fakeConfirmations("a", OWNERS);
    api.refuseLink = new ApiProblem({ status: 409, code: "confirmation_email_unchecked" });
    const region = await card(api);
    fireEvent.click(within(region).getByRole("button", { name: "Send a confirmation link" }));
    fireEvent.click(within(region).getByRole("button", { name: "Send the link" }));
    await within(region).findByText("No address");
    expect(region.textContent).toContain("An admin adds the client's address first.");
    expect(within(region).queryByRole("button", { name: "Send a confirmation link" })).toBeNull();
  });

  it("a confirmed client shows the §3.3 sentence word for word", async () => {
    const { api, add } = fakeConfirmations("a", OWNERS);
    add(ACTION_A1, { as: "client", withdraws: null });
    const region = await card(api);
    await within(region).findByText("Confirmed");
    expect(region.textContent).toContain(`${CLIENT_CONFIRMED}, `);
    expect(region.textContent).toContain("The client can withdraw through a new link.");
  });
  it("two agency confirmations, one withdrawn: the other still shows (§3.3, each confirmation)", async () => {
    const { api, add } = fakeConfirmations("a", OWNERS);
    const first = add(ACTION_A1, {
      as: "agency",
      withdraws: null,
      confirmed_at: "2027-01-18T09:00:00Z",
    });
    add(ACTION_A1, { as: "agency", withdraws: null, confirmed_at: "2027-01-18T09:30:00Z" });
    add(ACTION_A1, { as: "agency", withdraws: first.id, confirmed_at: "2027-01-18T10:00:00Z" });
    const region = await card(api);
    await within(region).findByText("Confirmed by the agency");
    expect(within(region).getByRole("button", { name: "Withdraw" })).toBeTruthy();
    const history = region.querySelectorAll(".lr-confirm-history li");
    expect([...history].map((li) => li.textContent)).toEqual([
      expect.stringMatching(/^Withdrawn by the agency, .+ \(confirmed .+\)\.$/),
    ]);
  });

  it("a client withdrawal through a changed address says so, in the spec's words", async () => {
    const { api, add } = fakeConfirmations("a", OWNERS);
    const c = add(ACTION_A1, { as: "client", withdraws: null });
    add(ACTION_A1, { as: "client", withdraws: c.id, address_changed_since_confirmation: true });
    const region = await card(api);
    await within(region).findByText("Not requested");
    const line = region.querySelector(".lr-confirm-history li")?.textContent ?? "";
    expect(line).toContain(`${CLIENT_WITHDRAWN}, `);
    expect(line).toContain(ADDRESS_CHANGED);
  });

  it("a withdrawal row of the other party is never shown as this party's own (C10 T17)", async () => {
    const { api, lists } = fakeConfirmations("a", OWNERS);
    const row = (id: string, as: "agency" | "client", withdraws: string | null, at: string) => ({
      id,
      receipt_kind: "action" as const,
      receipt_id: ACTION_A1,
      receipt_version: 1,
      as,
      channel: as === "agency" ? ("session" as const) : ("email_link" as const),
      withdraws,
      confirmed_at: at,
      signature_status: "signed" as const,
      signatures: [],
      anchors: [],
      address_changed_since_confirmation: false,
    });
    const client = "00000000-0000-4000-8000-0000000000e1";
    // An agency row that names the client's confirmation: §3.3 says only the client withdraws it.
    lists.set(ACTION_A1, [
      row(client, "client", null, "2027-01-18T09:00:00Z"),
      row("00000000-0000-4000-8000-0000000000e2", "agency", client, "2027-01-18T10:00:00Z"),
    ]);
    const withdrawnState: ConfirmationsApi["listConfirmations"] = async (id) => ({
      ...(await api.listConfirmations(id)),
      state: [{ confirmation_id: client, as: "client", status: "withdrawn" }],
    });
    render(
      <Confirmations
        api={{ ...api, listConfirmations: withdrawnState }}
        actionId={ACTION_A1}
        currentVersion={1}
      />,
    );
    const region = await screen.findByRole("region", { name: "Confirmations" });
    await within(region).findByText("Not requested");
    expect(region.textContent).not.toContain(CLIENT_WITHDRAWN);
    expect(region.textContent).not.toContain("Withdrawn by the agency");
  });

  it("a confirmation of an earlier version says which, and its badge is not the success one", async () => {
    const { api, add } = fakeConfirmations("a", OWNERS);
    add(ACTION_A1, { as: "agency", withdraws: null, receipt_version: 1 });
    render(<Confirmations api={api} actionId={ACTION_A1} currentVersion={2} />);
    const region = await screen.findByRole("region", { name: "Confirmations" });
    const badge = await within(region).findByText("Confirmed by the agency");
    expect(region.textContent).toContain("for an earlier version (v1)");
    expect(badge.className).toContain("lr-badge--neutral");
  });

  it("a lost answer is not a failure: the card reads again and shows what was saved", async () => {
    const { api, calls, add } = fakeConfirmations("a", OWNERS);
    add(ACTION_A1, { as: "agency", withdraws: null });
    api.loseAnswer = true;
    const region = await card(api);
    await within(region).findByText("Confirmed by the agency");
    fireEvent.click(within(region).getByRole("button", { name: "Withdraw" }));
    fireEvent.click(
      within(screen.getByRole("alertdialog")).getByRole("button", { name: "Withdraw" }),
    );
    expect((await within(region).findByRole("alert")).textContent).toBe(OUTCOME_UNKNOWN);
    await within(region).findByText("Not confirmed");
    // Read again (a GET); the withdrawal was sent once, never again (hard rule 5).
    expect(calls.filter((c) => c.startsWith("withdraw"))).toHaveLength(1);
    expect(calls.filter((c) => c.startsWith("list"))).toHaveLength(2);
  });

  it("an answer for an earlier read never replaces a newer one", async () => {
    const { api } = fakeConfirmations("a", OWNERS);
    const answers: ((l: ConfirmationList) => void)[] = [];
    const slow: ConfirmationsApi = {
      ...api,
      listConfirmations: () => new Promise((res) => answers.push(res)),
    };
    render(<Confirmations api={slow} actionId={ACTION_A1} currentVersion={1} />);
    const empty: ConfirmationList = { data: [], state: [] };
    act(() => {
      answers[0]?.(empty);
    });
    const region = screen.getByRole("region", { name: "Confirmations" });
    // Two actions, each followed by a read: read 2 (after Confirm), then read 3 (after Send).
    fireEvent.click(await within(region).findByRole("button", { name: "Confirm as the agency" }));
    await waitFor(() => {
      expect(answers).toHaveLength(2);
    });
    fireEvent.click(within(region).getByRole("button", { name: "Send a confirmation link" }));
    fireEvent.click(within(region).getByRole("button", { name: "Send the link" }));
    await waitFor(() => {
      expect(answers).toHaveLength(3);
    });
    const id = "00000000-0000-4000-8000-0000000000d1";
    const confirmed: ConfirmationList = {
      data: [
        {
          id,
          receipt_kind: "action",
          receipt_id: ACTION_A1,
          receipt_version: 1,
          as: "agency",
          channel: "session",
          withdraws: null,
          confirmed_at: AT,
          signature_status: "signed",
          signatures: [],
          anchors: [],
          address_changed_since_confirmation: false,
        },
      ],
      state: [{ confirmation_id: id, as: "agency", status: "active" }],
    };
    // The newest read answers first; the older one answers late with an older list.
    act(() => {
      answers[2]?.(confirmed);
    });
    await within(region).findByText("Confirmed by the agency");
    act(() => {
      answers[1]?.(empty);
    });
    // Give the late answer every chance to land before looking.
    await new Promise((r) => setTimeout(r, 20));
    expect(within(region).getByText("Confirmed by the agency")).toBeTruthy();
  });
});

describe("the receipt page holds the card only for a verified, signed receipt (§3.2)", () => {
  async function page(signed: boolean, verified: boolean, sandbox = false) {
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
    if (sandbox) Object.assign(a.status, { sandbox: true });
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
    ["sandbox", true, true, true],
  ])("%s: no card, nothing read", async (_, signed, verified, sandbox = false) => {
    const { calls, region } = await page(signed, verified, sandbox);
    expect(region).toBeNull();
    expect(calls).toEqual([]);
  });
});
