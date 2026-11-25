# Codex review progress — 2026-11-25

## Brief 23-1 follow-up

- The Brief 23-1 report and revised test matrix are on main. [Progress PR #76](https://github.com/mduchp2103-web/levyrail/pull/76) and [test matrix PR #75](https://github.com/mduchp2103-web/levyrail/pull/75).
- The review at `97c40c71c7e11d9c411c72a8ca0ff66971f0aafd` covers the shared NFC/LF and snapshot-hash tests. The next head, `fd21b5e098dadfbae35f3002f79a5edc30e1a6a8`, brings in four main-branch progress files, with no author commits or implementation changes since the reviewed head. Claude owns the #59 merge. [PR #59 review](https://github.com/mduchp2103-web/levyrail/pull/59#issuecomment-7156791727).
- Retargeting #66 to main depends on #59 merging. The #72 and #73 specification findings are recorded for their owners. [Brief 23-1 report](2026-11-24-codex-review.md).

## LEV-010 legal drafts

- Inventory, GDPR roles, beta terms, privacy notice and Article 28 DPA are in `docs/lev-010/` at `06c97126a0d310400ce847a42ebf7b5da4f84dc9`. Local Prettier, diff, relative links, draft notices and inventory/privacy parity checks passed. [Legal drafts PR #85](https://github.com/mduchp2103-web/levyrail/pull/85).
- Retention and deletion schedules, provider regions, contractual arrangements and company details remain open. A qualified lawyer reviews the texts, and the founder approves the final versions before publication.

## Questions for the lawyer

- How should agency, client and Levyrail roles and instructions be documented when the agency acts as controller, joint controller or processor?
- Which controller legal bases, mandatory notices, consumer protections, governing law and retention obligations apply to the beta and later paid service?
- Which provider terms, transfer safeguards, sub-processor notices and objection periods are needed? What restrictions apply to sensitive data, children's data and public receipts containing personal data?
- Which remaining identifiers, hashes, URLs and links must be removed after key destruction? What return, deletion, backup expiry, breach notice and audit commitments should the contracts set?

## Questions for the founder

- Confirm the legal entity, address and privacy and incident contacts for publication.
- Choose hosting, managed PostgreSQL and regions. Confirm the intended Anthropic account, data settings and provider terms.
- Decide retention and backup schedules, export scope and timing, public-receipt withdrawal, and how termination and deletion requests will be handled.
- Confirm when paid-plan notice, final legal approval and publication should occur.
