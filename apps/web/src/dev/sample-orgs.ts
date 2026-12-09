/**
 * Local development only: the sample data of the two fake workspaces behind
 * `VITE_LEVYRAIL_FAKE_API=1`. They differ on every screen, so a page that shows one workspace's
 * data under the other is easy to see. Amounts are digit strings (hard rule 1).
 */
import type { AnomalyAlert } from "../anomaly.js";
import type { ApiKey } from "../planned-account.js";
import type { FakePolicyOrg } from "./fake-policy.js";
import type { FakeScreensOrg } from "./fake-screens.js";

export const ORG = "00000000-0000-4000-8000-00000000000a";
export const ORG_B = "00000000-0000-4000-8000-00000000000b";
const id = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const PERIOD = { start: "2026-12-01T00:00:00Z", end: "2027-01-01T00:00:00Z" };
const WINDOW = {
  recorded_at: "2026-12-08T09:40:00Z",
  window_start: "2026-12-08T09:00:00Z",
  window_end: "2026-12-08T09:37:00Z",
};
const NO_TOTALS = {
  held_today: "0",
  spent_today: "0",
  held_this_month: "0",
  spent_this_month: "0",
};

/** One agent key of the second workspace, so its alert names a key the page can label. */
export const KEY_B: ApiKey = {
  id: id(0xb0001),
  prefix: "lr_test_0000000b",
  kind: "agent",
  agent_name: "newsletter-bot",
  scopes: ["actions:write", "actions:read", "receipts:read"],
  created_at: "2026-12-01T08:00:00Z",
  revoked_at: null,
};

export const ALERTS_A: readonly AnomalyAlert[] = [
  {
    id: id(0xa1001),
    rule: "spend_rate",
    ...WINDOW,
    observed: 62,
    threshold: 50,
    api_key_id: null,
    budget: { budget_id: id(0xab), currency: "USD" },
    spend: { observed_micros: "31000000", limit_micros: "50000000" },
    kill_switch: null,
  },
  {
    id: id(0xa1002),
    rule: "overage",
    ...WINDOW,
    observed: 1,
    threshold: 1,
    api_key_id: null,
    budget: { budget_id: id(0xab), currency: "USD" },
    spend: null,
    kill_switch: null,
  },
];
export const ALERTS_B: readonly AnomalyAlert[] = [
  {
    id: id(0xb1001),
    rule: "failure_burst",
    ...WINDOW,
    observed: 9,
    threshold: 5,
    api_key_id: KEY_B.id,
    budget: null,
    spend: null,
    kill_switch: { scope: "api_key", api_key_id: KEY_B.id },
  },
];

export const SAMPLE_SCREENS: readonly FakeScreensOrg[] = [
  {
    orgId: ORG,
    budget: {
      budget_id: id(0xab),
      currency: "USD",
      period: PERIOD,
      limit_micros: "50000000",
      spent_micros: "1234567",
      held_micros: "250000",
      available_micros: "48515433",
      blocked: false,
      blocked_reason: null,
    },
    notifications: {
      chat_enabled: true,
      chat_ceiling: { amount_micros: "25000000", currency: "USD" },
      destinations: [
        {
          id: id(0xa2001),
          channel: "email",
          destination: "ops@example.test",
          events: ["anomaly_alert", "kill_switch_on", "verification_mismatch"],
          enabled: true,
        },
      ],
    },
    chats: [
      {
        id: id(0xa3001),
        provider: "telegram",
        destination_label: "Telegram @dev_sample",
        destination: "100200300",
        state: "live",
        linked_at: "2026-12-02T10:00:00Z",
        revoked_at: null,
      },
    ],
    wallets: [
      {
        network: "eip155:84532",
        asset: "0x00000000000000000000000000000000000a55e2",
        wallet: "0x00000000000000000000000000000000000a0001",
        max_per_payment: "1000000",
        max_per_day: "5000000",
        max_per_month: "50000000",
        allowed_recipients: null,
        totals: {
          held_today: "250000",
          spent_today: "1500000",
          held_this_month: "250000",
          spent_this_month: "12750000",
        },
        updated_at: "2026-12-03T12:00:00Z",
      },
    ],
  },
  {
    orgId: ORG_B,
    budget: {
      budget_id: id(0xbb),
      currency: "EUR",
      period: PERIOD,
      limit_micros: "7000000",
      spent_micros: "6400000",
      held_micros: "900000",
      available_micros: "-300000",
      blocked: true,
      blocked_reason: "an operation cost more than its hold",
    },
    notifications: {
      chat_enabled: false,
      chat_ceiling: null,
      destinations: [
        {
          id: id(0xb2001),
          channel: "slack",
          destination: "https://hooks.slack.com/services/T000/B000/fake",
          events: ["kill_switch_on"],
          enabled: false,
        },
      ],
    },
    chats: [
      {
        id: id(0xb3001),
        provider: "telegram",
        destination_label: "Telegram @second_sample",
        state: "pending",
        linked_at: "2026-12-07T15:00:00Z",
        revoked_at: null,
      },
    ],
    wallets: [
      {
        network: "eip155:8453",
        asset: "0x00000000000000000000000000000000000a55e1",
        wallet: "0x00000000000000000000000000000000000b0001",
        max_per_payment: "200000",
        max_per_day: null,
        max_per_month: "3000000",
        allowed_recipients: ["0x00000000000000000000000000000000000b0fee"],
        totals: NO_TOTALS,
        updated_at: "2026-12-06T08:30:00Z",
      },
    ],
  },
];

/** Workspace A keeps the policy the fake always had; B has its own version, rules and branding. */
export const SAMPLE_POLICY: readonly FakePolicyOrg[] = [
  {
    orgId: ORG,
    policy: {
      version: 1,
      document_hash: "0".repeat(64),
      created_at: "2026-12-01T10:00:00.000Z",
      document: {
        schema: "levyrail.policy.v1",
        default: "REQUIRE_APPROVAL",
        rules: [{ id: "no-payments", effect: "DENY", when: { action_type: ["payment.*"] } }],
      },
    },
    branding: null,
    replayed: {
      action_id: "00000000-0000-4000-8000-0000000000a1",
      type: "payment.send",
      created_at: "2026-12-08T09:00:00.000Z",
      decision_then: "REQUIRE_APPROVAL",
    },
  },
  {
    orgId: ORG_B,
    policy: {
      version: 4,
      document_hash: "b".repeat(64),
      created_at: "2026-12-05T14:30:00.000Z",
      document: {
        schema: "levyrail.policy.v1",
        default: "DENY",
        rules: [
          { id: "newsletter-drafts", effect: "ALLOW", when: { action_type: ["cms.create_draft"] } },
          {
            id: "publish-needs-a-person",
            effect: "REQUIRE_APPROVAL",
            when: { action_type: ["cms.publish_post"] },
          },
        ],
      },
    },
    branding: {
      display_name: "Second Sample Agency",
      logo_url: null,
      accent_color: "#0b6e4f",
      footer_text: "Prepared by the second sample workspace.",
      updated_at: "2026-12-06T09:00:00.000Z",
    },
    replayed: {
      action_id: id(0xb4001),
      type: "cms.create_draft",
      created_at: "2026-12-07T16:20:00.000Z",
      decision_then: "ALLOW",
    },
  },
];
