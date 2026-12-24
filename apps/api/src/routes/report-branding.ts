// The branding of the white-label report (docs/api-spec-v1.md §4.12a; docs/debut/f3-whitelabel-report-spec.md
// §3): two session routes of a person of the org, one row per org. The org and the user come from
// the session, never from the request (hard rule 2); an agent key is `403 wrong_principal_kind`.
// `PUT` replaces the whole row and appends one `report.branding_set` event in one transaction
// (hard rule 3): that is the store's job, the route only normalises and hands over. The logo is
// never fetched here: the page shows it in an `<img>`.
import { normalizeText } from "@levyrail/contracts";
import {
  PutReportBrandingRequest,
  ReportBranding,
  ReportBrandingResponse,
} from "@levyrail/contracts/api";
import type { Hono } from "hono";
import type { Env } from "../auth.js";
import { requireRole } from "../auth/member-role.js";
import type { ApiDeps } from "../deps.js";
import { problemResponse } from "../problems.js";
import { checkBody, readBounded } from "./actions.js";
import { signedInPerson } from "./person-session.js";

/** The body is closed and small: four fields, 80 + 500 + 7 + 300 characters at most (api-spec §4.12a). */
const MAX_BODY = 8 * 1024;

/** The stored row, as the store hands it back. */
export interface StoredBranding {
  readonly displayName: string;
  readonly logoUrl: string | null;
  readonly accentColor: string | null;
  readonly footerText: string | null;
  readonly updatedAt: Date;
}

/** What the route asks the store to keep: the four fields, already normalised. */
export type BrandingValue = Omit<StoredBranding, "updatedAt">;

export interface BrandingStore {
  /** The org's row, or `null` before it was ever saved. */
  read(orgId: string): Promise<StoredBranding | null>;
  /**
   * Replace the org's row and append the `report.branding_set` event, in one transaction, even when
   * nothing changed. `userId` is the person who made the change (the event's actor).
   */
  replace(orgId: string, userId: string, value: BrandingValue): Promise<StoredBranding>;
}

function body(b: StoredBranding): ReportBranding {
  const out = ReportBranding.safeParse({
    display_name: b.displayName,
    logo_url: b.logoUrl,
    accent_color: b.accentColor,
    footer_text: b.footerText,
    updated_at: b.updatedAt.toISOString(),
  });
  // The answer must match its contract: a mismatch is an error, never a wrong body.
  if (!out.success) throw new Error("the report branding does not match its contract");
  return out.data;
}

export function registerReportBrandingRoutes(
  app: Hono<Env>,
  deps: ApiDeps,
  store: BrandingStore,
): void {
  app.get("/v1/report/branding", async (c) => {
    const state = await signedInPerson(c, deps, { csrf: false });
    if (state instanceof Response) return state;
    if (Object.keys(c.req.queries()).length > 0)
      return problemResponse(c, "validation_failed", { detail: "unknown query parameter" });
    const row = await store.read(state.session.orgId);
    const out = ReportBrandingResponse.safeParse({ branding: row === null ? null : body(row) });
    if (!out.success) throw new Error("the report branding does not match its contract");
    return c.json(out.data, 200);
  });

  app.put("/v1/report/branding", async (c) => {
    const state = await signedInPerson(c, deps, { csrf: true });
    if (state instanceof Response) return state;
    // ADR-017 §2.2: saving the report branding needs `admin`, read before the body (spec §6.3b).
    const refused = requireRole(c, state.session.role, "admin");
    if (refused !== null) return refused;
    const { orgId, userId } = state.session;

    const tooLarge = () => problemResponse(c, "validation_failed", { detail: "body too large" });
    if (Number(c.req.header("Content-Length") ?? "0") > MAX_BODY) return tooLarge();
    const raw = await readBounded(c.req.raw, MAX_BODY);
    if (raw === null) return tooLarge();
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      return problemResponse(c, "validation_failed", { detail: "body is not JSON" });
    }
    const input = checkBody(PutReportBrandingRequest, json);
    if (input instanceof Response) return input;

    // What is stored is what the page shows: NFC, CRLF → LF (§4.12a). The address and the colour
    // are already in their one form (the contract refuses anything that needs repair).
    const text = (v: string | null): string | null => (v === null ? null : normalizeText(v));
    const saved = await store.replace(orgId, userId, {
      displayName: normalizeText(input.display_name),
      logoUrl: input.logo_url,
      accentColor: input.accent_color,
      footerText: text(input.footer_text),
    });
    return c.json(body(saved), 200);
  });
}
