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
const PAGE_URL = new RegExp(`^https://(?:${LABEL}\\.)+${TLD}(?:/(?!/)${PCHAR}*)*$`);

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
/**
 * Control (`Cc`), format (`Cf`), line and paragraph separators (`Zl`, `Zp`), the no-break space,
 * default-ignorable characters and the blank Braille pattern, when written as escapes in the path.
 */
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u00a0\u2800]/u;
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
 * The page to read (§2.3): `https` on the default port, a host name, no user, password,
 * port, query or fragment, and a path that a server cannot read as another one (spec §4.5).
 */
export const PublicCheckUrl = z
  .string()
  .max(2048)
  .regex(PAGE_URL, "an https address with a host name, a plain path and nothing after it")
  .refine((u) => !/\/\.{1,2}(?:\/|$)/.test(u), { message: "no dot segment in the path" })
  .refine(utf8Escapes, { message: "every escape in the path is valid UTF-8" })
  .refine(publicHost, { message: "a host of at most 253 characters under a public top-level name" })
  .refine(pathIsVisible, { message: "no escaped control or format character" });

/** Folding of §2.3: NFC, then every run of white space is one space, trimmed. */
export const foldText = (s: string): string => s.normalize("NFC").replace(/\s+/gu, " ").trim();

/**
 * What a reader cannot see: a control character other than tab, line feed and carriage return
 * (`Cc`), a format character (`Cf`: zero-width, bidi, soft hyphen), a lone surrogate (`Cs`), and the
 * default-ignorable characters (variation selectors, the grapheme joiner, the Hangul fillers that
 * `common.ts` also discounts) and the blank Braille pattern.
 */
const UNSEEN = /[\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\u2800]/u;
const hasUnseen = (s: string): boolean =>
  UNSEEN.test(s) || /\p{Cc}/u.test(s.replace(/[\t\n\r]/g, ""));

/**
 * 20 to 500 characters after folding, none of them unseen (§2.3). The raw cap of 2000 bounds the
 * work before folding; a text that needs more white space than that to fold to 500 is refused.
 */
export const PublicCheckText = z
  .string()
  .max(2000)
  .refine((s) => !hasUnseen(s), { message: "no control, format or filler character" })
  .refine(
    (s) => {
      const n = Array.from(foldText(s)).length;
      return n >= 20 && n <= 500;
    },
    { message: "20 to 500 characters after folding" },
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

/** Why a check is `UNVERIFIABLE` (§2.4): a closed list, from the read as built (C16). */
export const UNVERIFIABLE_CHECK_CODES = [
  "http_status",
  "timeout",
  "too_large",
  "transport",
  "blocked_host",
  "blocked_address",
  "address_refused",
  "redirect_limit",
  "compressed",
  "content_type",
  "charset",
  "page_unreadable",
  "body_end_unknown",
  "page_needs_script",
  "text_in_address",
  "differs_in_form",
  "not_in_page_text",
  "read_interrupted",
  "switched_off",
] as const;
export const PublicCheckVerdict = Verdict.extract([
  "VERIFIED",
  "MISMATCH",
  "NOT_FOUND",
  "UNVERIFIABLE",
]);
const CheckCode = z.enum(["text", "page_not_found", ...UNVERIFIABLE_CHECK_CODES]);
const UNVERIFIABLE_SET: ReadonlySet<string> = new Set(UNVERIFIABLE_CHECK_CODES);

/** The code each verdict carries: none while reading or for `VERIFIED`. */
const codeFits = (r: { state: string; verdict: string | null; code: string | null }): boolean => {
  if (r.state === "reading") return r.verdict === null && r.code === null;
  switch (r.verdict) {
    case "VERIFIED":
      return r.code === null;
    case "MISMATCH":
      return r.code === "text";
    case "NOT_FOUND":
      return r.code === "page_not_found";
    case "UNVERIFIABLE":
      return r.code !== null && UNVERIFIABLE_SET.has(r.code);
    default:
      return false;
  }
};

const resultShape = {
  verification_id: Uuid,
  public_id: PublicId,
  state: z.enum(["reading", "done"]),
  verdict: PublicCheckVerdict.nullable(),
  code: CheckCode.nullable(),
  retention_until: OutRfc3339,
};
const FITS = { message: "a verdict and its code exactly when done", path: ["code"] };

/**
 * The answer of `POST /public/checks` (§2.6): `201` when done, `202` while reading.
 * `verification_id` is what the offline verifier needs (`verifyVerificationReceipt`). `salt` and
 * `check_secret` are shown here once and never again: only a hash of the secret is kept, and the
 * salt not at all.
 */
export const PublicCheckResponse = z
  .object({ ...resultShape, salt: Secret32, check_secret: Secret32 })
  .strict()
  .refine(codeFits, FITS);
export type PublicCheckResponse = z.infer<typeof PublicCheckResponse>;

/**
 * The asker's read, `POST /public/checks/{public_id}/result` (§2.6): the same state, verdict and
 * code, for every verdict, never the salt or the secret. Anyone without the secret gets the same
 * `404` as for a check that is not public, withdrawn or never made.
 */
export const PublicCheckResult = z.object(resultShape).strict().refine(codeFits, FITS);
export type PublicCheckResult = z.infer<typeof PublicCheckResult>;

/**
 * The body of the asker's read and of the withdrawal (`POST /public/checks/{public_id}/withdrawal`):
 * the secret given once, in the body, never in the address.
 */
export const PublicCheckSecretRequest = z.object({ check_secret: Secret32 }).strict();
export type PublicCheckSecretRequest = z.infer<typeof PublicCheckSecretRequest>;

/**
 * `expected_sha256` of a check (§2.5): HMAC-SHA256 keyed by the 32 salt bytes over the UTF-8 of the
 * folded text, lower-case hex. The route computes it before the row is written; the builder only
 * copies the column. Without the salt, a short text cannot be found again from the receipt.
 */
export const publicCheckExpectedSha256 = (salt: string, contains: string): string =>
  createHmac("sha256", Buffer.from(Secret32.parse(salt), "base64url"))
    .update(foldText(contains), "utf8")
    .digest("hex");

/**
 * `POST /v1/public-checks` (ADR-038 §8 A1 (proposed)): the same check, asked with an agent key in
 * place of Turnstile. Closed: no `turnstile_token`, and no field names a tenant (hard rule 2), so
 * the key alone says who asks. `planned` until its route is served.
 */
export const AgentPublicCheckRequest = z
  .object({ url: PublicCheckUrl, contains: PublicCheckText })
  .strict();
export type AgentPublicCheckRequest = z.infer<typeof AgentPublicCheckRequest>;

/** The public page's address exactly when the check is done and `VERIFIED`. */
const pageFits = (r: { state: string; verdict: string | null; page_url: string | null }) =>
  (r.page_url !== null) === (r.state === "done" && r.verdict === "VERIFIED");

/**
 * The answer of `POST /v1/public-checks` and `GET /v1/public-checks/{public_id}` (ADR-038 §8 A1
 * (proposed)): §2.6's result and `page_url`. Never the salt or the secret: they would end in a
 * model's transcript, so a check asked this way cannot be withdrawn by its asker and ends by
 * itself after 90 days (§2.6). `planned` until its routes are served.
 */
export const AgentPublicCheckResult = z
  .object({ ...resultShape, page_url: z.url().nullable() })
  .strict()
  .refine(codeFits, FITS)
  .refine(pageFits, { message: "a page exactly when done and VERIFIED", path: ["page_url"] });
export type AgentPublicCheckResult = z.infer<typeof AgentPublicCheckResult>;
