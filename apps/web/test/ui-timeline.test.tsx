import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Timeline, type TimelineStep } from "../src/ui/Timeline.js";

afterEach(cleanup);

const NOW = Date.parse("2026-12-18T09:00:00Z");
const STEPS: TimelineStep[] = [
  { id: "proposed", label: "Proposed", state: "done", at: "2026-12-18T08:00:00Z" },
  {
    id: "policy",
    label: "Policy",
    state: "done",
    at: "2026-12-18T08:00:01Z",
    detail: "Ask a person",
  },
  {
    id: "approved",
    label: "Approved",
    state: "done",
    at: "2026-12-18T08:10:00Z",
    detail: "by Ana",
  },
  { id: "executed", label: "Executed", state: "current", at: "2026-12-18T08:10:05Z" },
  { id: "read", label: "Read back", state: "pending" },
];

describe("Timeline", () => {
  it("an ordered, named list: one item per step, in order", () => {
    render(<Timeline label="What happened" steps={STEPS} now={NOW} />);
    const list = screen.getByRole("list", { name: "What happened" });
    expect(list.tagName).toBe("OL");
    const items = within(list).getAllByRole("listitem");
    expect(items.map((i) => i.dataset.step)).toEqual([
      "proposed",
      "policy",
      "approved",
      "executed",
      "read",
    ]);
  });

  it("each step's state is said in words, not by colour or shape alone", () => {
    render(<Timeline label="What happened" steps={STEPS} now={NOW} />);
    const items = screen.getAllByRole("listitem");
    expect(items[0]?.textContent).toContain("Done:");
    expect(items[3]?.textContent).toContain("In progress:");
    expect(items[4]?.textContent).toContain("Not yet:");
    expect(items.map((i) => i.dataset.state)).toEqual([
      "done",
      "done",
      "done",
      "current",
      "pending",
    ]);
  });

  it("the current step is aria-current=step; no other step is", () => {
    render(<Timeline label="What happened" steps={STEPS} now={NOW} />);
    const current = screen.getAllByRole("listitem").filter((i) => i.getAttribute("aria-current"));
    expect(current.map((i) => [i.dataset.step, i.getAttribute("aria-current")])).toEqual([
      ["executed", "step"],
    ]);
  });

  it("a step's time is a ui/Time; a step with no time shows none, never a made-up one", () => {
    render(<Timeline label="What happened" steps={STEPS} now={NOW} />);
    const items = screen.getAllByRole("listitem");
    const t = items[0]?.querySelector("time");
    expect(t?.getAttribute("dateTime")).toBe("2026-12-18T08:00:00Z");
    expect(t?.className).toContain("lr-time");
    expect(items[4]?.querySelector("time")).toBeNull();
  });

  it("detail and evidence slots render under the step", () => {
    render(
      <Timeline
        label="What happened"
        now={NOW}
        steps={[
          {
            id: "read",
            label: "Read back",
            state: "done",
            at: "2026-12-18T08:11:00Z",
            detail: "Post found at its address",
            evidence: <a href="#evidence">Evidence</a>,
          },
        ]}
      />,
    );
    const item = screen.getByRole("listitem");
    expect(item.textContent).toContain("Post found at its address");
    expect(within(item).getByRole("link", { name: "Evidence" }).getAttribute("href")).toBe(
      "#evidence",
    );
  });

  it("failed and unknown are their own states, with their own words", () => {
    render(
      <Timeline
        label="What happened"
        now={NOW}
        steps={[
          { id: "executed", label: "Executed", state: "failed", at: "2026-12-18T08:10:05Z" },
          { id: "read", label: "Read back", state: "unknown" },
        ]}
      />,
    );
    const [failed, unknown] = screen.getAllByRole("listitem");
    expect(failed?.textContent).toContain("Failed:");
    expect(unknown?.textContent).toContain("Unknown:");
    expect(failed?.dataset.state).toBe("failed");
    expect(unknown?.dataset.state).toBe("unknown");
  });
});
