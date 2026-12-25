import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionDetail } from "../src/ActionDetail.js";
import { createFakeApi, type FakeApi } from "../src/fake-api.js";
import { ACTION_A1, ACTION_B1, ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

const passing = {
  result_id: "00000000-0000-4000-8000-0000000000e1",
  check: "rest_readback" as const,
  result: "pass" as const,
  checked_at: "2026-12-01T00:00:01Z",
  evidence: {
    fetched_at: "2026-12-01T00:00:00Z",
    post_id: "42",
    status: "publish",
    modified_gmt: null,
    content_hash: null,
    expected_content_hash: null,
    checks: null,
    link: null,
    error: null,
  },
};

function signedIn(org: string, change: (api: FakeApi) => Partial<FakeApi> = () => ({})) {
  const fake = createFakeApi(twoOrgs());
  fake.signInAs(org);
  return { ...fake, ...change(fake) };
}

/** The value cell of a term, and the badge inside it. */
function row(name: string) {
  const dd = screen.getByText(name, { selector: "dt" }).nextElementSibling;
  if (dd === null) throw new Error(`no value for ${name}`);
  return { dd, badge: dd.querySelector(".lr-badge") };
}

const ROWS = ["Authorization", "Execution", "Verification"];
const IN_WORDS = "org %s: a badge whose text is the status in words; the code stays in data-status";
/** Each row's text and its data-status, as main's statusLabel reads them (rule 9 – 8054975809). */
const WORDS: Record<string, [string, string]> = {
  Authorization: ["Pending", "PENDING"],
  Execution: ["Not run yet", "NOT_STARTED"],
  Verification: ["Not checked", "NOT_CHECKED"],
};

describe("action page: the three states as badges (C12 components)", () => {
  it.each([
    [ORG_A, ACTION_A1],
    [ORG_B, ACTION_B1],
  ])(IN_WORDS, async (org, id) => {
    render(<ActionDetail api={signedIn(org)} id={id} />);
    await screen.findByText("Authorization", { selector: "dt" });
    for (const name of ROWS) {
      const { dd, badge } = row(name);
      expect(badge).not.toBeNull();
      expect(badge?.textContent).toBe(dd.textContent);
      expect([dd.textContent, (dd as HTMLElement).dataset.status]).toEqual(WORDS[name]);
    }
    expect(row("Authorization").badge?.classList.contains("lr-badge--warning")).toBe(true);
    expect(document.querySelector(".lr-badge--success")).toBeNull();
  });

  it.each([
    [[passing], "Verified", "lr-badge--success"],
    [[], /^Outcome unknown \(/, "lr-badge--warning"],
  ])("VERIFIED with %j as evidence reads %s in a %s badge", async (results, text, tone) => {
    const api = signedIn(ORG_A, (real) => ({
      getAction: async (id) => {
        const s = await real.getAction(id);
        return {
          ...s,
          status: {
            ...s.status,
            execution: "SUCCEEDED",
            verification: "VERIFIED",
          },
        };
      },
      getActionReceipt: async (id) => {
        const r = await real.getActionReceipt(id);
        return { ...r, verification: { ...r.verification, results } };
      },
    }));
    render(<ActionDetail api={api} id={ACTION_A1} />);
    await screen.findByText("Verification", { selector: "dt" });
    const { dd, badge } = row("Verification");
    expect(badge?.classList.contains(tone)).toBe(true);
    // The pill carries the state word only; a reason sits outside it (C12 V1: no sideways scroll).
    expect(badge?.textContent).toMatch(/^(Verified|Outcome unknown)$/);
    if (typeof text === "string") expect(dd.textContent).toBe(text);
    else expect(dd.textContent).toMatch(text);
  });
});
