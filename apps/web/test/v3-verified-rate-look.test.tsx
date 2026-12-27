// Verified rate, second pass (web-v3, coordinator 8113982825 item 3): one sentence up front, the
// rest word for word behind a closed summary, "This is not a guarantee…" in view; each row draws
// the served rate as a small bar beside its words, and none where the rate is not served. The
// cell's text is the rate line alone. Two tenants (rule 16).
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { VerifiedRate } from "../src/VerifiedRate.js";
import type { AgentRate, VerifiedRates } from "../src/verified-rate.js";

afterEach(cleanup);

const NOW = new Date("2026-12-16T10:00:00.000Z");
const WINDOW = { since: "2026-11-16T10:00:00Z", until: "2026-12-16T10:00:00Z" };
const agent = (id: string, name: string, over: Partial<AgentRate>): AgentRate => ({
  agent_id: id,
  agent_name: name,
  proposed: 10,
  denied_by_policy: 0,
  rejected: 0,
  invalidated: 0,
  lapsed: 0,
  pending: 0,
  execution_failed: 0,
  unknown: 2,
  verification_failed: 0,
  verified: 6,
  not_checked: 0,
  sandbox: 0,
  finished: 8,
  verified_rate_bp: 7_500,
  ...over,
});
const ORGS: [string, VerifiedRates][] = [
  [
    "a",
    {
      window: WINDOW,
      agents: [
        agent("01900000-0000-7000-8000-0000000000a1", "Agent A", {}),
        agent("01900000-0000-7000-8000-0000000000a2", "New agent A", {
          verified: 1,
          finished: 1,
          unknown: 0,
          verified_rate_bp: null,
        }),
      ],
    },
  ],
  [
    "b",
    {
      window: WINDOW,
      agents: [
        agent("01900000-0000-7000-8000-0000000000b1", "Agent B", {}),
        agent("01900000-0000-7000-8000-0000000000b2", "New agent B", {
          verified: 1,
          finished: 1,
          unknown: 0,
          verified_rate_bp: null,
        }),
      ],
    },
  ],
];
const settle = () => act(() => new Promise<void>((r) => setTimeout(r, 0)));

describe.each(ORGS)("the verified rate page (org %s)", (org, rates) => {
  it("draws the served rate beside its words, and nothing where none is served", async () => {
    render(<VerifiedRate api={{ verifiedRates: () => Promise.resolve(rates) }} now={() => NOW} />);
    await settle();
    const line = screen.getByText("6 of 8 finished actions verified · last 30 days");
    const cell = line.closest("td");
    expect(cell?.textContent).toBe("6 of 8 finished actions verified · last 30 days");
    const fill = cell?.querySelector<HTMLElement>(".vr-rate-bar > span");
    expect(cell?.querySelector(".vr-rate-bar")?.getAttribute("aria-hidden")).toBe("true");
    expect(fill?.style.width).toBe("75%");
    const fresh = screen.getByText(`New agent ${org.toUpperCase()}`).closest("tr");
    expect(fresh?.querySelector(".vr-rate-bar")).toBeNull();
  });

  it("leads with one sentence; the rest is behind a closed summary; the disclaimer stays in view", async () => {
    render(<VerifiedRate api={{ verifiedRates: () => Promise.resolve(rates) }} now={() => NOW} />);
    await settle();
    expect(document.querySelector(".v3-lead")?.textContent.trim()).toBe(
      "For each agent: how many of its finished actions an independent read confirmed.",
    );
    const more = document.querySelector("details.v3-more");
    expect(more?.hasAttribute("open")).toBe(false);
    expect(more?.querySelector("summary")?.textContent).toBe("How the rate is counted");
    expect(more?.textContent).toContain("Not checked and unknown outcomes count as not verified.");
    const disclaimer = screen.getByText(
      "This is not a guarantee, a certification or a compliance claim.",
    );
    expect(disclaimer.closest("details")).toBeNull();
  });
});
