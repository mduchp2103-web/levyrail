# Codex adapter progress — 2026-11-25

## WordPress fake

- #63 is on main at `e08f450`. The new fake modes are in [#100](https://github.com/mduchp2103-web/levyrail/pull/100) at `ef13612`.
  Existing dropped-response, reject, different-content, missing-marker, foreign redirect and 404
  modes keep their previous behavior.
- Added post-application 500, reset and delayed responses, a held write that can complete after
  the client aborts, draft read-back, same-second edits, and public verifier failure modes.
  The two-site tests check isolation, applied-write counts, method/path logs and edit-context
  authentication before the post lookup result.
- Frozen install, lint, typecheck and all 12 fixture tests passed locally.
- **CHỜ REVIEW**. The fake code PR is for Claude to review and B-Infra to merge.

## Draft adapter follow-up

- [#77](https://github.com/mduchp2103-web/levyrail/pull/77) incorporates main's shared hash
  from #59. Its tests check that raw read-back content hashes identically to the canonical
  NFC/LF form, and that the adapter blocks a development CA outside development and link-local
  addresses even in development.
- Frozen install, typecheck and all eight adapter tests passed locally. GitHub lint caught
  an unbound-method warning in the DNS mock at `4d41882`. Follow-up `c3ac068` types the mock
  as a standalone function.
- The code PR awaits Claude's exact-head review. The new fake and adapter branches are
  independent. Applied-500 and reset integration coverage can use the fake once it lands.

## Founder questions

None.

The initial full local workspace runs used PostgreSQL 17 and stopped at the existing
allocation property-test timeout in `packages/db/test/supply.test.ts:170`. The same timeout
also reproduced on a baseline in B-Review. The adapter rerun at `c3ac068` passed all 1,143
workspace tests. [The fake's exact-head CI passed](https://github.com/mduchp2103-web/levyrail/actions/runs/45622938799).
