// The audit export (docs/api-spec-v1.md §4.12b; docs/adr/ADR-027 §2.7, §2.8): one month of the
// session's org as a CSV file, for a person of the org with the role `admin` or above. The org and the
// user come from the session, never from the request (hard rule 2). The order of the checks is part of
// the contract: the session and the CSRF header, then the role, then the query, then the hourly count
// (which a `422` also uses), then the read, and only then the file; the record of the export is
// committed before the first byte leaves (hard rules 3 and 5). Money is an integer string of
// micro-units (hard rule 1); a cost that is not known is two empty cells beside `pending`, never `0`
// (hard rule 7). The file itself is built by `../report-csv.ts`.
import { ReportQuery } from "@levyrail/contracts/api";
import { type RateLimitHit, rateLimitHit } from "@levyrail/db";
import type { Hono } from "hono";
import type { Env } from "../auth.js";
import { tooMany } from "../auth/rate-limit.js";
import { requireRole } from "../auth/member-role.js";
import type { ApiDeps } from "../deps.js";
import { problemResponse } from "../problems.js";
import { BOM, type CsvCell, costCells, csvLine } from "../report-csv.js";
import { signedInGate } from "./signed-in.js";

/** At most 50 000 rows (§2.7); the read takes one more to know whether the month has more. */
export const EXPORT_MAX_ROWS = 50_000;
/** At most 32 MiB of file (§2.7), counted on the bytes of the CSV. */
export const EXPORT_MAX_BYTES = 32 * 1024 * 1024;
/** 10 requests per org per hour that pass the CSRF, role and query checks (§2.7). */
export const EXPORTS_PER_ORG_PER_HOUR = 10;
const HOUR = 3600;

/** One action of the month, as the windowed read of `@levyrail/db` hands it back (ADR-027 §2.6). */
export interface ExportRow {
  readonly actionId: string;
  readonly createdAt: Date;
  readonly type: string;
  readonly target: string | null;
  readonly agentName: string;
  readonly policyDecision: string;
  readonly approval: string | null;
  readonly outcome: string | null;
  readonly evidenceLevel: string | null;
  /** The action's verification state at the snapshot (ADR-027 §7.2 item 2): never null. */
  readonly verification: "VERIFIED" | "FAILED" | "UNKNOWN" | "NOT_CHECKED";
  readonly settledByCustomer: boolean;
  readonly cost:
    | { readonly state: "pending" | "not_applicable" }
    | {
        readonly state: "metered" | "reconciled";
        readonly amountMicros: bigint;
        readonly selfReportedMicros: bigint;
        readonly currency: string;
      };
  readonly policyVersion: number | null;
  readonly matchedRules: readonly string[];
}

export interface ExportRead {
  /** All the rows of the month, read in the same snapshot as `rows`. */
  readonly rowCount: number;
  /** Newest first, at most the `limit` that was asked for. */
  readonly rows: readonly ExportRow[];
  /** `rowCount` is more than the limit. */
  readonly more: boolean;
}

export interface ExportStore {
  /** The month's rows of the org, in one snapshot. `from` is inclusive and `to` exclusive, UTC. */
  read(
    orgId: string,
    window: { readonly from: Date; readonly to: Date },
    limit: number,
  ): Promise<ExportRead>;
  /** Commit the export event (org, user of the org, month, rows) before anything is sent. */
  record(input: {
    readonly orgId: string;
    readonly userId: string;
    readonly month: string;
    readonly rows: number;
  }): Promise<void>;
}

/** The columns of the file, in the order of ADR-027 §2.7. */
export const EXPORT_COLUMNS = [
  "action_id",
  "created_at",
  "type",
  "target",
  "agent_name",
  "policy_decision",
  "approval",
  "outcome",
  "evidence_level",
  "verification",
  "settled_by_customer",
  "cost_state",
  "cost_amount_micros",
  "cost_self_reported_micros",
  "cost_currency",
  "policy_version",
  "matched_rules",
] as const;

const WHOLE = /^(0|[1-9][0-9]{0,29})$/;

/** The self-reported part of an amount: a whole number of micro-units that is not more than the amount. */
function selfReportedCell(self: bigint, amount: bigint): string {
  const text = self.toString();
  if (!WHOLE.test(text) || self > amount)
    throw new RangeError(
      "a self-reported part is a whole number of micro-units, at most the amount",
    );
  return text;
}

