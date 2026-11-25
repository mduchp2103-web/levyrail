import { describe, expect, it } from "vitest";
import { ProposeActionRequest, normalizeText } from "../../packages/contracts/src/index.ts";

const proposal = {
  workflow_id: "0190f5d2-0000-7000-8000-000000000001",
  expires_at: "2026-11-26T12:00:00Z",
  title: "A draft title",
  content: "Draft content",
};

describe("proposal length after normalization", () => {
  it("accepts equivalent title spellings at the normalized boundary", () => {
    const composed = "é".repeat(500);
    const decomposed = "e\u0301".repeat(500);

    expect(normalizeText(decomposed)).toBe(composed);
    expect(ProposeActionRequest.safeParse({ ...proposal, title: composed }).success).toBe(true);
    expect(ProposeActionRequest.safeParse({ ...proposal, title: decomposed }).success).toBe(true);
  });

  it("rejects a title that remains too long after normalization", () => {
    const title = "e\u0301".repeat(501);

    expect(normalizeText(title)).toHaveLength(501);
    expect(ProposeActionRequest.safeParse({ ...proposal, title }).success).toBe(false);
  });
});
