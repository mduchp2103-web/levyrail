import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { SignatureNote, type SignatureVerdict } from "../src/SignatureNote.js";

/**
 * The place of a signed receipt (#278 7667927629 item 2): text and frame only, from the verdict
 * of ADR-018 §6, in the words of ADR-018 §7. Not wired to any data yet. "Signed by Levyrail" says
 * Levyrail recorded the receipt as shown: it never says verified (rule 6) and is never green.
 */
afterEach(cleanup);

const KID_A = "lr-2026-12-a";
const KID_B = "lr-2026-12-b";
const shown = (verdict: SignatureVerdict) => {
  render(<SignatureNote verdict={verdict} />);
  return screen.getByRole("group", { name: "Signature" });
};

describe.each([KID_A, KID_B])("a valid signature, key %s", (kid) => {
  it("says signed by Levyrail with the version and key, and the time as recorded, not signed", () => {
    const note = shown({
      kind: "valid",
      version: 2,
      kid,
      signedAt: "2026-12-13T09:00:00Z",
      retired: false,
    });
    expect(note.textContent).toContain("Signed by Levyrail (version 2)");
    expect(note.textContent).toContain(kid);
    expect(note.textContent).toContain(
      "2026-12-13T09:00:00Z, recorded by Levyrail (not part of the signature)",
    );
    expect(note.textContent).not.toMatch(/key since retired|revoked/);
    expect(note.getAttribute("data-tone")).toBe("neutral");
  });

  it("adds that a retired key was retired, and that an earlier version used a revoked key", () => {
    const note = shown({
      kind: "valid",
      version: 3,
      kid,
      signedAt: "2026-12-13T09:00:00Z",
      retired: true,
      earlierRevoked: true,
    });
    expect(note.textContent).toContain("key since retired");
    expect(note.textContent).toContain("an earlier version's signature used a revoked key");
  });
});

describe("the other verdicts, in the words of ADR-018 §7", () => {
  it.each<[SignatureVerdict, string, string]>([
    [
      { kind: "key_revoked", revokedOn: "2026-12-20" },
      "Signature no longer trusted: Levyrail revoked this key on 2026-12-20",
      "warning",
    ],
    [{ kind: "does_not_check_out" }, "This signature does not check out", "warning"],
    [{ kind: "unsigned", reason: "sandbox" }, "Sandbox actions are not signed", "neutral"],
    [{ kind: "unsigned", reason: "held" }, "Not signed: held for review by Levyrail", "neutral"],
    [
      { kind: "unsigned", reason: "before_signing" },
      "Not signed: issued before receipt signing started",
      "neutral",
    ],
    [{ kind: "unsigned", reason: "not_yet" }, "Not signed yet", "neutral"],
  ])("%j", (verdict, text, tone) => {
    const note = shown(verdict);
    expect(note.textContent).toBe(text);
    expect(note.getAttribute("data-tone")).toBe(tone);
  });
});

describe("never reads as verified, never green", () => {
  const all: SignatureVerdict[] = [
    { kind: "valid", version: 1, kid: KID_A, signedAt: "2026-12-13T09:00:00Z", retired: false },
    { kind: "key_revoked", revokedOn: "2026-12-20" },
    { kind: "does_not_check_out" },
    { kind: "unsigned", reason: "not_yet" },
  ];
  it.each(all)("%j: no 'verified' in its words", (verdict) => {
    expect(shown(verdict).textContent).not.toMatch(/verif/i);
  });

  it("the frame's tones use only named colours, and never --ok: only a VERIFIED is green", () => {
    const css = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "../src/styles.css"),
      "utf8",
    );
    const rules = [...css.matchAll(/\.signature-note[^{]*\{([^}]*)\}/g)].map((m) => m[1] ?? "");
    expect(rules.length).toBeGreaterThan(0);
    const body = rules.join("\n");
    expect(body).not.toContain("--ok");
    // No colour written out: each is one of the palette's names, so none is a green by accident.
    expect(body).not.toMatch(/#[0-9a-f]{3,8}\b|rgb|hsl/i);
    expect(body).toMatch(/var\(--warn\)/);
  });
});
