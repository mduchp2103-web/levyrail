// Two client orgs, each with its own site and actions (hard rule 16; spec LEV-005 §3.4).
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

export function action(id: string, siteId: string, hash: string, authorization = "PENDING") {
  const status: ActionStatus = {
    action_id: id,
    workflow_id: "00000000-0000-4000-8000-0000000000f1",
    type: "cms.publish_post",
    site_id: siteId,
    post_id: "42",
    status: { authorization, execution: "NOT_STARTED", verification: "NOT_CHECKED" },
    snapshot_hash: hash,
    expires_at: "2026-12-24T00:00:00Z",
    closed_at: null,
  };
  return { status };
}

const session = (orgId: string, name: string, email: string) => ({
  user: { id: orgId.replace(/.$/, "1"), display_name: email, email },
  org: { id: orgId, name },
  expires_at: "2026-12-01T08:00:00Z",
  locked: false,
});

export function twoOrgs(): FakeOrg[] {
  return [
    {
      session: session(ORG_A, "Client A", "anna@a.example"),
      actions: [action(ACTION_A1, SITE_A, HASH_A), action(ACTION_A2, SITE_A, HASH_A, "AUTHORIZED")],
    },
    {
      session: session(ORG_B, "Client B", "ben@b.example"),
      actions: [action(ACTION_B1, SITE_B, HASH_B)],
    },
  ];
}
