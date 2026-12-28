/** The least and the most a stranger's expected text may hold; a shorter one stands on any page. */
export const MIN_EXPECTED_CHARACTERS = 20; // without white space
export const MAX_EXPECTED_LENGTH = 1_000;

/**
 * The form in which a page's text and an expected text are compared: Unicode NFC, without the marks
 * that only say where a word may break, each run of white space one space. Nothing else is changed.
 */
export const pageText = (text: string) =>
  text
    .normalize("NFC")
    .replace(/[\u00ad\u200b\u2060\ufeff]/g, "")
    .replace(/\s+/g, " ")
    .trim();

/** Why a text cannot be asked for, or null. The same rule for the form's route and for the reader. */
export function expectedTextProblem(
  expected: string,
): "expected_too_short" | "expected_too_long" | null {
  if (expected.length > MAX_EXPECTED_LENGTH) return "expected_too_long";
  return Array.from(pageText(expected).replaceAll(" ", "")).length < MIN_EXPECTED_CHARACTERS
    ? "expected_too_short"
    : null;
}
