import { describe, it } from "vitest";

describe("session onboarding (#1281, API spec §4.17)", () => {
  it.todo("#1281 a populated tenant cannot advance an empty tenant's checklist");
  it.todo("#1281 an agent key cannot read the session-only checklist");
  it.todo("#1281 an empty tenant returns the documented booleans within the request budget");
  it.todo("#1281 a policy authorization does not count as a person's decision");
  it.todo("#1281 another user's chat identity does not advance the caller's checklist");
});
