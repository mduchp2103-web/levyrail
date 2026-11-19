import {
  PROBLEM_CONTENT_TYPE,
  parseIdempotencyKey,
  problem,
  requestFingerprint,
} from "@levyrail/contracts";
import { beginIdempotent, completeIdempotent, withOrg } from "@levyrail/db";
import type { Context } from "hono";
import type { Env } from "./auth.js";
import type { ApiDeps } from "./deps.js";
import { problemResponse, sendProblem } from "./problems.js";

export interface Answer {
  status: number;
  body: unknown;
}

const answer = (a: Answer, headers: Record<string, string> = {}): Response =>
  a.status >= 400
    ? new Response(JSON.stringify(a.body), {
        status: a.status,
        headers: { "Content-Type": PROBLEM_CONTENT_TYPE, ...headers },
      })
    : Response.json(a.body, { status: a.status, headers });

/**
 * Runs `handler` at most once per Idempotency-Key. A retry with the same key and request gets
 * the stored answer; the same key with another request is 422; while the first is running, 409.
 * If the handler fails unexpectedly the key keeps a stored 500, so nothing runs twice by accident.
 */
export async function idempotent(
  c: Context<Env>,
  deps: ApiDeps,
  body: unknown,
  handler: () => Promise<Answer>,
): Promise<Response> {
  const parsed = parseIdempotencyKey(c.req.header("Idempotency-Key"));
  if (!parsed.ok) return sendProblem({ ...parsed.problem, instance: new URL(c.req.url).pathname });
  const { orgId } = c.get("auth");
  const path = new URL(c.req.url).pathname;
  const now = deps.quote.clock.now();
  const begin = await withOrg(deps.db, orgId, (tx) =>
    beginIdempotent(
      tx,
      orgId,
      parsed.key,
      c.req.method,
      path,
      requestFingerprint(c.req.method, path, body),
      now,
    ),
  );
  if (begin.outcome === "replay")
    return answer(
      { status: begin.responseStatus, body: begin.responseBody },
      { "Idempotent-Replayed": "true" },
    );
  if (begin.outcome !== "new") return sendProblem({ ...begin.problem, instance: path });
  let result: Answer;
  try {
    result = await handler();
  } catch (e) {
    deps.logger?.error("request failed", e);
    result = { status: 500, body: { ...problem("internal"), instance: path } };
  }
  await withOrg(deps.db, orgId, (tx) =>
    completeIdempotent(tx, orgId, parsed.key, result.status, result.body),
  );
  return answer(result);
}

export { problemResponse };
