import type { FakeAccount } from "../src/fake-account.js";
import { ORG_A, ORG_B, USER_A, USER_B } from "./fixtures.js";

export const KEY_B = "00000000-0000-4000-8000-0000000000b9";
/** Two orgs: A has no key and 3 of 100 actions used today, B has one agent key and is at its limit. */
export function twoAccounts(): FakeAccount[] {
  return [
    {
      orgId: ORG_A,
      user: { id: USER_A, display_name: "Anna" },
      keys: [],
      dailyLimit: 100,
      usedToday: 3,
    },
    {
      orgId: ORG_B,
      user: { id: USER_B, display_name: "Ben" },
      keys: [
        {
          id: KEY_B,
          prefix: "lr_test_bbbbbbbb",
          kind: "agent",
          agent_name: "sample-agent",
          scopes: ["actions:write", "actions:read", "receipts:read"],
          created_at: "2026-11-30T00:00:00Z",
          revoked_at: null,
        },
      ],
      dailyLimit: 5,
      usedToday: 5,
    },
  ];
}
