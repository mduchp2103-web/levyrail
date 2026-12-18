/**
 * The audit export of one month (ADR-027 §2.7, §3.5): `GET /v1/report/export?month=YYYY-MM`, a
 * session read of `admin` and above that asks for the CSRF token and answers with one CSV file.
 * `createReportExportApi` makes the call through the session's client (`file: "text/csv"`: the
 * CSRF header, the session checks and the timeout of every request, the bytes kept as sent). An
 * answer is read into one of a closed set of outcomes; nothing here says that anyone received the
 * file (AC-S4).
 */
import { ApiProblem, type ApiClient, type FileAnswer } from "./api.js";
import { isMemberRole, type MemberRole } from "./members.js";

/** The roles the export is offered to (ADR-027 §2.7); the server still decides (AC-S3). */
export const EXPORT_ROLES: readonly MemberRole[] = ["admin", "owner"];

/** The row limit of §2.7, as the page states it. */
export const EXPORT_ROW_LIMIT = "50,000";

export type ExportAnswer =
  | { readonly kind: "file"; readonly blob: Blob; readonly filename: string }
  | { readonly kind: "too_large"; readonly rows: number }
  | { readonly kind: "rate_limited"; readonly retryAfterSeconds: number | null }
  | { readonly kind: "refused"; readonly status: number; readonly code: string }
  /** A 5xx, no answer, or an answer that is not the file: nothing was downloaded. */
  | { readonly kind: "failed" };

export interface ReportExportApi {
  /** Never rejects: every way it can end is an `ExportAnswer`. */
  exportMonth: (month: string) => Promise<ExportAnswer>;
}

const MONTH = /^\d{4}-(?:0[1-9]|1[0-2])$/;

/**
 * The file's name: fixed, from the month asked for, never from the answer's headers (§2.7 sends
 * the same name; reading it would only add a way to get it wrong).
 */
export function exportFilename(month: string): string {
  if (!MONTH.test(month)) throw new Error("a month is YYYY-MM");
  return `levyrail-actions-${month}.csv`;
}

/** `Retry-After` as delta-seconds (what the API sends); anything else is not a wait we can state. */
export function retryAfterSeconds(header: string | null): number | null {
  if (header === null || !/^\s*\d{1,7}\s*$/.test(header)) return null;
  return Number(header.trim());
}

const isObject = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x);

async function problemOf(res: Response): Promise<Record<string, unknown>> {
  try {
    const body: unknown = JSON.parse(await res.text());
    return isObject(body) ? body : {};
  } catch {
    return {};
  }
}

/** One answer of the export route, read into an outcome. Never throws. */
export async function readExportResponse(res: Response, month: string): Promise<ExportAnswer> {
  try {
    if (res.ok) {
      // Only the CSV the route sends is a file; a proxy's or the static site's page is not.
      const type = res.headers.get("Content-Type") ?? "";
      if (res.status !== 200 || !/^text\/csv\s*(?:;|$)/i.test(type)) return { kind: "failed" };
      return { kind: "file", blob: await res.blob(), filename: exportFilename(month) };
    }
    if (res.status === 429)
      return {
        kind: "rate_limited",
        retryAfterSeconds: retryAfterSeconds(res.headers.get("Retry-After")),
      };
    if (res.status >= 500) return { kind: "failed" };
    const p = await problemOf(res);
    const code = typeof p["code"] === "string" ? p["code"] : "unknown";
    if (res.status === 422 && code === "export_too_large") {
      const rows = p["rows"];
      if (typeof rows === "number" && Number.isSafeInteger(rows) && rows > 0)
        return { kind: "too_large", rows };
    }
    if (res.status >= 400 && code !== "unknown")
      return { kind: "refused", status: res.status, code };
    return { kind: "failed" };
  } catch {
    return { kind: "failed" };
  }
}

const NOTHING = "Nothing was downloaded.";

