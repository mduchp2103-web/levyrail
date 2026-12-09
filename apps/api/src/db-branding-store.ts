// The report branding on PostgreSQL (F3 spec §3, api-spec §4.12a, migration 0079). Both calls run
// under `withOrg` of the session's org (hard rule 2): the database reads `app_current_org_id()`,
// never an org named by the caller. `set_report_branding` replaces the row and appends its
// `report_branding_events` row in one statement (hard rule 3); this store adds no other writer.
// A value the CHECKs refuse is a `check_violation`, left as an error (500): the route validates
// with the contract first, so it only happens when the two disagree.
import { type Db, readReportBranding, setReportBranding, withOrg } from "@levyrail/db";
import type { BrandingStore } from "./routes/report-branding.js";

export function dbBrandingStore(db: Db): BrandingStore {
  return {
    read: (orgId) => withOrg(db, orgId, (tx) => readReportBranding(tx)),
    replace: (orgId, userId, value) =>
      withOrg(db, orgId, (tx) => setReportBranding(tx, { userId, ...value })),
  };
}
