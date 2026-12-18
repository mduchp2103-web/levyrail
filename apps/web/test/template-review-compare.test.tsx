// The template review shows the new policy and the current one as two cards side by side (C12's
// N1 on #1541), so the change reads as a comparison. No tenant data: the org comes from the
// session on every call (rule 2); two versions of the current policy are read, one per case.
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { PolicyVersion } from "../src/policy.js";
import type { PolicyPreview } from "../src/policy-preview.js";
import type { PolicyText } from "../src/policy-save.js";
import { TemplateReview } from "../src/TemplateReview.js";

afterEach(cleanup);

const WP = {
  template: {
    id: "wordpress-ask-first.v1",
    current: true,
    title: "For WordPress posts",
    params: ["hosts"],
  },
  params: { hosts: ["blog-a.example.com"] },
  document: {
    schema: "levyrail.policy.v1",
    default: "DENY",
    rules: [{ id: "tpl-wp-ask", effect: "REQUIRE_APPROVAL", when: { action_type: ["cms.*"] } }],
  },
} as const;
const v = (version: number): PolicyVersion => ({
  version,
  document_hash: "0".repeat(64),
  created_at: "2026-12-16T10:00:00Z",
  document: { schema: "levyrail.policy.v1", default: "REQUIRE_APPROVAL", rules: [] },
});
const describePolicy = (): PolicyText => ({
  kind: "policy",
  summary: [{ kind: "text", value: "The most restrictive matching rule wins." }],
  rules: [],
  default: [{ kind: "text", value: "Otherwise: the default." }],
});
const PREVIEW: PolicyPreview = { data: [], totals: [], require_approval_net: 0, more: false };

async function shown(current: PolicyVersion) {
  render(
    <TemplateReview
      rendered={WP}
      policy={{ getPolicy: () => Promise.resolve(current) }}
      save={{ putPolicy: () => Promise.reject(new Error("not used")) }}
      preview={{ previewPolicy: () => Promise.resolve(PREVIEW) }}
      describe={describePolicy}
      onBack={() => undefined}
    />,
  );
  await act(() => new Promise<void>((r) => setTimeout(r, 0)));
}

describe("template review: the new policy beside the current one", () => {
  for (const version of [3, 7])
    it(`version ${String(version)}: two cards in one comparison, new first`, async () => {
      await shown(v(version));
      const cards = [...document.querySelectorAll(".template-compare > .lr-card")];
      expect(cards).toHaveLength(2);
      const titles = cards.map((c) => c.querySelector("h3")?.textContent);
      expect(titles).toEqual(["The new policy", `Now: version ${String(version)}`]);
      expect(screen.getByRole("region", { name: "The new policy" })).toBe(cards[0]);
    });
});