function wait(seconds: number): string {
  if (seconds < 60) return seconds === 1 ? "1 second" : `${String(seconds)} seconds`;
  const minutes = Math.ceil(seconds / 60);
  return minutes === 1 ? "1 minute" : `${String(minutes)} minutes`;
}

/** A failed request in the same closed set as `readExportResponse`. Never throws. */
export function exportAnswerOf(err: unknown): ExportAnswer {
  // A timeout, no answer, another session's answer: nothing was downloaded.
  if (!(err instanceof ApiProblem)) return { kind: "failed" };
  const { status, code, retryAfterSeconds, rows } = err.problem;
  if (status === 429) return { kind: "rate_limited", retryAfterSeconds: retryAfterSeconds ?? null };
  if (status < 400 || status >= 500) return { kind: "failed" };
  if (status === 422 && code === "export_too_large" && rows !== undefined && rows > 0)
    return { kind: "too_large", rows };
  if (code !== "unknown") return { kind: "refused", status, code };
  return { kind: "failed" };
}

/** `GET /v1/report/export?month=YYYY-MM` (spec §4.12b) through the session's client. */
export function createReportExportApi(client: ApiClient): ReportExportApi {
  return {
    exportMonth: async (month) => {
      if (!MONTH.test(month)) return { kind: "failed" };
      try {
        const file = await client.request<FileAnswer>(
          "GET",
          `/v1/report/export?month=${month}`,
          undefined,
          { file: "text/csv" },
        );
        return {
          kind: "file",
          blob: new Blob([file.bytes], { type: file.type }),
          filename: exportFilename(month),
        };
      } catch (err) {
        return exportAnswerOf(err);
      }
    },
  };
}

/**
 * The signed-in person's role as the session answer gives it (`user.role`, spec §6.2), or null
 * when it gives none: the button is then not shown, and the server still decides (AC-S3).
 */
export function sessionRole(session: unknown): MemberRole | null {
  if (typeof session !== "object" || session === null) return null;
  const user = (session as { user?: unknown }).user;
  if (typeof user !== "object" || user === null) return null;
  const role = (user as { role?: unknown }).role;
  return isMemberRole(role) ? role : null;
}

/** What the page says for an outcome other than a file (AC-S3, AC-S4). */
export function exportWords(answer: Exclude<ExportAnswer, { kind: "file" }>): string {
  switch (answer.kind) {
    case "too_large":
      return `This month has ${answer.rows.toLocaleString("en-US")} rows; the limit is ${EXPORT_ROW_LIMIT}. ${NOTHING}`;
    case "rate_limited":
      return answer.retryAfterSeconds === null
        ? `Too many downloads for now. Try again later. ${NOTHING}`
        : `Too many downloads for now. Try again in ${wait(answer.retryAfterSeconds)}. ${NOTHING}`;
    case "failed":
      return NOTHING;
    case "refused":
      if (answer.code === "csrf_failed")
        return `This page is out of date. Reload it, then try again. ${NOTHING}`;
      if (answer.code === "insufficient_role")
        return `Only an admin or an owner can download the CSV. ${NOTHING}`;
      if (answer.code === "session_required")
        return `Sign in again to download the CSV. ${NOTHING}`;
      if (answer.code === "validation_failed") return `This month cannot be exported. ${NOTHING}`;
      return `Refused (${answer.code}). ${NOTHING}`;
  }
}

/** Hands a file to the browser to save, as a download. */
export function saveFile(blob: Blob, filename: string, doc: Document = document): void {
  const url = URL.createObjectURL(blob);
  try {
    const a = doc.createElement("a");
    a.href = url;
    a.download = filename;
    a.rel = "noopener";
    a.hidden = true;
    doc.body.append(a);
    a.click();
    a.remove();
  } finally {
    // Later, not at once: revoking before the browser has read the file can cancel the download.
    setTimeout(() => {
      URL.revokeObjectURL(url);
    }, 40_000);
  }
}
