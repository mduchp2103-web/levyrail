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
}

/** RFC 9457 response. Never carries a stack trace or an internal message. */
export function problemResponse(
  c: Context,
  code: ProblemCode,
  extra: ProblemExtra = {},
  headers: Record<string, string> = {},
): Response {
  return sendProblem(problem(code, { ...extra, instance: new URL(c.req.url).pathname }), headers);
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
  const p = problem(code, { ...extra, instance: new URL(c.req.url).pathname });
  return { status: p.status, body: p };
}
