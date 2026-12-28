import { createHmac } from "node:crypto";
import { z } from "zod";
import { PublicId } from "./auth.js";
import { OutRfc3339, Uuid } from "./common.js";
import { Verdict } from "./verifications.js";

/**
 * `POST /public/checks` (ADR-038): a check of a public page without an account. Off unless
 * `LEVYRAIL_PUBLIC_CHECK` is exactly `on` (§2.1); off, the route is the generic `404`. No credential,
 * so no field here names an organization, client, agent or user (hard rule 2): the server fixes the
 * scope. `planned` until its route is served.
 */

/** The verifiable type of a check (ADR-038 §2.2); its provider label is `web`. */
export const PUBLIC_CHECK_TYPE = "web.page_contains";

/** A DNS label, lower case. */
const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
/** The last label is a name, never a number, so no IPv4 literal passes; `[` never passes, so no IPv6. */
const TLD = "[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?";
/**
 * One path character: unreserved and sub-delims without `;` (spec §4.5), or an escape that is not
 * `%2e`, `%2f`, `%5c` or `%25`, nor an escaped control character (`%00`–`%1f`, `%7f`).
 */
const ESCAPE = "%(?![01][0-9A-Fa-f]|7[Ff]|2[EeFf5]|5[Cc])[0-9A-Fa-f]{2}";
const PCHAR = `(?:${ESCAPE}|[A-Za-z0-9._~!$&'()*+,=:@-])`;
const PAGE_URL = new RegExp(`^https?://(?:${LABEL}\\.)+${TLD}(?:/(?!/)${PCHAR}*)*$`);

/**
 * Top-level names that are never public (RFC 6761, RFC 6762, RFC 7686, RFC 8375 and common private
 * use). The reader's address check is the real guard (§2.4); this only refuses early.
 */
const SPECIAL_TLDS = new Set([
  "localhost",
  "local",
  "test",
  "invalid",
  "example",
  "internal",
  "onion",
  "arpa",
  "lan",
  "home",
  "corp",
  "intranet",
  "localdomain",
  "private",
  "svc",
]);
const hostOf = (u: string): string => u.slice(u.indexOf("//") + 2).split("/")[0] ?? "";
/** At most 253 characters, and a top-level name that can be public. */
const publicHost = (u: string): boolean => {
  const host = hostOf(u);
  return host.length <= 253 && !SPECIAL_TLDS.has(host.slice(host.lastIndexOf(".") + 1));
};
/** Format (`Cf`) and control (`Cc`) characters, also when written as escapes in the path. */
const INVISIBLE = /[\p{Cc}\p{Cf}]/u;
const pathIsVisible = (u: string): boolean => {
  try {
    return !INVISIBLE.test(decodeURIComponent(u));
  } catch {
    return true; // the UTF-8 refinement refuses it
  }
};

/** Whether every escape decodes as UTF-8 (as the policy evaluator reads a path, L1-2). */
const utf8Escapes = (u: string): boolean => {
  try {
    decodeURIComponent(u);
    return true;
  } catch {
    return false;
  }
};

/**
 * The page to read (§2.3): `https` or `http` on the default port, a host name, no user, password,
 * port, query or fragment, and a path that a server cannot read as another one (spec §4.5).
 */
export const PublicCheckUrl = z
  .string()
  .max(2048)
  .regex(PAGE_URL, "an http or https address with a host name, a plain path and nothing after it")
  .refine((u) => !/\/\.{1,2}(?:\/|$)/.test(u), { message: "no dot segment in the path" })
  .refine(utf8Escapes, { message: "every escape in the path is valid UTF-8" })
  .refine(publicHost, { message: "a host of at most 253 characters under a public top-level name" })
  .refine(pathIsVisible, { message: "no escaped control or format character" });

/** Folding of §2.3: NFC, then every run of white space is one space, trimmed. */
export const foldText = (s: string): string => s.normalize("NFC").replace(/\s+/gu, " ").trim();

/**
 * What a reader cannot see: a control character other than tab, line feed and carriage return
 * (`Cc`), a format character (`Cf`: zero-width, bidi, soft hyphen), a lone surrogate (`Cs`), and the
 * blank fillers that `common.ts` also discounts (Hangul fillers, the blank Braille pattern).
 */
const UNSEEN = /[\p{Cf}\p{Cs}\u115f\u1160\u3164\uffa0\u2800]/u;
const hasUnseen = (s: string): boolean =>
  UNSEEN.test(s) || /\p{Cc}/u.test(s.replace(/[\t\n\r]/g, ""));

/**
 * 8 to 500 characters after folding, none of them unseen (§2.3). The raw cap of 2000 bounds the
 * work before folding; a text that needs more white space than that to fold to 500 is refused.
 */
export const PublicCheckText = z
  .string()
  .max(2000)
  .refine((s) => !hasUnseen(s), { message: "no control, format or filler character" })
  .refine(
    (s) => {
      const n = Array.from(foldText(s)).length;
      return n >= 8 && n <= 500;
    },
    { message: "8 to 500 characters after folding" },
  );

/** The request body (§2.3): closed. The route caps the raw body at 4 KiB. */
export const PublicCheckRequest = z
  .object({
    url: PublicCheckUrl,
    contains: PublicCheckText,
    turnstile_token: z.string().min(1).max(2048),
  })
  .strict();
export type PublicCheckRequest = z.infer<typeof PublicCheckRequest>;

/** 32 bytes in base64url, unpadded: 43 characters, the last of `A`, `E`, `I` … `w` (4 bits used). */
export const Secret32 = z.string().regex(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/);

/**
 * The answer (§2.6): `201`, once, with the verdict. The read ends within 10 seconds or is
 * `UNVERIFIABLE`, so there is no `202`. `verification_id` is what the offline verifier needs
 * (`verifyVerificationReceipt`). `salt` and `withdraw_secret` are shown once and never again: only a
 * hash of the secret is kept, and the salt not at all.
 */
export const PublicCheckResponse = z
  .object({
    verification_id: Uuid,
    public_id: PublicId,
    verdict: Verdict.extract(["VERIFIED", "MISMATCH", "UNVERIFIABLE"]),
    salt: Secret32,
    withdraw_secret: Secret32,
    retention_until: OutRfc3339,
  })
  .strict();
export type PublicCheckResponse = z.infer<typeof PublicCheckResponse>;

/**
 * `expected_sha256` of a check (§2.5): HMAC-SHA256 keyed by the 32 salt bytes over the UTF-8 of the
 * folded text, lower-case hex. The route computes it before the row is written; the builder only
 * copies the column. Without the salt, a short text cannot be found again from the receipt.
 */
export const publicCheckExpectedSha256 = (salt: string, contains: string): string =>
  createHmac("sha256", Buffer.from(Secret32.parse(salt), "base64url"))
    .update(foldText(contains), "utf8")
    .digest("hex");

/** `POST /public/checks/{public_id}/withdrawal` (§2.6): the secret given once. */
export const PublicCheckWithdrawalRequest = z.object({ withdraw_secret: Secret32 }).strict();
export type PublicCheckWithdrawalRequest = z.infer<typeof PublicCheckWithdrawalRequest>;
