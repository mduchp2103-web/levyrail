// F8-9 (should-fix): the edit of a Telegram approval prompt is made once, when the action leaves
// PENDING, and is never made again (0103: one edit per message). For AUTHORIZED it read
// "Approved." for good, with no time, even after the action was cancelled, expired or
// invalidated before it ran. The edited message now says when its status was read, and an
// approved one says that it can still end before it runs and where the current state is.
import { describe, expect, it } from "vitest";
import { renderPromptEdit } from "../src/chat-edit.js";

const AT = new Date("2026-12-28T18:31:07.123Z");

describe("F8-9: the closed prompt says when, and that an approval is not the end", () => {
  it("AUTHORIZED: the time of the read, and that the approval is not the result", () => {
    const m = renderPromptEdit("http.request", "AUTHORIZED", AT);
    expect(m?.text).toContain("Status as of 2026-12-28 18:31 UTC");
    expect(m?.text).toContain("Approved.");
    expect(m?.text).toContain(
      "This is the approval, not the result. Until it runs, it can still be cancelled, expire or be invalidated. The dashboard shows its current state.",
    );
    expect(m?.reply_markup).toEqual({ inline_keyboard: [] });
  });

  it("an ended status gets the time and no such line: nothing follows it", () => {
    for (const status of ["REJECTED", "DENIED", "EXPIRED", "CANCELLED", "INVALIDATED"]) {
      const m = renderPromptEdit("http.request", status, AT);
      expect(m?.text).toContain("Status as of 2026-12-28 18:31 UTC");
      expect(m?.text).not.toContain("not the result");
    }
  });

  it("an unknown status is still not edited", () => {
    expect(renderPromptEdit("http.request", "PENDING", AT)).toBeNull();
  });
});
