# ADR-003 — Hosting for the beta

- Status: **Accepted** (founder decision of 2026-11-25; Brief 27)
- Date: 2026-11-25
- Ticket: LEV-005 · F-IDs: F07
- Source: `docs/lev-005/hosting-options.md` (Codex, #96), checked 2026-11-25

## Context

ADR-001 §12 left "where API, worker and Postgres run" to LEV-005. The beta needs an always-on
API, a separate always-on worker (the lease and recovery rules of ADR-001a and ADR-001c assume
the worker keeps polling) and managed PostgreSQL 17 with point-in-time recovery, in the EU,
inside a budget of about $30–60 a month, with the least operations work for one founder.

## Decision

- **Render, region Frankfurt, workspace Hobby.**
  - API: web service, plan **Starter** (0.5 CPU, 512 MB).
  - Worker: **background worker**, plan **Starter**; no HTTP port.
  - Database: **Render Postgres 17, Basic-1gb**, same region.
- **Deploys by release SHA, auto-deploy off.** API and worker are deployed from the same commit;
  the release SHA is the one recorded for blueprint §8.
- Secrets (database URL, API key pepper, `LEVYRAIL_CRED_<REF>` until LEV-007, Anthropic key from
  LEV-004) only as Render environment secrets. `LEVYRAIL_ENV=production`; the development
  variables of ADR-001b/001c are never set (the API and worker refuse to start if they are).
- The deploy configuration (`render.yaml` or equivalent) is written in LEV-005, not here.

## Why

- About **$36/month** at the modelled size (10 customers, 20 sites, a few hundred actions a
  month): inside the budget, with a dedicated worker and predictable compute.
- Managed database with continuous same-region backups and PITR, managed TLS for the custom
  domain, outbound HTTPS for WordPress and Anthropic, deploy by SHA — without a VPS to patch.
- The lowest ongoing effort of the four options compared; containers and logical dumps stay
  portable.

## Checks before the first customer

Each is done on the deployed stack and recorded (commit SHA, date, result) in the LEV-005
release evidence. A failed check blocks onboarding.

1. **Separate migration role.** Migrations run with a dedicated owner role; the API and worker
   connect as a login role that is a member of `levyrail_app` only (no owner, no `BYPASSRLS`,
   no `CREATEROLE`). Confirm Render Postgres allows this role split.
2. **`levyrail_app` grants and RLS with two tenants.** On the deployed database, the
   real-Postgres test group (or a smoke derived from it) passes with two orgs and two sites:
   each tenant sees only its rows; append-only tables refuse UPDATE/DELETE.
3. **PITR restore drill.** Restore to a new database at a chosen time; the restored copy passes
   `infra/backup/verify-restore.sh` checks (migration hashes, RLS flags, append-only triggers,
   row counts). Note the measured restore time.
4. **Outbound HTTPS from the worker** to both demo WordPress sites and to the Anthropic API,
   with certificate verification and no development CA.
5. **Logs carry no customer content.** Request bodies, snapshot title/content, prompts, model
   output and credentials are absent from API and worker logs (check a full demo run's logs).
   Render keeps Hobby service logs for seven days.

## When to reopen this decision

- The database needs a recovery window longer than Hobby's three-day PITR (then first compare
  the upgraded Render workspace with Fly Managed Postgres or Hetzner + DigitalOcean);
- measured compute pushes the bill above about $60 a month;
- Render cannot support the role separation of check 1;
- a customer needs a contractual EU-only commitment for logs or processing (Render's log storage
  location is unverified in the source);
- the founder can reliably own server maintenance (the Hetzner split stack saves about $14 a
  month at the modelled size).

## Personal data leaves the EU host anyway

Customer content (prompts, generated titles and bodies) is sent to **Anthropic**, a US company,
from LEV-004. Hosting in Frankfurt does not change that: a **DPA with Anthropic and Standard
Contractual Clauses (or another valid transfer mechanism)** are required wherever Levyrail is
hosted, and the beta's privacy notice and DPA must name Anthropic as a sub-processor.
**Question for the lawyer:** which transfer mechanism and Anthropic terms (including data
retention settings) are needed for EU customers' content, and what the customer-facing DPA and
sub-processor list must say about it. This question belongs in `docs/lev-010/` (Codex's area);
it is raised as a request on the LEV-010 documents rather than edited here.
