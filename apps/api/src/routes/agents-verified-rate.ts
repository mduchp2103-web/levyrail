// Each agent's verified rate (docs/api-spec-v1.md §4.18; ADR-016). Session only, any person of the
// org, no CSRF (a read); a key is refused as on every session route, so an agent never reads its
// own rate (ADR-016 §5). The org is the session's, the client org when the session acts for one
// (§6.3a), never the request's (hard rule 2). One snapshot, one query (agentVerifiedRates), and the
// answer is checked against its contract. Writes nothing.
import {
  VERIFIED_RATE_MAX_WINDOW_DAYS,
  VerifiedRateQuery,
  VerifiedRateResponse,
} from "@levyrail/contracts/api";
import { VerifiedRateWindowError, agentVerifiedRates, withOrgSnapshot } from "@levyrail/db";
import type { Hono } from "hono";
import type { Env } from "../auth.js";
import type { ApiDeps } from "../deps.js";
import { problemResponse } from "../problems.js";
import { signedInPerson } from "./person-session.js";

const DAY_MS = 86_400_000;
/** The window when the query names no `since` (§4.18). */
const DEFAULT_DAYS = 30;

export function registerAgentVerifiedRateRoutes(app: Hono<Env>, deps: ApiDeps): void {
  app.get("/v1/agents/verified-rate", async (c) => {
    const state = await signedInPerson(c, deps, { csrf: false });
    if (state instanceof Response) return state;
    const invalid = (errors: { path: string; message: string }[]) =>
      problemResponse(c, "validation_failed", { errors });

    // Each parameter once; then the contract, which also refuses any other parameter.
    const queries = c.req.queries();
    const repeated = Object.keys(queries).filter((k) => (queries[k] ?? []).length !== 1);
    if (repeated.length > 0)
      return invalid(repeated.map((k) => ({ path: `$.${k}`, message: "given once at most" })));
    const flat = Object.fromEntries(Object.entries(queries).map(([k, v]) => [k, v[0]]));
    const q = VerifiedRateQuery.safeParse(flat);
    if (!q.success)
      return invalid(
        q.error.issues.flatMap((i) =>
          i.code === "unrecognized_keys"
            ? i.keys.map((k) => ({ path: `$.${k}`, message: "unknown query parameter" }))
            : [{ path: `$.${i.path.map(String).join(".")}`, message: i.message }],
        ),
      );

    // The window the answer echoes is exactly the one counted: the parsed instants, in UTC.
    // A default `until` is the request's time in whole seconds, as the dashboard asks (#1695).
    const now = (deps.now?.() ?? new Date()).getTime();
    const until =
      q.data.until === undefined ? new Date(now - (now % 1000)) : new Date(q.data.until);
    const since =
      q.data.since === undefined
        ? new Date(until.getTime() - DEFAULT_DAYS * DAY_MS)
        : new Date(q.data.since);
    // RFC 3339 has four-digit years: an instant outside 0001–9999 in UTC (an offset or the 30-day
    // default can push a valid-looking bound there) cannot be echoed, so it is refused.
    const outside = (d: Date) => d.getUTCFullYear() < 1 || d.getUTCFullYear() > 9999;
    const off = [...(outside(since) ? ["since"] : []), ...(outside(until) ? ["until"] : [])];
    if (off.length > 0)
      return invalid(
        off.map((f) => ({ path: `$.${f}`, message: "a year from 0001 to 9999 in UTC" })),
      );
    let rows;
    try {
      rows = await withOrgSnapshot(deps.db, state.session.orgId, (tx) =>
        agentVerifiedRates(tx, {
          since,
          until,
          ...(q.data.agent_id === undefined ? {} : { agentId: q.data.agent_id }),
        }),
      );
    } catch (e) {
      // A default meeting a given bound: a `since` at or after now, or more than 366 days back.
      if (e instanceof VerifiedRateWindowError)
        return invalid([
          {
            path: `$.${e.field}`,
            message: `since is before until, in a window of at most ${String(VERIFIED_RATE_MAX_WINDOW_DAYS)} days`,
          },
        ]);
      throw e;
    }
    const out = VerifiedRateResponse.safeParse({
      window: { since: since.toISOString(), until: until.toISOString() },
      agents: rows.map((r) => ({
        agent_id: r.agentId,
        agent_name: r.agentName,
        proposed: r.proposed,
        denied_by_policy: r.deniedByPolicy,
        rejected: r.rejected,
        invalidated: r.invalidated,
        lapsed: r.lapsed,
        pending: r.pending,
        execution_failed: r.executionFailed,
        unknown: r.unknown,
        verification_failed: r.verificationFailed,
        verified: r.verified,
        not_checked: r.notChecked,
        sandbox: r.sandbox,
        finished: r.finished,
        verified_rate_bp: r.scoreBp,
      })),
    });
    // The answer must match its contract: a mismatch is an error, never a wrong body.
    if (!out.success) throw new Error("the verified rates do not match their contract");
    return c.json(out.data, 200, { "Cache-Control": "no-store" });
  });
}
