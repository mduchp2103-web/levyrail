# ADR-001b — Local WordPress sites and the HTTPS rule

- Status: **Accepted**, amended by ADR-001c §4 (amends ADR-001 §8; Brief 22 A5)
- Date: 2026-11-24
- Ticket: LEV-003 · F-IDs: F04

## Context

- `cms_sites.base_url` has `CHECK (base_url ~ '^https://…')` (migration 0013) and ADR-001 §8
  makes the verifier refuse private, loopback and link-local addresses after DNS resolution.
- The local stack in `infra/` serves its two WordPress sites over loopback HTTP. LEV-003 tests
  and the compose smoke need to publish and verify against them.

## Decision

1. **No schema change.** The HTTPS CHECK stays for every environment. Local sites are reached
   through a reverse proxy with a development CA (`infra/`, Codex); the worker and API trust it
   through `NODE_EXTRA_CA_CERTS`.
2. **Dev-only address allowance.** `LEVYRAIL_DEV_PRIVATE_HOSTS` is a comma-separated list of
   exact host names (no wildcards, no IPs). For those hosts only, the adapter's site guard and
   the verifier's public check accept a private or loopback address. Every other ADR-001 §8 rule
   still applies (allowlist, ≤ 3 redirects each re-checked, 10 s, 2 MB, markers).
3. **Never in staging or production.** API and worker refuse to start when
   `LEVYRAIL_DEV_PRIVATE_HOSTS` is set and `LEVYRAIL_ENV` is `production` or `staging` (or
   unset: the default environment is `production`).
4. **Visible in evidence.** A public check that used the allowance records
   `address_class: "dev_allowed"`; such evidence never appears in a public receipt (LEV-005).

## Rejected

- Allowing `http://` in the CHECK for loopback and compose service hosts behind an API flag: the
  database cannot see the flag, so any insert path that skips the API would get an `http://`
  site in production; the verifier would still need an address exception.

## Acceptance

- Worker start with `LEVYRAIL_ENV=production` and `LEVYRAIL_DEV_PRIVATE_HOSTS` set → refuses.
- Verifier with a host resolving to `127.0.0.1`: `blocked_address` without the allowance; passes
  the address rule with the host listed and `LEVYRAIL_ENV=development`.
- Inserting `http://…` into `cms_sites` still fails in every environment.
