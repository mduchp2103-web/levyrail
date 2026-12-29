import { z } from "zod";

// An e-mail address as a request sends it (spec §6.2). Its own module so that `confirmations.ts`
// and `auth.ts` can both use it without importing each other; `auth.ts` re-exports it.

/**
 * The address as the server keeps it (ADR-005 §2.1, §7.3): NFC, trimmed, lower case and NFC again
 * (lower-casing can leave a letter and its accent uncomposed), one `@`, at most 254 bytes of
 * UTF-8 counted after that. The server uses this function, not a copy of it, so the document and
 * the route cannot drift apart; `null` is an address no account can have.
 */
export const normalizeEmail = (raw: string): string | null => {
  // NFC makes at most four characters into one, so a longer text is over 254 bytes after it: the
  // same answer without the work (8 leaves room, as in `freeText`).
  if (raw.trim().length > 254 * 8) return null;
  const email = raw.normalize("NFC").trim().toLowerCase().normalize("NFC");
  if (new TextEncoder().encode(email).length > 254) return null;
  // No whitespace, control or invisible format character anywhere.
  if (/[\s\p{Cc}\p{Cf}]/u.test(email)) return null;
  const at = email.indexOf("@");
  return at <= 0 || at !== email.lastIndexOf("@") || at === email.length - 1 ? null : email;
};
/** A request may send the address as typed; the server normalises it. */
export const EmailIn = z
  .string()
  .refine((s) => normalizeEmail(s) !== null, {
    message: "an address with one @, no blank or control character, at most 254 bytes",
  })
  .meta({
    description:
      "An address with one `@`, no blank or control character, at most 254 bytes of UTF-8 after the server normalises it (NFC, trimmed, lower case; spec §6.2).",
  });
