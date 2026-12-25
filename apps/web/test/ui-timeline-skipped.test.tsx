// A step that will not happen because it was never asked for (C12 8072876150): its own state,
// "skipped", with a dash in the pending circle, a muted label, and "Not asked for" for a screen
// reader, so it never reads as "not yet".
import { cleanup, render, screen } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { Timeline } from "../src/ui/Timeline.js";

afterEach(cleanup);

it("a skipped step says so, draws a dash and is never read as not yet", () => {
  render(
    <Timeline
      label="Steps"
      steps={[
        { id: "a", label: "Proposed", state: "done" },
        { id: "b", label: "Read-back check", state: "skipped", detail: "No check was asked for" },
      ]}
    />,
  );
  const step = screen.getByText("Read-back check").closest("li");
  expect(step?.getAttribute("data-state")).toBe("skipped");
  expect(step?.textContent).toContain("Not asked for: ");
  expect(step?.textContent).not.toContain("Not yet");
  expect(step?.querySelector('svg path[d="M6.5 10h7"]')).not.toBeNull();
  const css = readFileSync(join(import.meta.dirname, "..", "src", "ui", "timeline.css"), "utf8");
  expect(css).toMatch(/\[data-state="skipped"\] \.lr-timeline-marker/);
  expect(css).toMatch(/\[data-state="skipped"\] \.lr-timeline-label/);
});
