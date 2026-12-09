import { z } from "zod";
import { OutRfc3339, freeText } from "./common.js";

/**
 * The branding of the white-label report, `GET` and `PUT /v1/report/branding`
 * (docs/api-spec-v1.md §4.12a; docs/debut/f3-whitelabel-report-spec.md §3). One row per org: the
 * agency's name, an optional logo, one accent colour and a footer. The org comes from the session,
 * never from the body (hard rule 2). The page shows the logo in an `<img>`; the server never
 * fetches it.
 */

/** No tab: the spec allows no control character but a line feed (F3 §3). */
const noTab = (s: string): boolean => !s.includes("\t");
const noLineBreak = (s: string): boolean => !/[\n\r\t]/.test(s);

/** 1–80 readable characters on one line, after NFC (spec §1.5). Also a client's name (ADR-005 §12). */
export const DisplayName = freeText(80).refine(noLineBreak, {
  message: "one line: no line break or tab",
});
/** At most 300 readable characters; a line feed is allowed, a tab is not. */
const FooterText = freeText(300).refine(noTab, { message: "no tab" });

/**
 * An `https` address of at most 500 characters, already in the form the WHATWG parser writes
 * (`href`: host lower-cased, IDN as punycode, default port dropped), with no userinfo and no
 * fragment. A value that needs repair is refused, so what is stored is what the page shows.
 */
const LogoUrl = z
  .string()
  .max(500)
  .refine(
    (s) => {
      let u: URL;
      try {
        u = new URL(s);
      } catch {
        return false;
      }
      return (
        u.protocol === "https:" &&
        u.username === "" &&
        u.password === "" &&
        !s.includes("@") &&
        !s.includes("#") &&
        u.href === s
      );
    },
    {
      message:
        "an https address in its canonical form (lower-case host, no default port), no userinfo or fragment, at most 500 characters",
    },
  );

/** `#rrggbb` in lower case, the one form that is stored. */
const AccentColor = z.string().regex(/^#[0-9a-f]{6}$/);

/** The whole object: `PUT` replaces every field (a field left out is `400 validation_failed`). */
export const PutReportBrandingRequest = z
  .object({
    display_name: DisplayName,
    logo_url: LogoUrl.nullable(),
    accent_color: AccentColor.nullable(),
    footer_text: FooterText.nullable(),
  })
  .strict();
export type PutReportBrandingRequest = z.infer<typeof PutReportBrandingRequest>;

/** The stored row, as the server normalised it (NFC, CRLF → LF). */
export const ReportBranding = z
  .object({
    display_name: DisplayName,
    logo_url: LogoUrl.nullable(),
    accent_color: AccentColor.nullable(),
    footer_text: FooterText.nullable(),
    updated_at: OutRfc3339,
  })
  .strict();
export type ReportBranding = z.infer<typeof ReportBranding>;

/** `GET`: the org's branding, or `null` before it was ever saved (the page then asks for a name). */
export const ReportBrandingResponse = z.object({ branding: ReportBranding.nullable() }).strict();
export type ReportBrandingResponse = z.infer<typeof ReportBrandingResponse>;
