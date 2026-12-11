import { describe, it } from "vitest";

describe("team roles and membership (#1292, #1298, #1306)", () => {
  it.todo("#1306 members cannot change their role or add themselves to a stronger group");
  it.todo("#1306 role mutation never reveals whether a foreign member id exists");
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
