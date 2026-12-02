import { PROBLEM_CONTENT_TYPE, type Problem, type ProblemCode, problem } from "@levyrail/contracts";
import type { Context } from "hono";

export interface ProblemExtra {
  detail?: string;
  errors?: { path: string; message: string }[];
  remediation?: string;
  /** Of a `kill_switch_active` only (api-spec §4.6). */
  scope?: "global" | "org" | "api_key";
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
