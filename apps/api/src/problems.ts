import { PROBLEM_CONTENT_TYPE, type Problem, type ProblemCode, problem } from "@levyrail/contracts";
import type { Context } from "hono";

export interface ProblemExtra {
  detail?: string;
  errors?: { path: string; message: string }[];
  remediation?: string;
  /** Of a `kill_switch_active` only (api-spec §4.6). */
  scope?: "global" | "org" | "api_key";
  /** Of a `wallet_limit_exceeded` only (api-spec §4.14): which limit the payment broke. */
  limit?: "per_payment" | "per_day" | "per_month";
  /** Of a `wallet_limit_exceeded` for a day or month: what pending proposals hold, atomic units. */
  held?: string;
  /** Of an `export_too_large` only (ADR-027 §2.7). */
  rows?: number;
  /** Of an `insufficient_role` only (ADR-017 §2.2). */
  required_role?: "viewer" | "approver" | "admin" | "owner";
  /** Of a `receipt_version_changed` only, and always there (ADR-034 §3.2). */
  current_receipt_version?: number;
}

/**
 * The path a problem names as its `instance`, or `undefined`. Every public id is a bearer link
 * (ADR-005 §2.11; ADR-032 §3.6a): under `/public/receipts/` and `/public/verifications/` no problem
 * names the path, whatever built it (the time budget, the closed gate, the 404), and such an answer
 * is never stored. (The second prefix: C2's OK, levyrail-ops #5 8069849708.)
 */
const BEARER_PREFIXES = [
  "/public/receipts/",
  "/public/verifications/",
  "/public/checks/", // the id of a check names it to its asker (ADR-038 §2.6)
] as const;

function instanceOf(c: Context): string | undefined {
  // The routed path (decoded: `/public/%72eceipts/<id>` reaches the same handler as the plain one),
  // read without case or repeated slashes; the answer names the path as it was asked, for the rest.
  const routed = c.req.path.replace(/\/{2,}/g, "/").toLowerCase();
  return BEARER_PREFIXES.some((p) => routed.startsWith(p))
    ? undefined
    : new URL(c.req.url).pathname;
}

/** RFC 9457 response. Never carries a stack trace or an internal message. */
export function problemResponse(
  c: Context,
  code: ProblemCode,
  extra: ProblemExtra = {},
  headers: Record<string, string> = {},
): Response {
  const instance = instanceOf(c);
  return sendProblem(
    problem(code, { ...extra, ...(instance === undefined ? {} : { instance }) }),
    instance === undefined ? { "Cache-Control": "no-store", ...headers } : headers,
  );
}

export function sendProblem(p: Problem, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(p), {
    status: p.status,
    headers: { "Content-Type": PROBLEM_CONTENT_TYPE, ...headers },
  });
}

/** A problem as a stored answer (for idempotent routes). */
export function problemAnswer(
  c: Context,
  code: ProblemCode,
  extra: ProblemExtra = {},
): { status: number; body: Problem } {
  const instance = instanceOf(c);
  const p = problem(code, { ...extra, ...(instance === undefined ? {} : { instance }) });
  return { status: p.status, body: p };
}
