import { sql } from "drizzle-orm";
import type { Db } from "./db.js";
import { reportBranding } from "./schema.js";

/**
 * The branding of the white-label report (F3 spec §3, api-spec §4.12a, migration 0079): one row
 * per org. Both functions run inside `withOrg` of a dashboard session; the org is the session's,
 * never an argument (hard rule 2).
 */
export interface StoredReportBranding {
  readonly displayName: string;
  readonly logoUrl: string | null;
  readonly accentColor: string | null;
  readonly footerText: string | null;
  readonly updatedAt: Date;
}

/** The row of the session's own org (an agency does not read a client's here), or `null`. */
export async function readReportBranding(tx: Db): Promise<StoredReportBranding | null> {
  const [r] = await tx
    .select({
      displayName: reportBranding.displayName,
      logoUrl: reportBranding.logoUrl,
      accentColor: reportBranding.accentColor,
      footerText: reportBranding.footerText,
      updatedAt: reportBranding.updatedAt,
    })
    .from(reportBranding)
    .where(sql`${reportBranding.orgId} = app_current_org_id()`);
  return r ?? null;
}

/**
 * Replaces the whole row of the session's org and appends its `report_branding_events` row, in
 * one statement (hard rule 3), on every call. `userId` must be a user of that org. The values are
 * stored as given: the route normalises first; the database refuses only what its CHECKs refuse
 * (a `check_violation`).
 */
export async function setReportBranding(
  tx: Db,
  w: { readonly userId: string } & Omit<StoredReportBranding, "updatedAt">,
): Promise<StoredReportBranding> {
  const result: unknown = await tx.execute(
    sql`select display_name, logo_url, accent_color, footer_text, updated_at
          from set_report_branding(${w.userId}::uuid, ${w.displayName}, ${w.logoUrl},
                                   ${w.accentColor}, ${w.footerText})`,
  );
  type Row = {
    display_name: string;
    logo_url: string | null;
    accent_color: string | null;
    footer_text: string | null;
    updated_at: Date | string;
  };
  const [r] = Array.isArray(result) ? (result as Row[]) : (result as { rows: Row[] }).rows;
  if (r === undefined) throw new Error("set_report_branding returned no row");
  return {
    displayName: r.display_name,
    logoUrl: r.logo_url,
    accentColor: r.accent_color,
    footerText: r.footer_text,
    updatedAt: new Date(r.updated_at),
  };
}
