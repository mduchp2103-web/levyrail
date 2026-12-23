// First-user walk (ops 8008217748, finding 4): the action page showed "Offer ends
// 2099-01-01T00:00:00Z" and "… at 2026-12-23T20:39:28.761Z", raw ISO times, while the rest of the
// app says them in words (<Time>). The action page now says each time as the app does, the exact
// UTC in its title; the receipt, a record, gives the exact time readably ("23 Dec 2026, 20:39 UTC").
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionDetail } from "../src/ActionDetail.js";
import { createFakeApi } from "../src/fake-api.js";
import { ReceiptPage } from "../src/Receipt.js";
import { ACTION_A1, ACTION_B1, ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

const EXPIRES = "2099-01-01T00:00:00Z";
const DECIDED = ["2026-12-02T10:05:00Z", "2026-12-03T11:06:00Z"] as const;
const ORGS = [
  [ORG_A, ACTION_A1, 0],
  [ORG_B, ACTION_B1, 1],
] as const;

function decided(index: number) {
  const orgs = twoOrgs();
  const a = orgs[index]?.actions[0];
  if (!a) throw new Error("fixture");
  Object.assign(a.status, {
    expires_at: EXPIRES,
    status: { authorization: "AUTHORIZED", execution: "NOT_STARTED", verification: "NOT_CHECKED" },
  });
  a.approval = {
    action_id: a.status.action_id,
    decision: "approve",
    snapshot_hash: a.status.snapshot_hash,
    approver: { user_id: orgs[index]?.session.user.id ?? "", display_name: "Anna" },
    decided_at: DECIDED[index] ?? "",
  };
  return orgs;
}
const dd = (term: string) =>
  screen.queryByText(term, { selector: "dt" })?.nextElementSibling ?? null;

describe.each(ORGS)("times in words (org %s)", (org, id, index) => {
  it("the action page: Offer ends and the decision time are <time>s, not raw ISO", async () => {
    const fake = createFakeApi(decided(index));
    fake.signInAs(org);
    render(<ActionDetail api={fake} id={id} />);
    await screen.findByText("Authorization", { selector: "dt" });
    const ends = dd("Offer ends");
    expect(ends?.querySelector("time")?.getAttribute("datetime")).toBe(EXPIRES);
    expect(ends?.textContent).not.toContain(EXPIRES);
    const decision = dd("Decision");
    expect(decision?.querySelector("time")?.getAttribute("datetime")).toBe(DECIDED[index]);
    expect(decision?.textContent).not.toContain(DECIDED[index]);
  });

  it("the receipt: the decision time is exact and readable, in a <time>", async () => {
    const fake = createFakeApi(decided(index));
    fake.signInAs(org);
    render(<ReceiptPage api={fake} id={id} />);
    await screen.findByRole("region", { name: "Execution" });
    const t = document.querySelector(`time[datetime="${DECIDED[index]}"]`);
    expect(t).not.toBeNull();
    expect(t?.textContent).toMatch(/ UTC$/);
    expect(document.body.textContent).not.toContain(DECIDED[index]);
  });

  it("the receipt: a decision time that is no instant is shown as given, with no <time>", async () => {
    const orgs = decided(index);
    const a = orgs[index]?.actions[0];
    if (a?.approval) a.approval.decided_at = "Dec 18";
    const fake = createFakeApi(orgs);
    fake.signInAs(org);
    render(<ReceiptPage api={fake} id={id} />);
    await screen.findByRole("region", { name: "Execution" });
    expect(document.body.textContent).toContain("Anna at Dec 18, on snapshot");
    expect(document.querySelector('time[datetime="Dec 18"]')).toBeNull();
  });
});
