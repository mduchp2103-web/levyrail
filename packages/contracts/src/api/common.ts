import { z } from "zod";
import { normalizeText } from "../cms-snapshot.js";

/** Primitives shared by the public schemas (docs/api-spec-v1.md §1.5). */
export const Uuid = z.uuid();
export const Rfc3339 = z.iso.datetime({ offset: true });
export const Hash = z.string().regex(/^[0-9a-f]{64}$/);
export const Currency = z.string().regex(/^[A-Z]{3}$/);

/**
 * An amount that cannot be negative, in micro-units, always a string (CLAUDE.md rule 1). Canonical:
 * no sign, no leading zero, at most 30 digits, so one amount has one spelling and one fingerprint.
 */
export const NonNegativeMicros = z.string().regex(/^(0|[1-9][0-9]{0,29})$/);
/** Signed, for the one field that can be negative: an overdrawn `available_micros`. */
export const SignedMicros = z.string().regex(/^(0|-?[1-9][0-9]{0,29})$/);

export const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Text a person reads: 1 to `max` characters counted after NFC (spec §1.5), no control character
 * except a line feed or a tab (a NUL would be a database 500), and at least one visible character
 * (not only spaces or invisible format characters).
 */
export const freeText = (max: number) =>
  z.string().refine(
    (s) => {
      const text = normalizeText(s);
      const length = Array.from(text).length;
      return (
        length >= 1 &&
        length <= max &&
        !/\p{Cc}/u.test(text.replace(/[\n\t]/g, "")) &&
        /[^\s\p{Cf}]/u.test(text)
      );
    },
    { message: `1 to ${String(max)} readable characters after NFC, no control character` },
  );
