import { sql } from "drizzle-orm";
import type { Db } from "./db.js";

/**
 * The first-run checklist of `GET /v1/onboarding` (api-spec §4.17, contract `OnboardingStepsRow`).
 * The names match the contract's keys, so the route returns this object unchanged.
 */
export interface OnboardingStepsRow {
  readonly agent_key: boolean;
  readonly agent_called: boolean;
  readonly sandbox_action: boolean;
  readonly person_decided: boolean;
  readonly chat_connected: boolean;
  readonly policy_published: boolean;
}

/**
 * Reads the six steps for the session's org, inside the `withOrg` of a dashboard session (one
 * statement, so one snapshot). Nothing is stored: each step is true while the thing it names
 * exists.
 *
 * Every subquery filters `org_id = app_current_org_id()`: RLS also shows an agency the rows of
 * its clients, and a step must never turn true from another org's data (§4.17). `userId` is the
 * session's user in that org, as `resolveSession` returned it; only `chat_connected` reads it, and
 * only together with the org, so a user id of another org makes that step false, never true.
 * `person_decided` does not join the approver's org: an agency user may decide in a client.
 */
export async function readOnboarding(
  tx: Db,
  p: { readonly userId: string },
): Promise<OnboardingStepsRow> {
  const result: unknown = await tx.execute(sql`
    select
      exists (
        select 1 from api_keys k
        where k.org_id = app_current_org_id() and k.agent_id is not null
          and k.revoked_at is null and (k.expires_at is null or k.expires_at > statement_timestamp())
      ) as agent_key,
      exists (select 1 from actions a where a.org_id = app_current_org_id()) as agent_called,
      exists (
        select 1 from actions a where a.org_id = app_current_org_id() and a.sandbox
      ) as sandbox_action,
      exists (select 1 from approvals ap where ap.org_id = app_current_org_id()) as person_decided,
      (
        exists (
          select 1 from chat_identities c
          where c.org_id = app_current_org_id() and c.user_id = ${p.userId}::uuid
            and c.state = 'live'
        )
        or exists (
          select 1 from slack_installations s
          where s.org_id = app_current_org_id() and s.revoked_at is null
        )
      ) as chat_connected,
      exists (
        select 1 from policies pv where pv.org_id = app_current_org_id() and pv.version >= 2
      ) as policy_published
  `);
  const row = (
    Array.isArray(result) ? (result as unknown[]) : (result as { rows: unknown[] }).rows
  )[0];
  const r = row as Record<keyof OnboardingStepsRow, unknown> | undefined;
  if (r === undefined) throw new Error("readOnboarding returned no row");
  const steps = {} as Record<keyof OnboardingStepsRow, boolean>;
  for (const k of [
    "agent_key",
    "agent_called",
    "sandbox_action",
    "person_decided",
    "chat_connected",
    "policy_published",
  ] as const) {
    const v = r[k];
    if (typeof v !== "boolean") throw new Error(`readOnboarding: ${k} is not a boolean`);
    steps[k] = v;
  }
  return steps;
}
