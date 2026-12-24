// GET /v1/usage (ADR-005 §2.10, docs/api-spec-v1.md §6.5): the org's actions of today against the
// daily quota. Counts, not money. The day is the UTC day of the DATABASE clock, the clock that
// decides the quota (`take_action_quota`), so a skewed API host cannot show a day the quota is
// not counting. Answers are checked against the public contract before they are sent.
import { UsageResponse } from "@levyrail/contracts/api";
import { withOrg } from "@levyrail/db";
import { sql } from "drizzle-orm";
import type { Hono } from "hono";
import { type Env, requireScope } from "../auth.js";
import type { ApiDeps } from "../deps.js";
// One default for the propose route and for what it reports (ADR-005 §2.10).
import { DEFAULT_DAILY_ACTIONS } from "./actions.js";
import { DEFAULT_DAILY_VERIFICATIONS } from "./verifications.js";

export function registerUsageRoute(app: Hono<Env>, deps: ApiDeps): void {
  const limit = deps.dailyActionLimit ?? DEFAULT_DAILY_ACTIONS;
  if (!Number.isInteger(limit) || limit < 0 || limit > 1_000_000)
    throw new RangeError("dailyActionLimit must be an integer from 0 to 1 000 000");
  const verifyLimit = deps.dailyVerificationLimit ?? DEFAULT_DAILY_VERIFICATIONS;
  if (!Number.isInteger(verifyLimit) || verifyLimit < 0 || verifyLimit > 1_000_000)
    throw new RangeError("dailyVerificationLimit must be an integer from 0 to 1 000 000");

  // The most live keys an org may hold: what `409 key_limit_reached` is counted against.
  const maxKeys = deps.maxLiveKeys ?? 10;
  if (!Number.isInteger(maxKeys) || maxKeys < 1 || maxKeys > 1000)
    throw new RangeError("maxLiveKeys must be an integer from 1 to 1000");

  // Any key with actions:read, or a session (which has it, ADR-005 §2.3).
  app.get("/v1/usage", requireScope(deps, "actions:read"), async (c) => {
    const { orgId, userId } = c.get("auth");
    // `api_keys` is a person's view (a session or a person's key): an agent key does not see how
    // many keys the org holds (least disclosure, ADR-032 §3.8).
    const person = userId !== undefined;
    const read = await withOrg(deps.db, orgId, async (tx) => {
      // The org's own row of today only: row-level security also shows an agency its clients'.
      const r: unknown = await tx.execute(sql`
        select to_char(d.day, 'YYYY-MM-DD') as day,
               coalesce((select u.actions from org_daily_usage u
                          where u.org_id = ${orgId}::uuid and u.day = d.day), 0)::int as used,
               coalesce((select u.verifications from org_daily_usage u
                          where u.org_id = ${orgId}::uuid and u.day = d.day), 0)::int as verified
          from (select (clock_timestamp() at time zone 'UTC')::date as day) d`);
      // The count of the 409 check (`check_api_key_creator`, migration 0070): the org's own keys,
      // unrevoked and not expired, whatever their kind (a sandbox key is a row too). This query and
      // that trigger must change together: OAuth grants (ADR-011a §2.7) are planned as a table of
      // their own and do not exist yet; when they do, both count them. The org is named: row-level
      // security also shows an agency its clients' keys.
      let keys: number | undefined;
      if (person) {
        const k: unknown = await tx.execute(sql`
          select count(*)::int as live from api_keys k
           where k.org_id = ${orgId}::uuid and k.revoked_at is null
             and (k.expires_at is null or k.expires_at > statement_timestamp())`);
        keys = (k as { rows: { live: number }[] }).rows[0]?.live;
        if (typeof keys !== "number") throw new Error("api key count returned no row");
      }
      // Both counts in one statement, so they report the same day at UTC midnight (ADR-032 §3.8).
      return {
        row: (r as { rows: { day: string; used: number; verified: number }[] }).rows[0],
        keys,
      };
    });
    const { row, keys } = read;
    if (row === undefined) throw new Error("usage read returned no row");
    const used = row.used;
    const resetsAt = new Date(Date.parse(`${row.day}T00:00:00Z`) + 86_400_000).toISOString();
    const body = UsageResponse.parse({
      plan: "free",
      day: row.day,
      actions: { limit, used, remaining: Math.max(0, limit - used), resets_at: resetsAt },
      verifications: {
        limit: verifyLimit,
        used: row.verified,
        remaining: Math.max(0, verifyLimit - row.verified),
        resets_at: resetsAt,
      },
      ...(keys === undefined ? {} : { api_keys: { limit: maxKeys, live: keys } }),
    });
    return c.json(body, 200, { "Cache-Control": "no-store" });
  });
}
