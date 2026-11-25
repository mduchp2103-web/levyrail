# LEV-005 demo recording runbook

This runbook describes a planned recording. Compose can start and seed WordPress and PostgreSQL today. The full action-control take requires the release components below. Use the release SHA for the public deployment and the isolated local recording stack.

## Before recording

| Dependency                                                                     | Required evidence                                                                                                                                                                                                                                                                                                             |
| ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Available on main** — base Compose and draft seeding                         | Two distinct local WordPress sites, private seed output, and PostgreSQL 17. Confirm site plus post ID for each draft because the sites may assign the same numeric post ID.                                                                                                                                                   |
| **Planned / unmerged at draft baseline** — LEV-002b action routes and receipts | Real API and generated client support opening a workflow, proposing, human approval, and reading state and the private receipt. See [#91](https://github.com/mduchp2103-web/levyrail/pull/91) for the write routes.                                                                                                           |
| **Planned / unmerged** — LEV-003 adapter, worker and verifier                  | Compatible API/worker images and migrations, credential resolver, worker polling, verified HTTPS to each site, and both stored verifier results. See [adapter #77](https://github.com/mduchp2103-web/levyrail/pull/77), [worker #92](https://github.com/mduchp2103-web/levyrail/pull/92), and [the spec](../lev-003/spec.md). |
| **Planned** — LEV-004 model gateway and metering                               | A configured model, budget and price version, real usage from the provider, and a traceable metered cost. An estimate or pending value cannot substitute for the release evidence.                                                                                                                                            |
| **Planned** — LEV-005 dashboard, public receipt and deployment                 | Signed-in review with an authorized approver, a scoped private receipt, and a public release projection that loads signed out. The public receipt links to the real published article. Keep development-allowance evidence out of the public projection.                                                                      |

Use one isolated Compose project with dedicated data for the recording. Agree on the release SHA, deployed URLs, CI URL and operator access before the take. Pick simple synthetic text and a WordPress theme that exposes the post identity marker. No production credentials, private receipts from other runs, or database passwords should appear in the capture.

## Bring up the local services

1. From the repo root, follow the [integration README](../../infra/README.md):

   ```sh
   cd infra
   cp .env.example .env
   # Fill in the three local database passwords in .env.
   docker compose up -d --wait
   ```

2. For action-control takes, configure the reverse proxy and trusted development certificates according to the integration README. Set `WORDPRESS_A_URL` and `WORDPRESS_B_URL` to their HTTPS origins before seeding, ensure the worker resolves both, and restart any service that consumes the changed configuration. Use `LEVYRAIL_ENV=development` only on the isolated local stack and list only the required exact hosts in `LEVYRAIL_DEV_PRIVATE_HOSTS` if they resolve privately. Keep HTTPS and certificate checks enabled. The public take uses the deployed site and ordinary trusted HTTPS. [ADR-001b](../adr/ADR-001b-local-https-sites.md) · [ADR-001c](../adr/ADR-001c-unknown-exits-and-dev-mode.md)

3. Seed from `infra/`:

   ```sh
   ./seed-wordpress.sh 3
   ```

   The seed reports a private directory with per-site credentials and draft IDs. Prepare separate unused drafts for success and invalidation.

4. **Depends on unmerged work.** Apply release migrations and provision the demo tenant, agent, human approver, site, draft records and distinct server-resolved credential references using the release provisioning instructions. Use a restricted runtime Postgres role. Set `LEVYRAIL_API_IMAGE`, `LEVYRAIL_WORKER_IMAGE` and `LEVYRAIL_DATABASE_URL` for the optional `action-control` profile. From the API and worker containers the database host is `postgres`. Once the images and all required configuration are available, start the profile from `infra/`:

   ```sh
   docker compose --profile action-control up -d --wait
   ```

   Verify the deployed demo separately. The local Compose profile reserves service names and does not supply a complete release deployment or dashboard.

## Record the two takes

1. **Success — depends on LEV-002b/003/004/005.** On the release deployment, open a fresh workflow, generate content and propose it for the assigned demo draft. Use fresh idempotency keys for the two create operations. In the dashboard, verify the target and text and approve the displayed snapshot while it is valid. Record one attempt, a published post at the expected ID, both verifier results, and the real metered model line on the same workflow receipt. Open the article and public receipt signed out. Capture the public view separately from the scoped private receipt.
2. **Invalidation — depends on LEV-002b/003/005.** On the isolated Compose stack, stop the worker before approval so it cannot claim the dispatch. From `infra/`, use `docker compose --profile action-control stop worker`. Approve a fresh proposal with time left before expiry. Save a change to the assigned WordPress draft before the worker's fresh read, keeping the post in draft status. Restart the worker with `docker compose --profile action-control start worker`. Capture authorization `INVALIDATED`, execution `NOT_STARTED`, the reason in the receipt, and the draft still unpublished. Verify there is no publish attempt. If this order cannot be reproduced, discard the take and start with a fresh draft.
3. Capture the exact release CI run and related PRs. Save the recording in the order in the [video script](video-script.md).

## Reset between takes

- Preserve release evidence before resetting. Do not reuse a workflow, an idempotency key, a still-assigned draft or an old approval for a new take.
- Use an unused seeded draft or rerun `./seed-wordpress.sh 3` from `infra/`, then register the new IDs through the release provisioning path. Reseeding adds drafts and Application Passwords. Update the per-site credential references as needed and revoke retired Application Passwords in WordPress.
- For a clean restart of **disposable local data only**, first confirm the active Compose project and its volumes are the dedicated recording stack. `docker compose --profile action-control down --volumes` deletes that project's local Postgres, MariaDB and WordPress volumes. Repeat setup, seeding and the release provisioning steps. Keep the deployed article and receipt used as public evidence.

## Release evidence checklist

- [ ] Public demo URL loads the deployed dashboard/API-backed public receipt and sample article. Public visitors have read access, and publishing requires operator access on the live PostgreSQL-backed deployment.
- [ ] One real end-to-end WordPress run shows the agent proposal, dashboard approval, published article, independent verification and cost traceable to actual usage.
- [ ] English README, architecture diagrams and roughly two-minute video reference the same demo. When moving the README to the repository root, update its relative links.
- [ ] Acceptance tests pass for edits after approval, budget limits, duplicates, cross-tenant reads, write-then-timeout recovery, and expiry with a reservation. Keep the fixture evidence distinct from the real WordPress smoke.
- [ ] CI is green on the release SHA. Record the date, exact commands, run link, smoke URLs and PR links.

[Blueprint §§7–8](../LEVYRAIL_FINAL_VI.md) · [Dashboard screen specification](dashboard-screens.md)
