import { describe, it } from "vitest";

describe("team roles and membership (#1292, #1298, #1306)", () => {
  it.todo("#1306 members cannot change their role or add themselves to a stronger group");
  it.todo("#1306 role mutation never reveals whether a foreign member id exists");
  // C1's database signatures, #278 comment 7648584707.
  it.todo("#1306 listMembers derives its tenant from the session and excludes member email");
  it.todo("#1306 setMemberRole resolves the actor from the live session on the auth pool");
  it.todo("#1306 a repeated setMemberRole with the current role emits no new membership event");
  it.todo("#1306 a foreign, missing or personless user gives the same not_found result");
  it.todo("#1306 a removed or demoted member's previous session cannot change another role");
  it.todo("#1306 a denied member mutation returns 403 insufficient_role without resource details");
  it.todo("#1298 refuses removal and demotion of the last active owner, including a race");
  it.todo("#1298 demotion and removal apply immediately to existing sessions and keys");
  it.todo("#1292 an agent key inherits no authority above the member who created it");
  it.todo("#1292 tenant A cannot reference tenant B's group or role");
  it.todo("#1292 deny wins when two permissions apply and leaving a group removes its access");
  it.todo("#1292 role mutations record the authenticated actor, not a supplied actor");
  it.todo("#1298 refuses expired, spent, wrong-email and wrong-org invitations");
  it.todo("#1298 accepting an invitation cannot override the invited role");
  it.todo("#1298 erasure removes only the redacted membership from joined orgs");
  it.todo("#1298 erasure refuses a joined org's last active owner");
});

// The database guards landed in 0109–0111. These HTTP cases wait for the ADR-017 route gates.
describe("role checks on session and key operations (#1323, #1324, #1340)", () => {
  it.todo("#1340 policy, kill switch and wallet writes require an admin or owner");
  it.todo("#1324 approvals require a person with approver, admin or owner role");
  it.todo("#1323 agent and sandbox keys cannot use person-only operations");
  it.todo("#1306 invitation and removal enforce the caller's current role");
  it.todo("#1327 applies the agreed self-approval rule for an undo action");
  it.todo("#1362 internal handlers respect the merged role gate before processing");
});
