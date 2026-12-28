import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { PackApi } from "../src/evidence-pack.js";
import { PublicFoot } from "../src/PublicFoot.js";
import { VerificationPage } from "../src/VerificationPage.js";
import { readVerification, type VerificationApi } from "../src/verification.js";

/**
 * R7-12i (C12 8145280173, 8136217773): `/v/<id>` opened with "Download evidence pack" above the
 * verdict. It now reads as `/r` does since R7-12d: the title, the verdict, the facts, then one
 * region "Check it yourself" with the pack. Two orgs' verifications. Also C7's nits on #2728: the
 * footer carries the class its phone rule names (N2), and the empty status rule never hides the
 * live region (N3).
 */
afterEach(cleanup);

const ORGS = [
  { verification: "01940000-0000-7000-8000-0000000000a1" },
  { verification: "01940000-0000-7000-8000-0000000000b1" },
] as const;

const api = (id: string): VerificationApi => ({
  getVerification: () =>
    Promise.resolve(
      readVerification(
        {
          verification_id: id,
          state: "done",
          type: "notion.update_page",
          provider: "notion",
          account: null,
          object_id: "1f2e3d4c5b6a",
          since: "2026-12-23T09:00:00.000Z",
          since_by: "caller",
          tier: "lite",
          verdict: "VERIFIED",
          code: null,
          failed: null,
          counts: {},
          matched_by: "reported",
          duplicate_of: null,
          rechecks_of: null,
          external: null,
          cost: { state: "known", amount_micros: "0" },
          signature: "pending",
          created_at: "2026-12-23T11:59:00.000Z",
          decided_at: "2026-12-23T11:59:02.000Z",
        },
        id,
      ),
    ),
});
const pack: PackApi = { downloadPack: () => new Promise(() => undefined) };
const before = (a: Element, b: Element) =>
  (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;

describe.each(ORGS)("R7-12i, /v/$verification: the pack under the facts", ({ verification }) => {
  it("title, verdict, facts, then 'Check it yourself' with the pack", async () => {
    render(
      <VerificationPage api={api(verification)} id={verification} pack={pack} signWaits={[]} />,
    );
    const yourself = await screen.findByRole("region", { name: "Check it yourself" });
    const button = within(yourself).getByRole("button", { name: /Download evidence pack/ });
    expect(button.closest(".lr-page-header-actions")).toBeNull();
    const h1 = screen.getByRole("heading", { level: 1 });
    const verdict = screen.getByText(/^Verified\./);
    const facts = screen.getByText("Since", { selector: "dt" });
    for (const [a, b] of [
      [h1, verdict],
      [verdict, facts],
      [facts, yourself],
    ] as const)
      expect(before(a, b)).toBe(true);
    expect(screen.getAllByRole("button", { name: /Download evidence pack/ })).toHaveLength(1);
  });

  it("without the pack: no region", async () => {
    render(<VerificationPage api={api(verification)} id={verification} signWaits={[]} />);
    await screen.findByText(/^Verified\./);
    expect(screen.queryByRole("region", { name: "Check it yourself" })).toBeNull();
  });
});

describe("C7's nits on #2728", () => {
  const css = (name: string) =>
    readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../src", name), "utf8");

  it("N2: the footer carries the class its phone rule names", () => {
    const { container } = render(<PublicFoot />);
    expect(container.querySelector("footer.public-foot")).not.toBeNull();
  });

  it("N3: the empty status rule never takes the live region out of the tree", () => {
    const rule = /\.evidence-pack-status:empty\s*\{([^}]*)\}/.exec(css("evidence-pack.css"));
    expect(rule?.[1]).toBeDefined();
    expect(rule?.[1]).not.toMatch(/display:\s*none|visibility:\s*hidden/);
  });
});
