/**
 * The report's branding (docs/api-spec-v1.md §4.12a; F3 spec §3): one row per org, the org of the
 * session. The body never names an org. The page checks what it can before sending, so a person
 * sees the reason at once; the server checks everything again.
 */
import type { ApiClient } from "./api.js";
import type { components, paths } from "./generated/openapi.js";

export type ReportBranding = components["schemas"]["ReportBranding"];
export type SetReportBranding = components["schemas"]["PutReportBrandingRequest"];

export interface BrandingApi {
  /** `null` until the org saves one. */
  getReportBranding(): Promise<ReportBranding | null>;
  /** The whole object; every save replaces the row and is recorded. */
  setReportBranding(body: SetReportBranding): Promise<ReportBranding>;
}

/** A path template that must exist in the OpenAPI document. */
const route = <P extends keyof paths>(path: P): P => path;

export function createBrandingApi(client: ApiClient): BrandingApi {
  return {
    getReportBranding: () =>
      client
        .request<{ branding: ReportBranding | null }>("GET", route("/v1/report/branding"))
        .then((answer) => answer.branding),
    setReportBranding: (body) => client.request("PUT", route("/v1/report/branding"), body),
  };
}

const BIDI = /[\u202A-\u202E\u2066-\u2069]/u;
const TAG = /[\u{E0000}-\u{E007F}]/u;
/** A control character (Unicode Cc) other than a line feed. */
const CONTROL = { test: (text: string) => /\p{Cc}/u.test(text.replace(/\n/g, "")) };
/** Code points, as the server counts (§1.5). */
function length(text: string): number {
  // A surrogate pair is one code point.
  return text.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, "_").length;
}

export interface BrandingForm {
  displayName: string;
  logoUrl: string;
  useAccent: boolean;
  accent: string;
  footer: string;
}

export function formOf(b: ReportBranding | null): BrandingForm {
  return {
    displayName: b?.display_name ?? "",
    logoUrl: b?.logo_url ?? "",
    useAccent: b !== null && b.accent_color !== null,
    accent: b?.accent_color ?? "#1e40af",
    footer: b?.footer_text ?? "",
  };
}

/** The whole PUT body, or the first reason it cannot be sent (§4.12a's rules, checked early). */
export type BrandingField = "name" | "logo" | "accent" | "footer";

export function toBranding(
  form: BrandingForm,
): { body: SetReportBranding } | { error: string; field: BrandingField } {
  const name = form.displayName.normalize("NFC");
  if (name.trim() === "") return { field: "name", error: "Give the name your client should see." };
  if (length(name) > 80) return { field: "name", error: "The name can be at most 80 characters." };
  if (/[\n\r\t]/.test(name) || CONTROL.test(name) || BIDI.test(name) || TAG.test(name))
    return { field: "name", error: "The name must be one line of plain text." };

  let logo: string | null = null;
  const typed = form.logoUrl.trim();
  if (typed !== "") {
    let url: URL;
    try {
      url = new URL(typed);
    } catch {
      return {
        field: "logo",
        error: "The logo must be an https address, such as https://example.com/logo.png.",
      };
    }
    if (url.protocol !== "https:")
      return {
        field: "logo",
        error: "The logo must be an https address, such as https://example.com/logo.png.",
      };
    if (url.username !== "" || url.password !== "" || url.hash !== "" || url.href.includes("#"))
      return {
        field: "logo",
        error: "The logo address cannot hold a user name, a password or a # part.",
      };
    logo = url.href; // the parser's form: lower-case host, punycode, no default port
    if (logo.length > 500)
      return { field: "logo", error: "The logo address can be at most 500 characters." };
  }

  let accent: string | null = null;
  if (form.useAccent) {
    if (!/^#[0-9a-fA-F]{6}$/.test(form.accent))
      return { field: "accent", error: "The accent colour must be written #rrggbb." };
    accent = form.accent.toLowerCase();
  }

  const footer = form.footer.replace(/\r\n/g, "\n").normalize("NFC");
  if (length(footer) > 300)
    return { field: "footer", error: "The footer can be at most 300 characters." };
  if (/[\t\r]/.test(footer) || CONTROL.test(footer) || BIDI.test(footer) || TAG.test(footer))
    return { field: "footer", error: "The footer must be plain text; line breaks are allowed." };

  return {
    body: {
      display_name: name,
      logo_url: logo,
      accent_color: accent,
      footer_text: footer.trim() === "" ? null : footer,
    },
  };
}
