// Made-up totals for the owner's page tests (C14 8137985904: never a copy of the real ones), in
// the answer's shape (C5 8138289420, kept by the coordinator 8142937627 item 3).
import type { OwnerTotals } from "../src/owner/totals.js";

export function sample(days = 90, accounts0 = 100): OwnerTotals {
  return {
    generated_at: "2026-12-28T04:52:00Z",
    days: Array.from({ length: days }, (_, i) => ({
      day: new Date(Date.UTC(2026, 8, 30 + i)).toISOString().slice(0, 10),
      accounts: accounts0 + i,
      new_accounts: 1,
      checks_verified: 10,
      checks_mismatch: 2,
      checks_other: 1,
      receipts_signed: 9,
      receipts_public: 1,
      receipts_anchored: 8,
      jobs_waiting: 0,
      errors: 0,
    })),
    now: {
      accounts: accounts0 + days - 1,
      new_today: 1,
      active_7d: 57,
      active_prev_7d: 53,
      anchor_waiting: 28,
      jobs_waiting: 3,
      jobs_stuck: 0,
      errors_24h: 0,
    },
    funnel: { accounts: 145, first_check: 61, first_signed_receipt: 48, made_public: 19 },
    sources: [
      { source: "notion", checks_7d: 70, checks_30d: 300, checks_90d: 900 },
      { source: "shopify", checks_7d: 0, checks_30d: 0, checks_90d: 0 },
      { source: "wordpress", checks_7d: 21, checks_30d: 90, checks_90d: 270 },
    ],
    apart: { test_orgs: 4, sandbox_accounts: 11, checks: 3206 },
  };
}
