import { z } from "zod";
import { PublicId } from "./auth.js";
import { OutRfc3339 } from "./common.js";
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
  .refine(utf8Escapes, { message: "every escape in the path is valid UTF-8" });

/** Folding of §2.3: NFC, then every run of white space is one space, trimmed. */
export const foldText = (s: string): string => s.normalize("NFC").replace(/\s+/gu, " ").trim();

/** A control character other than tab, line feed and carriage return (C0, DEL and C1). */
// eslint-disable-next-line no-control-regex -- the class names the control characters it refuses
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u;

/** 8 to 500 characters after folding, no control character (§2.3). */
export const PublicCheckText = z
  .string()
  .max(2000)
  .refine((s) => !CONTROL.test(s), {
    message: "no control character",
  })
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
 * The answer (§2.6), `201` with a verdict or `202` while reading. `salt` and `withdraw_secret` are
 * shown once and never again: only a hash of the secret is kept, and the salt not at all.
 */
export const PublicCheckResponse = z
  .object({
    public_id: PublicId,
    state: z.enum(["reading", "done"]),
    verdict: Verdict.extract(["VERIFIED", "MISMATCH", "UNVERIFIABLE"]).nullable(),
    salt: Secret32,
    withdraw_secret: Secret32,
    retention_until: OutRfc3339,
  })
  .strict()
  .refine((r) => (r.state === "done") === (r.verdict !== null), {
    message: "a verdict exactly when done",
    path: ["verdict"],
  });
export type PublicCheckResponse = z.infer<typeof PublicCheckResponse>;

/** `POST /public/checks/{public_id}/withdrawal` (§2.6): the secret given once. */
export const PublicCheckWithdrawalRequest = z.object({ withdraw_secret: Secret32 }).strict();
export type PublicCheckWithdrawalRequest = z.infer<typeof PublicCheckWithdrawalRequest>;