function cells(r: ExportRow): CsvCell[] {
  const metered = r.cost.state === "metered" || r.cost.state === "reconciled";
  const [amount, currency] = costCells(
    metered ? r.cost.amountMicros.toString() : null,
    metered ? r.cost.currency : null,
  );
  return [
    r.actionId,
    r.createdAt.toISOString(),
    r.type,
    r.target,
    r.agentName,
    r.policyDecision,
    r.approval,
    r.outcome,
    r.evidenceLevel,
    r.verification,
    r.settledByCustomer,
    r.cost.state,
    amount,
    metered ? selfReportedCell(r.cost.selfReportedMicros, r.cost.amountMicros) : null,
    currency,
    r.policyVersion === null ? null : String(r.policyVersion),
    r.matchedRules.length === 0 ? null : r.matchedRules.join(" "),
  ];
}

/** The window of a month `YYYY-MM`: its first instant and the first instant of the next month, UTC. */
export function monthWindow(month: string): { from: Date; to: Date } {
  const [y, m] = month.split("-").map(Number) as [number, number];
  // `Date.UTC` reads the years 0 to 99 as 1900 to 1999, so the year is set on its own.
  const at = (months: number): Date => {
    const d = new Date(0);
    d.setUTCFullYear(y, months, 1);
    d.setUTCHours(0, 0, 0, 0);
    return d;
  };
  return { from: at(m - 1), to: at(m) };
}

export function registerReportExportRoutes(
  app: Hono<Env>,
  deps: ApiDeps,
  store: ExportStore,
): void {
  const signedIn = signedInGate(deps);
  const now = () => (deps.now ?? (() => new Date()))();

  app.get("/v1/report/export", async (c) => {
    // Hono hands a HEAD to this handler as a GET, which would record an export that sent no file
    // (hard rule 3): refused before anything else, and the route answers GET only.
    if (c.req.raw.method === "HEAD") return c.body(null, 405, { Allow: "GET" });
    // The session and the CSRF header come first: nothing is read, counted or recorded without them.
    const state = await signedIn(c);
    if (state instanceof Response) return state;
    const { orgId, userId, role } = state.session;
    const refused = requireRole(c, role, "admin");
    if (refused !== null) return refused;

    // The query is closed: `month` once, and nothing else.
    const queries = c.req.queries();
    const months = queries.month ?? [];
    const query = ReportQuery.safeParse({ month: months[0] });
    if (Object.keys(queries).some((k) => k !== "month") || months.length !== 1 || !query.success)
      return problemResponse(c, "validation_failed", { detail: "month must be one YYYY-MM" });
    const { month } = query.data;

    // Counted before the read, and a `422` counts too. On the pool, outside a transaction; a store
    // that cannot be read refuses the request (fail closed) with nothing read, recorded or sent.
    let hit: RateLimitHit;
    try {
      hit = await rateLimitHit(deps.db, `report_export:${orgId}`, HOUR, EXPORTS_PER_ORG_PER_HOUR);
    } catch (e) {
      deps.logger?.error("report export: the rate limit store could not be read", e);
      return problemResponse(c, "service_unavailable", {}, { "Retry-After": "30" });
    }
    if (!hit.allowed) return tooMany(hit, now(), HOUR);

    const read = await store.read(orgId, monthWindow(month), EXPORT_MAX_ROWS + 1);
    if (read.more || read.rowCount > EXPORT_MAX_ROWS || read.rows.length > EXPORT_MAX_ROWS)
      return problemResponse(c, "export_too_large", { rows: read.rowCount });
    // A store that hands back fewer rows than it counted would give a partial file that claims to be
    // all of the month, and a record that agrees with it: fail closed, the generic 500, nothing sent.
    if (read.rows.length !== read.rowCount)
      throw new Error("the export read returned a different number of rows than it counted");

    // Built line by line with a running byte count, so a month over 32 MiB stops at the cap and never
    // holds the whole file (the rows of a month can be far larger than the cap, §2.7).
    const lines = [csvLine([...EXPORT_COLUMNS])];
    let bytes = Buffer.byteLength(BOM, "utf8") + Buffer.byteLength(lines[0] ?? "", "utf8");
    for (const r of read.rows) {
      const line = csvLine(cells(r));
      bytes += 2 + Buffer.byteLength(line, "utf8");
      if (bytes > EXPORT_MAX_BYTES)
        return problemResponse(c, "export_too_large", { rows: read.rowCount });
      lines.push(line);
    }
    const file = BOM + lines.join("\r\n");

    // Recorded and committed before the first byte (rules 3 and 5). If it fails, the answer is the
    // generic 500 and no data leaves; a lost response leaves an event for a file nobody got.
    await store.record({ orgId, userId, month, rows: read.rows.length });

    return c.body(file, 200, {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="levyrail-actions-${month}.csv"`,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
  });
}
