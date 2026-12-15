// Two client orgs, each with its own user, site and actions (hard rule 16; spec LEV-005 §3.4).
// The fake's clock is 2026-12-01T00:00:00Z unless a test passes its own.
import type { FakeOrg } from "../src/fake-api.js";
import type { ActionStatus } from "../src/levyrail-api.js";

export const HASH_A = "a".repeat(64);
export const HASH_B = "b".repeat(64);
export const ORG_A = "00000000-0000-4000-8000-00000000000a";
export const ORG_B = "00000000-0000-4000-8000-00000000000b";
export const SITE_A = "00000000-0000-4000-8000-0000000000a1";
export const SITE_B = "00000000-0000-4000-8000-0000000000b1";
export const ACTION_A1 = "00000000-0000-4000-8000-000000000a01";
export const ACTION_A2 = "00000000-0000-4000-8000-000000000a02";
export const ACTION_B1 = "00000000-0000-4000-8000-000000000b01";

/** `AUTHORIZED` without an approval record is a policy decision; its execution is queued. */
export function action(
  id: string,
  siteId: string,
  hash: string,
  authorization: ActionStatus["status"]["authorization"] = "PENDING",
) {
  // The status of an API version without execution_mode, sandbox and evidence_level: the screens
  // read those as not reported. Only the type is widened here; the data is as before.
  const status = {
    action_id: id,
    workflow_id: "00000000-0000-4000-8000-0000000000f1",
    type: "cms.publish_post",
    site_id: siteId,
    post_id: "42",
    status: {
      authorization,
      execution: authorization === "AUTHORIZED" ? "QUEUED" : "NOT_STARTED",
      verification: "NOT_CHECKED",
    },
    snapshot_hash: hash,
    expires_at: "2026-12-24T00:00:00Z",
    closed_at: null,
  } as ActionStatus;
  return { status };
}

export const USER_A = "00000000-0000-4000-8000-0000000000aa";
export const USER_B = "00000000-0000-4000-8000-0000000000bb";

const session = (orgId: string, name: string, userId: string, person: string, email: string) => ({
  user: { id: userId, display_name: person, email },
  org: { id: orgId, name },
  expires_at: "2026-12-01T08:00:00Z",
  locked: false,
});

export function twoOrgs(): FakeOrg[] {
  return [
    {
      session: session(ORG_A, "Client A", USER_A, "Anna", "anna@a.example"),
      actions: [action(ACTION_A1, SITE_A, HASH_A), action(ACTION_A2, SITE_A, HASH_A, "AUTHORIZED")],
    },
    {
      session: session(ORG_B, "Client B", USER_B, "Ben", "ben@b.example"),
      actions: [action(ACTION_B1, SITE_B, HASH_B)],
    },
  ];
}
