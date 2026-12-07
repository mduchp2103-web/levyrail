// The policy preview (docs/api-spec-v1.md §4.5a; docs/debut/f5-sandbox-replay-spec.md §2, §5):
// what a draft policy would have decided for the org's own actions of the last 7 or 30 days.
// A read: one read-only snapshot, nothing written to tenant tables or events; the rate-limit
// bucket is the only write. Session only; the org comes from the session (hard rule 2).
import { previewPolicy } from "@levyrail/actions-core";
import { PolicyPreviewResponse } from "@levyrail/contracts/api";
import { rateLimitHit, readActionsForPreview, withOrgSnapshot } from "@levyrail/db";
import type { Hono } from "hono";
import { z } from "zod";
import type { Env } from "../auth.js";
import { tooMany } from "../auth/rate-limit.js";
import type { ApiDeps } from "../deps.js";
import { parseBody } from "./actions.js";
import { PlainDocument, checkedPolicyDocument } from "./policy.js";
import { signedInGate } from "./signed-in.js";

const HOUR = 3600;
const PREVIEWS_PER_ORG_PER_HOUR = 120;
/** Rows of an answer (§4.5a); one more is read to know whether more exist. */
const MAX_ROWS = 500;

// The document is kept as sent and judged by the check of a publish; the rest is closed.
const Body = z
  .object({ document: PlainDocument, period_days: z.union([z.literal(7), z.literal(30)]) })
  .strict();

export function registerPolicyPreviewRoutes(app: Hono<Env>, deps: ApiDeps): void {
  const signedIn = signedInGate(deps);
  const now = () => (deps.now ?? (() => new Date()))();

  app.post("/v1/policy/preview", async (c) => {
    const state = await signedIn(c);
    if (state instanceof Response) return state;
    const { orgId } = state.session;
    // Each preview is up to 500 evaluations: bounded per org. On the pool, outside a transaction.
    const hit = await rateLimitHit(
      deps.db,
      `policy_preview:${orgId}`,
      HOUR,
      PREVIEWS_PER_ORG_PER_HOUR,
    );
    if (!hit.allowed) return tooMany(hit, now(), HOUR);

    const body = await parseBody(c, Body);
    if (body instanceof Response) return body;
    // A bad draft is refused before anything is read.
    const draft = checkedPolicyDocument(c, body.document);
    if (draft instanceof Response) return draft;

    const rows = await withOrgSnapshot(deps.db, orgId, (tx) =>
      readActionsForPreview(tx, { orgId, days: body.period_days, limit: MAX_ROWS + 1 }),
    );
    // Totals are over the rows shown, so they always add up to the table under them.
    const preview = previewPolicy(draft, rows.slice(0, MAX_ROWS));
    const out = PolicyPreviewResponse.safeParse({
      data: preview.data.map((r) => ({ ...r, created_at: r.created_at.toISOString() })),
      totals: preview.totals,
      require_approval_net: preview.require_approval_net,
      more: rows.length > MAX_ROWS,
    });
    // The answer must match its contract: a mismatch is an error, never a wrong body.
    if (!out.success) throw new Error("a policy preview does not match its contract");
    return c.json(out.data, 200);
  });
}
