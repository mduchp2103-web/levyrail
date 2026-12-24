// The revoke question about public links (ADR-037 §2, spec §6.6a; words: C9 8042939517): before a
// revoke the page reads how many public links rest on the account; with some, it says so and offers
// to withdraw them too, off by default; one call revokes and withdraws; the answer's number is what
// the page reports. With none, it asks nothing; when the number cannot be read, it guesses nothing.
// Two tenants (rule 16): org A and org B, each with its own account and links.
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ApiProblem, type ApiClient } from "../src/api.js";
import {
  countPublicLinks,
  forgetConnectResult,
  revokeAndWithdrawLinks,
  type ConnectorAccount,
} from "../src/connectors.js";
import { Connectors, type ConnectorsApi } from "../src/Connectors.js";

afterEach(() => {
  cleanup();
  forgetConnectResult();
});

const ORGS = [
  { org: "A", id: "00000000-0000-4000-8000-0000000000a1", label: "Notion A" },
  { org: "B", id: "00000000-0000-4000-8000-0000000000b1", label: "Notion B" },
] as const;
const row = (id: string, label: string, revoked: string | null = null): ConnectorAccount => ({
  id,
  provider: "notion",
  label,
  host: null,
  created_at: "2026-12-01T10:00:00Z",
  revoked_at: revoked,
});
const REVOKED_AT = "2026-12-24T19:00:00Z";

function fake(
  id: string,
  label: string,
  links: () => Promise<number>,
  withdrawn = 0,
): ConnectorsApi & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    listConnectorAccounts: () => Promise.resolve({ data: [row(id, label)], more: false }),
    revokeConnectorAccount: (x) => {
      calls.push(`revoke ${x}`);
      return Promise.resolve(row(x, label, REVOKED_AT));
    },
    countPublicLinks: (x) => {
      calls.push(`count ${x}`);
      return links();
    },
    revokeAndWithdrawLinks: (x) => {
      calls.push(`revoke+withdraw ${x}`);
      return Promise.resolve({ account: row(x, label, REVOKED_AT), withdrawn });
    },
    startNotionConnect: () => Promise.reject(new Error("not used")),
    startWooCommerceConnect: () => Promise.reject(new Error("not used")),
  };
}
async function ask(label: string) {
  fireEvent.click(await screen.findByRole("button", { name: `Revoke ${label}` }));
  return screen.getByRole("alertdialog", { name: "Confirm revoke" });
}

