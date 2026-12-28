import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { type Draft, ResolveUnknown } from "../src/ResolveUnknown.js";

/**
 * C7's nit on #2664: while the page sends, the settle dialog's own buttons are disabled too, so
 * the state is held by the form and not only by the page's early return. The dialog is shown,
 * then the page turns busy; Confirm and Go back can no longer be pressed. Two drafts, as from two
 * orgs' actions.
 */
afterEach(cleanup);

function Harness({ note, busy }: { note: string; busy: boolean }) {
  const [draft, setDraft] = useState<Draft>({ resolution: "confirmed_not_written", note });
  return (
    <ResolveUnknown draft={draft} onDraft={setDraft} onConfirm={() => undefined} busy={busy} />
  );
}

describe("the settle dialog while the page is busy", () => {
  it.each(["Org A: checked the site by hand.", "Org B: the post is not there."])("%s", (note) => {
    const { rerender } = render(<Harness note={note} busy={false} />);
    fireEvent.click(screen.getByRole("button", { name: "Review" }));
    const confirm = screen.getByRole<HTMLButtonElement>("button", { name: "Confirm: record it" });
    expect(confirm.disabled).toBe(false);
    rerender(<Harness note={note} busy={true} />);
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: "Confirm: record it" }).disabled,
    ).toBe(true);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Go back" }).disabled).toBe(true);
  });
});
