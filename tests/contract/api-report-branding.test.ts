// docs/api-spec-v1.md §4.12a, docs/debut/f3-whitelabel-report-spec.md §3: the report's branding.
// One row per org; the whole object on PUT; free text by the rules of every customer text, one
// line for the name; the logo an https address already in canonical form; one lower-case colour.
import {
  PutReportBrandingRequest,
  ReportBranding,
  ReportBrandingResponse,
} from "../../packages/contracts/src/api/index.js";
import { describe, expect, it } from "vitest";

const ok = {
  display_name: "Acme Agency",
  logo_url: "https://cdn.acme.example/logo.png",
  accent_color: "#1a2b3c",
  footer_text: "Acme Agency, 1 Main Street\nQuestions: hello@acme.example",
};
const put = (over: object) => PutReportBrandingRequest.safeParse({ ...ok, ...over }).success;

describe("PUT /v1/report/branding body", () => {
  it("accepts the whole object, and null for each optional field", () => {
    expect(PutReportBrandingRequest.safeParse(ok).error?.issues).toBeUndefined();
    expect(put({ logo_url: null, accent_color: null, footer_text: null })).toBe(true);
  });

  it("is closed and whole: an unknown or a missing field is refused, and no org or client is named", () => {
    expect(put({ client_id: "01900000-0000-7000-8000-000000000001" })).toBe(false);
    expect(put({ org_id: "01900000-0000-7000-8000-000000000001" })).toBe(false);
    for (const key of Object.keys(ok)) {
      const body = Object.fromEntries(Object.entries(ok).filter(([k]) => k !== key));
      expect(PutReportBrandingRequest.safeParse(body).success, key).toBe(false);
    }
  });

  it("the name: 1–80 readable characters on one line, after NFC", () => {
    expect(put({ display_name: "a".repeat(80) })).toBe(true);
    expect(put({ display_name: "é".repeat(80) })).toBe(true); // 80 after NFC
    for (const bad of [
      "",
      "   ",
      "a".repeat(81),
      "Acme\nAgency",
      "Acme\r\nAgency",
      "Acme\tAgency",
      "Acme\u0000",
      "Acme ‮ycnegA",
      "Acme\u{e0041}",
      null,
    ])
      expect(put({ display_name: bad }), JSON.stringify(bad)).toBe(false);
  });

  it("the footer: at most 300 characters, line feeds allowed, no tab or hidden text", () => {
    expect(put({ footer_text: "x".repeat(300) })).toBe(true);
    for (const bad of ["x".repeat(301), "a\tb", "a⁦b⁩", "", "​"])
      expect(put({ footer_text: bad }), JSON.stringify(bad)).toBe(false);
  });

  it("the logo: https, canonical, no userinfo or fragment, at most 500 characters", () => {
    expect(put({ logo_url: "https://cdn.acme.example/a/logo.png?v=3" })).toBe(true);
    expect(put({ logo_url: `https://cdn.acme.example/${"a".repeat(475)}` })).toBe(true);
    for (const bad of [
      "http://cdn.acme.example/logo.png",
      "data:image/png;base64,AAAA",
      "javascript:alert(1)",
      "https://user@cdn.acme.example/logo.png",
      "https://@cdn.acme.example/logo.png",
      "https://cdn.acme.example/logo.png#x",
      "https://CDN.acme.example/logo.png",
      "https://cdn.acme.example:443/logo.png",
      "https://cdn.acme.example",
      "https://bücher.example/logo.png",
      `https://cdn.acme.example/${"a".repeat(476)}`,
      "//cdn.acme.example/logo.png",
      "",
    ])
      expect(put({ logo_url: bad }), bad).toBe(false);
  });

  it("the accent: #rrggbb in lower case", () => {
    for (const bad of ["#1A2B3C", "1a2b3c", "#1a2b3", "#1a2b3c4d", "red", "#ggg000", ""])
      expect(put({ accent_color: bad }), bad).toBe(false);
  });
});

describe("GET /v1/report/branding answer", () => {
  const stored = { ...ok, updated_at: "2026-12-09T03:40:00.000Z" };
  it("is the stored row with its time, or null before it was ever saved", () => {
    expect(ReportBrandingResponse.safeParse({ branding: stored }).error?.issues).toBeUndefined();
    expect(ReportBrandingResponse.safeParse({ branding: null }).success).toBe(true);
    expect(ReportBranding.safeParse(stored).success).toBe(true);
  });
  it("is closed: no org, no client, no other field", () => {
    expect(ReportBranding.safeParse({ ...stored, org_id: "x" }).success).toBe(false);
    expect(ReportBrandingResponse.safeParse({ branding: null, more: false }).success).toBe(false);
    expect(ReportBrandingResponse.safeParse({}).success).toBe(false);
  });
});
