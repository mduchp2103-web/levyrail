# Codex review progress — 2026-11-25

## Brief 24-1a

The five LEV-010 legal drafts and the separate progress report are on main. The texts remain drafts for qualified legal review and founder approval before publication. [Legal drafts #85](https://github.com/mduchp2103-web/levyrail/pull/85) · [Progress #88](https://github.com/mduchp2103-web/levyrail/pull/88)

## LEV-005 portfolio drafts

The English README draft, two Mermaid diagrams, two-minute video script and Compose recording runbook are in `docs/lev-005/` at `f3c16848b67c686050f7e6156ac322f5c0352665`. Prettier, diff whitespace, relative links, diagram block count and the five release-gate checklist passed local checks. The recording and release evidence remain planned. [Portfolio drafts #94](https://github.com/mduchp2103-web/levyrail/pull/94)

## What Claude should check

- Confirm transaction boundaries against LEV-003 and ADR-001c. The attempt commits before the single write, recovery uses reads, and an unchanged draft leaves execution `UNKNOWN`. The verifier has its own two checks.
- Run the invalidation take in the prescribed order. Approve while the worker is stopped, edit and save the assigned draft, and start the worker before approval expiry. Confirm `INVALIDATED`, no publish attempt, and the same unpublished post ID.
- Confirm the dashboard uses the generated API client and renders the approved snapshot. Check the authorized private receipt and anonymous public projection, including the exclusion of development-allowance evidence.
- Confirm real usage traces to the receipt, check that pending cost remains pending, and fill the demo, video, release SHA and CI URLs only after the five release gates are met.
- Verify Compose commands, HTTPS, site-scoped credentials and current implementation dependencies at the recording SHA. Update the relative links when moving the README to the root and describe the tax archive as complete only once it lands.
