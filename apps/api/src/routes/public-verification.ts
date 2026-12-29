// The public page of a check (ADR-032 §3.6a, docs/api-spec-v1.md §6.6k):
// `GET /public/verifications/{public_id}`. No credential: no header or cookie is read, and the
// tenant comes from the database's own lookup of the id (`public_verification`, run with no org in
// the session), never from the request. The per-IP limit of `/public/*` (app.ts) runs before it.
// Every refusal (unknown, malformed, withdrawn, replaced, no longer eligible, another tenant's) is
// the same generic 404, byte for byte; every answer is `Cache-Control: no-store`. The public id is
// a bearer link: it never reaches a log line, an error or an answer other than the one it opens.
// The body is `PublicVerificationV1`, built field by field from the database's allowlist row.
import { problem } from "@levyrail/contracts";
import { PublicVerificationV1 } from "@levyrail/contracts/api";
import { publicVerification } from "@levyrail/db";
import type { Hono } from "hono";
import type { Env } from "../auth.js";
import type { ApiDeps } from "../deps.js";
import { sendProblem } from "../problems.js";
import { notFound } from "./actions.js";

const NO_STORE = { "Cache-Control": "no-store" } as const;

/** The one refusal: the generic 404, with no-store. */
const refused = (): Response => {
  const r = notFound();
  r.headers.set("Cache-Control", NO_STORE["Cache-Control"]);
  return r;
};

/** The failure that is not a refusal: `internal`, naming no path. */
const failed = (): Response => sendProblem(problem("internal"), NO_STORE);

export function registerPublicVerificationRoute(app: Hono<Env>, deps: ApiDeps): void {
  app.get("/public/verifications/:public_id", async (c) => {
    const id = c.req.param("public_id");
    // Only the length and a NUL are checked before the database (no branch on the format).
    if (id.length !== 22 || id.includes("\0")) return refused();
    let found: Awaited<ReturnType<typeof publicVerification>>;
    try {
      found = await publicVerification(deps.db, id);
    } catch {
      // The driver's error names the query and its parameters, the public id among them: neither
      // the error nor its message is logged or passed on.
      deps.logger?.error("public verification: the read failed");
      return failed();
    }
    if (found === null) return refused();
    const page = PublicVerificationV1.safeParse({
      schema: "levyrail.public_verification.v1",
      verification_id: found.verificationId,
      type: found.type,
      provider: found.provider,
      verdict: found.verdict,
      since: found.since,
      checks: found.checks.map((k) => ({
        check: k.check,
        result: k.result,
        checked_at: k.checkedAt,
      })),
      tier: found.tier,
      object_sha256: found.objectSha256,
      signature: { kid: found.signature.kid, jws: found.signature.jws },
      // An invalid stored time fails the contract below rather than throwing here.
      published_at: Number.isNaN(found.publishedAt.getTime())
        ? ""
        : found.publishedAt.toISOString(),
    });
    if (!page.success) {
      // A stored row outside the contract is a fault of ours, never a page: nothing of it is sent.
      deps.logger?.error("public verification: the stored page does not match its contract");
      return failed();
    }
    return c.json(page.data, 200, NO_STORE);
  });
}