describe.each(ORGS)("org $org", ({ id, label }) => {
  it("some links: the count, a box off by default; unchecked, only the revoke is sent", async () => {
    const api = fake(id, label, () => Promise.resolve(3));
    render(<Connectors api={api} owner={{}} />);
    const dialog = await ask(label);
    await within(dialog).findByText(
      "3 public receipt links rest on this account. Revoking it leaves them up unless you withdraw them too.",
    );
    const box = within(dialog).getByRole("checkbox", {
      name: "Also withdraw these 3 public links",
    });
    expect((box as HTMLInputElement).checked).toBe(false);
    expect(box.closest("label")?.className).toBe("connectors-withdraw");
    expect(dialog.textContent).not.toContain("Counting public links");
    fireEvent.click(within(dialog).getByRole("button", { name: `Confirm: revoke ${label}` }));
    await screen.findByText("Account revoked. Its public links stay up.");
    expect(api.calls).toEqual([`count ${id}`, `revoke ${id}`]);
  });

  it("checked: one call revokes and withdraws, and the page says the number the server answered", async () => {
    const api = fake(id, label, () => Promise.resolve(3), 2);
    render(<Connectors api={api} owner={{}} />);
    const dialog = await ask(label);
    fireEvent.click(
      await within(dialog).findByRole("checkbox", { name: "Also withdraw these 3 public links" }),
    );
    fireEvent.click(within(dialog).getByRole("button", { name: `Confirm: revoke ${label}` }));
    await screen.findByText("Account revoked. 2 public links withdrawn.");
    expect(api.calls).toEqual([`count ${id}`, `revoke+withdraw ${id}`]);
  });

  it("one link reads in the singular", async () => {
    const api = fake(id, label, () => Promise.resolve(1), 1);
    render(<Connectors api={api} owner={{}} />);
    const dialog = await ask(label);
    await within(dialog).findByText(
      "1 public receipt link rests on this account. Revoking it leaves it up unless you withdraw it too.",
    );
    fireEvent.click(
      within(dialog).getByRole("checkbox", { name: "Also withdraw this public link" }),
    );
    fireEvent.click(within(dialog).getByRole("button", { name: `Confirm: revoke ${label}` }));
    await screen.findByText("Account revoked. 1 public link withdrawn.");
  });

  it("Confirm waits for the count: no revoke before the question is complete", async () => {
    const api = fake(id, label, () => new Promise<number>(() => undefined));
    render(<Connectors api={api} owner={{}} />);
    const dialog = await ask(label);
    const confirm = within(dialog).getByRole("button", { name: `Confirm: revoke ${label}` });
    expect((confirm as HTMLButtonElement).disabled).toBe(true);
    // The reason is on screen, in the slot the count line takes (C12).
    expect(within(dialog).getByRole("status").textContent).toBe("Counting public links…");
    fireEvent.click(confirm);
    expect(api.calls).toEqual([`count ${id}`]);
  });

  it("checked, but the links went in the meantime: the answer's 0 is said as such", async () => {
    const api = fake(id, label, () => Promise.resolve(2), 0);
    render(<Connectors api={api} owner={{}} />);
    const dialog = await ask(label);
    fireEvent.click(
      await within(dialog).findByRole("checkbox", { name: "Also withdraw these 2 public links" }),
    );
    fireEvent.click(within(dialog).getByRole("button", { name: `Confirm: revoke ${label}` }));
    await screen.findByText("Account revoked. No public links were left to withdraw.");
  });

  it("no links: no line, no box, and the revoke is as before", async () => {
    const api = fake(id, label, () => Promise.resolve(0));
    render(<Connectors api={api} owner={{}} />);
    const dialog = await ask(label);
    await new Promise((r) => setTimeout(r, 0));
    expect(within(dialog).queryByRole("checkbox")).toBeNull();
    expect(dialog.textContent).not.toContain("public");
    fireEvent.click(within(dialog).getByRole("button", { name: `Confirm: revoke ${label}` }));
    await screen.findByText("Revoked");
    expect(api.calls).toEqual([`count ${id}`, `revoke ${id}`]);
    expect(document.body.textContent).not.toContain("Account revoked.");
  });

  it("the count cannot be read: it says so, offers no box, and the revoke leaves links up", async () => {
    const api = fake(id, label, () => Promise.reject(new TypeError("network")));
    render(<Connectors api={api} owner={{}} />);
    const dialog = await ask(label);
    await within(dialog).findByText(
      "The number of public links could not be read. Revoking leaves any links up.",
    );
    expect(within(dialog).queryByRole("checkbox")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: `Confirm: revoke ${label}` }));
    await screen.findByText("Revoked");
    expect(api.calls).toEqual([`count ${id}`, `revoke ${id}`]);
  });
});

describe.each(ORGS)("the two calls, org $org", ({ id, label }) => {
  const client = (answer: unknown, seen: string[]): ApiClient => ({
    request: <T,>(method: string, path: string) => {
      seen.push(`${method} ${path}`);
      return Promise.resolve(answer as T);
    },
    resetScope: () => undefined,
  });

  it("the count reads exactly { account_id, count } of this account", async () => {
    const seen: string[] = [];
    await expect(countPublicLinks(client({ account_id: id, count: 4 }, seen), id)).resolves.toBe(4);
    expect(seen).toEqual([`GET /v1/connectors/accounts/${id}/public-links`]);
    for (const bad of [
      { account_id: ORGS[0].id === id ? ORGS[1].id : ORGS[0].id, count: 4 },
      { account_id: id, count: -1 },
      { account_id: id, count: 1.5 },
      { account_id: id, count: "4" },
      { account_id: id, count: 4, extra: 1 },
    ])
      await expect(countPublicLinks(client(bad, []), id)).rejects.toBeInstanceOf(ApiProblem);
  });

  it("revoke and withdraw sends the query and reads the number withdrawn", async () => {
    const seen: string[] = [];
    const answer = { ...row(id, label, REVOKED_AT), withdrawn_public_links: 2 };
    await expect(revokeAndWithdrawLinks(client(answer, seen), id)).resolves.toEqual({
      account: row(id, label, REVOKED_AT),
      withdrawn: 2,
    });
    expect(seen).toEqual([`DELETE /v1/connectors/accounts/${id}?withdraw_public_links=true`]);
    for (const bad of [
      row(id, label, REVOKED_AT),
      { ...row(id, label, null), withdrawn_public_links: 2 },
      { ...row(id, label, REVOKED_AT), withdrawn_public_links: -2 },
    ])
      await expect(revokeAndWithdrawLinks(client(bad, []), id)).rejects.toBeInstanceOf(ApiProblem);
  });
});
