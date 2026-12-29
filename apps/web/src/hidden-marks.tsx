import type { ReactNode } from "react";

/**
 * Audit R3-3: characters that change how text reads without being seen. The contract refuses
 * the first three groups in a person's text (`HIDING`, packages/contracts/src/api/common.ts);
 * an agent's free text may still carry them, so the screen shows each one instead of applying
 * it. Also the zero-width and direction marks U+200B to U+200F and the Arabic letter mark
 * U+061C, which reorder text without being seen (C7 S1), and the invisible U+2060 to U+2064 and
 * U+FEFF, which hide inside words (C7 N1).
 */
const HIDDEN =
  /[\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff\u{e0000}-\u{e007f}]/gu;

/** `true` when the text holds at least one hidden character. */
export function hasHidden(text: string): boolean {
  HIDDEN.lastIndex = 0;
  const found = HIDDEN.test(text);
  HIDDEN.lastIndex = 0;
  return found;
}

const code = (c: string) =>
  `U+${(c.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}`;

/**
 * The text with each hidden character replaced by a visible marker `⟨U+202E⟩`, which a screen
 * reader names "hidden character U+202E". Display only: the stored text is not changed.
 */
export function Marked({ text }: { text: string }): ReactNode {
  const parts: ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(HIDDEN)) {
    const at = m.index;
    if (at > last) parts.push(text.slice(last, at));
    const u = code(m[0]);
    parts.push(
      <span key={at} className="hidden-mark" role="img" aria-label={`hidden character ${u}`}>
        {`⟨${u}⟩`}
      </span>,
    );
    last = at + m[0].length;
  }
  if (parts.length === 0) return text;
  if (last < text.length) parts.push(text.slice(last));
  return <>{parts}</>;
}

/** Said once above content that holds a marker (words: C9 on R3-3). */
export const HIDDEN_NOTICE =
  "This text holds hidden characters, shown as ⟨U+…⟩. They can change how it reads: check it before you approve.";
