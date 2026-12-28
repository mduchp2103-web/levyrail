import { z } from "zod";
import { normalizeText, tooManyMarks } from "../cms-snapshot.js";

/** Primitives shared by the public schemas (docs/api-spec-v1.md §1.5). */
export const Uuid = z.uuid();
/** A time in a request: RFC 3339, an offset allowed. */
export const Rfc3339 = z.iso.datetime({ offset: true });
/** A time in an answer: UTC (`Z`) only, so the rule of spec §1.5 can be checked. */
export const OutRfc3339 = z.iso.datetime();
export const Hash = z.string().regex(/^[0-9a-f]{64}$/);
export const Currency = z.string().regex(/^[A-Z]{3}$/);

/**
 * An amount that cannot be negative, in micro-units, always a string (CLAUDE.md rule 1). Canonical:
 * no sign, no leading zero, at most 30 digits, so one amount has one spelling and one fingerprint.
 */
export const NonNegativeMicros = z.string().regex(/^(0|[1-9][0-9]{0,29})$/);
/** The largest amount a request may carry: what the core accepts (a signed 64-bit integer). */
const MAX_REQUEST_MICROS = 9223372036854775807n;
/**
 * A money amount in a *request* that the core takes as a number: the canonical form of
 * `NonNegativeMicros` and at most 2^63 − 1 (`checkedEstimate` of actions-core), so a client is told
 * `400 validation_failed` and never an error of the core with another code. The thresholds of a
 * policy keep the 30 digits of `NonNegativeMicros`: the evaluator compares them as BigInt. The
 * document shows the 30-digit pattern; the bound is in the description (a refinement has no
 * JSON Schema spelling).
 */
// (the refinement also runs on a string the pattern refused, so it reads only digits)
export const RequestMicros = NonNegativeMicros.refine(
  (s) => !/^[0-9]+$/.test(s) || BigInt(s) <= MAX_REQUEST_MICROS,
  {
    message: "at most 9223372036854775807",
  },
).meta({
  description:
    "Whole micro-units as a canonical decimal string, at most 9223372036854775807 (a signed 64-bit integer).",
});
/**
 * The same canonical form in an answer. The server's own amounts have no digit bound (the
 * database columns are unbounded `numeric`), so an answer must not be refused for its length.
 */
export const OutMicros = z.string().regex(/^(0|[1-9][0-9]*)$/);
/** Signed, for the one field that can be negative: an overdrawn `available_micros`. */
export const OutSignedMicros = z.string().regex(/^(0|-?[1-9][0-9]*)$/);

/** An id a provider gives its own requests: lower-case, at most 63 characters. */
export const ProviderId = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,62}$/);
/** 1–255 printable ASCII characters, no space: the form of an id, so it never needs NFC. */
export const AsciiId = z.string().regex(/^[\x21-\x7E]{1,255}$/);

export const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Characters that render as nothing and are letters or symbols only to Unicode. */
const FILLERS = /[\u115f\u1160\u3164\uffa0\u2800]/g;
/**
 * Bidirectional overrides and isolates (a note can display the opposite of what is stored) and
 * the invisible tag block (a known way to hide text from a reader).
 */
const HIDING = /[\u202a-\u202e\u2066-\u2069\u{e0000}-\u{e007f}]/u;

/**
 * Text a person reads: at most `max` characters counted after NFC and LF (spec §1.5); well-formed
 * Unicode (an unpaired surrogate cannot be stored); no control character except a line feed or a
 * tab (a NUL would be a database 500); and at least one letter, digit, punctuation mark or symbol,
 * so spaces, invisible format characters, combining marks and fillers alone are blank; and no
 * bidirectional override or tag character, so what a reader sees is what is stored.
 *
 * It validates the normalised form and returns the text as received, like the existing
 * `normalizedLength` of action-api.ts: the route normalises with `normalizeText` before it stores
 * or hashes the text (spec §4.6, §4.7).
 */
export const freeText = (max: number) =>
  z
    .string()
    .refine(
      (s) => {
        // A raw bound first, before anything normalises: NFC of a 10 MB string takes ~150 ms. NFC
        // composes at most four UTF-16 units into one (U+1F82 is alpha with three combining marks,
        // checked over every code point) and a character is never fewer than one, so nothing that
        // fits `max` after NFC is longer than 4 x `max` before it; 8 leaves room. Do not lower the
        // factor below 4 (free-text.test.ts). Not a `maxLength` of the document: a limit cannot be
        // added after the freeze.
        if (s.length > max * 8) return false;
        if (/\p{Cs}/u.test(s) || HIDING.test(s)) return false;
        // NFC joins at most three marks to a letter, so with a longer run the text is over `max`
        // after it: the same answer without the work. Stored text is read by this rule too, so it
        // takes exactly what it took.
        if (tooManyMarks(s, max + 3)) return false;
        const text = normalizeText(s);
        return (
          Array.from(text).length <= max &&
          !/\p{Cc}/u.test(text.replace(/[\n\t]/g, "")) &&
          /[\p{L}\p{N}\p{P}\p{S}]/u.test(text.replace(FILLERS, ""))
        );
      },
      { message: `at most ${String(max)} readable characters after NFC, no control character` },
    )
    // In the OpenAPI document as a sentence, not as `maxLength`: the count is made after NFC and LF
    // normalisation, which a JSON Schema cannot say, and a limit cannot be added after the freeze.
    .meta({
      description: `At most ${String(max)} characters, counted as code points after Unicode NFC and LF normalisation (spec §1.5); no control character except a line feed or a tab.`,
    });
