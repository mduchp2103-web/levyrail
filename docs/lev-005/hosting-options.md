# LEV-005 hosting options

**Recommendation: Render Hobby in Frankfurt.** Budget about **$36/month** for a
paid web service, a separate always-on worker and managed PostgreSQL 17. Prices
and provider features below were checked on **2026-11-25**. [Render pricing](https://render.com/pricing) · [Render regions](https://render.com/docs/regions) · [PostgreSQL 17 support](https://render.com/changelog/postgresql-17-is-now-available-for-render-postgres-databases) · [Background workers](https://render.com/docs/background-workers)

## What the estimate covers

Assume 10 customers, 20 WordPress sites and a few hundred actions a month. Price
one API and one worker running all month, up to 10 GB of database storage and
5 GB of public application egress. The API and dashboard share an origin in this
estimate. These are sizing assumptions to validate on staging. Prices are in USD
before tax, domain registration, Anthropic usage, external log retention and any
separate off-provider backup storage. Availability targets assume one API
instance and one worker. Managed database recovery and application uptime are
separate decisions.

Use an EU location for compute and the database, check where backups and logs
are stored, and review the provider's data processing terms before onboarding.
Confirm the data sent to WordPress and Anthropic separately. Keep request
bodies, prompts and credentials out of application logs. Fly's edge can
terminate TLS outside the workload region, and Railway says its application,
deploy, build and HTTP logs are stored in the US even for EU deployments.
Render documents same-region database backups. Render's log storage location
and a contractual EU-only processing commitment are **unverified**.
Sources checked 2026-11-25.
[Fly security questionnaire](https://fly.io/legal/security-questionnaire/) ·
[Railway staff on residency](https://station.railway.com/questions/data-residency-storage-region-for-volu-f90b5ca6) ·
[Render recovery](https://render.com/docs/postgresql-backups) · [Render DPA](https://render.com/dpa) · [Anthropic data residency](https://platform.claude.com/docs/en/manage-claude/data-residency)

## Hetzner VPS and DigitalOcean managed PostgreSQL

- **Cost and region.** **$22.24/month** from a Hetzner **CX23** in Nuremberg or
  Falkenstein ($6.49) plus Primary IPv4 ($0.60), and DigitalOcean **Standard
  Edition single-node 1 GiB** managed PostgreSQL in Frankfurt FRA1 ($15.15 on
  the pricing table). DigitalOcean supports version 17, takes daily backups and
  retains WAL for seven-day PITR. Single-node sizing has no standby failover.
  Checked 2026-11-25. [Hetzner price list](https://docs.hetzner.com/general/infrastructure-and-availability/price-adjustment/) ·
  [Primary IP pricing](https://docs.hetzner.com/cloud/servers/primary-ips/overview/) ·
  [DigitalOcean pricing](https://www.digitalocean.com/pricing/managed-databases) ·
  [DB plan details](https://docs.digitalocean.com/products/databases/postgresql/details/pricing/) ·
  [FRA1 availability](https://docs.digitalocean.com/platform/regional-availability/) ·
  [Version selection](https://docs.digitalocean.com/products/databases/postgresql/how-to/create/) ·
  [Backup and PITR](https://docs.digitalocean.com/products/databases/postgresql/details/features/)
- **Deployment and operations.** Run API and worker as separate Compose containers
  with restart policies, and use Caddy for the public domain and TLS. Allow
  outbound TCP 443 to WordPress and Anthropic. Pass secrets as environment
  variables from files protected on the VPS. Use a GitHub release workflow to
  build images from its commit SHA and deploy the resulting digests. Use
  `docker compose logs` and configure rotation. The cross-provider DB
  connection uses certificate-verified TLS and DigitalOcean trusted sources
  restricted to the VPS IP. Checked 2026-11-25.
  [Compose production](https://docs.docker.com/compose/how-tos/production/) ·
  [Docker networking](https://docs.docker.com/engine/network/) ·
  [Compose environment](https://docs.docker.com/compose/how-tos/environment-variables/set-environment-variables/) ·
  [Compose logs](https://docs.docker.com/reference/cli/docker/compose/logs/) ·
  [Caddy HTTPS](https://caddyserver.com/docs/automatic-https) ·
  [GitHub release event](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#release) ·
  [DigitalOcean TLS and trusted sources](https://docs.digitalocean.com/products/databases/postgresql/how-to/secure/)
- **Founder effort and lock-in (assessment).** Highest effort at 10 hours/week.
  Own OS patches, firewall, proxy, log retention, deploy recovery and two vendor
  accounts. Lowest app-host lock-in because Compose and images can move to
  another VM. DigitalOcean's managed restore workflow stays provider-specific.

## Fly.io

- **Cost and region.** About **$56.36 per 30 days** in Frankfurt using two
  **shared-cpu-1x / 1 GB Fly Machines** ($7.73 each), **Managed Postgres Basic**
  ($38), 10 GB database storage ($2.80) and 5 GB EU public egress ($0.10).
  Fly offers PostgreSQL 17. Select an **MPG v2** cluster and confirm the
  recovery window after provisioning. Fly documents rolling backups retained
  for ten days and PITR into a new v2 cluster. Checked 2026-11-25.
  [Fly pricing and Frankfurt example](https://docs.fly.io/about/pricing) ·
  [Managed Postgres plans and regions](https://fly.io/mpg/) ·
  [PostgreSQL 17 announcement](https://community.fly.io/t/you-asked-and-we-shipped-postgres-17-on-mpg/26430) ·
  [PITR and version scope](https://fly.io/changelog/managed-postgres-point-in-time-restore/)
- **Deployment and operations.** Run one web and one worker Machine in
  Frankfurt. Attach HTTP only to the web process, keep a web Machine running
  and give the worker no auto-stopping service. Fly supports custom domains
  with managed TLS, outbound networking for WordPress and Anthropic, and secrets
  injected as environment variables. Use the GitHub release SHA as the checkout
  for `fly deploy` in the GitHub workflow. Stream stdout and stderr using
  `fly logs`. Checked 2026-11-25.
  [Process groups and secrets](https://www.fly.io/learn/background-workers/) ·
  [Custom domains](https://docs.fly.io/networking/custom-domain) ·
  [Egress](https://docs.fly.io/networking/egress-ips) ·
  [GitHub deployments](https://docs.fly.io/launch/continuous-deployment-with-github-actions) ·
  [Fly logs CLI](https://fly.io/docs/flyctl/logs/)
- **Founder effort and lock-in (assessment).** Moderate effort for Machine
  counts, region settings, restart behavior and restore drills. Containers and
  logical dumps are portable. Moving away means replacing Fly process
  configuration, network and managed recovery.

## Railway

- **Cost and region.** About **$33.15/month** on **Pro** in EU West
  (Amsterdam) for the API, worker and one Railway PostgreSQL node. This is a
  usage estimate, not a quote. Model 2.5 GB average RAM ($25), 0.3 average vCPU
  ($6), 10 GB provisioned volume ($1.50), 10 GB total service egress including
  archive uploads ($0.50), and 10 GB-month PITR bucket storage ($0.15). The $20
  Pro minimum counts toward usage. HA add-on capacity is outside this estimate.
  Checked 2026-11-25. [Railway pricing](https://docs.railway.com/pricing/plans) ·
  [Bucket billing](https://docs.railway.com/storage-buckets/billing) ·
  [Regions](https://docs.railway.com/deployments/regions)
- **Database and recovery.** Railway maintains its PostgreSQL template and
  database image, including a PG17 image. Confirm PG17 on the supported template
  path before launch. A custom image override can shift support responsibility to
  the operator. Enable PITR explicitly. Railway documents weekly full and daily
  differential backups plus continuous WAL archiving, with approximately four
  weeks of retained full backups. Single-node databases support PITR. HA and
  major upgrades are operator choices. Checked 2026-11-25.
  [Management scope](https://docs.railway.com/databases) ·
  [PostgreSQL template](https://docs.railway.com/databases/postgresql) ·
  [PG17 image](https://github.com/railwayapp-templates/postgres-ssl) ·
  [PITR](https://docs.railway.com/volumes/point-in-time-recovery) ·
  [Recovery guide](https://railway.com/guides/postgres-backups-restores)
- **Deployment and operations.** Run paid services for API and worker, with
  sleeping disabled and public networking only on the API. Railway manages
  TLS for custom domains and supports outbound networking for WordPress and
  Anthropic. Use service variables for secrets, the API's `commitSha` to deploy
  both GitHub-connected services, and the dashboard or CLI for logs. Checked
  2026-11-25. [Always-on paid services](https://docs.railway.com/pricing/free-plan) ·
  [Domains and HTTPS](https://docs.railway.com/networking/domains/working-with-domains) ·
  [Outbound networking](https://docs.railway.com/networking/outbound-networking) ·
  [Environment variables](https://docs.railway.com/variables) ·
  [Deploy by SHA](https://docs.railway.com/integrations/api/manage-services) ·
  [Logs](https://docs.railway.com/observability/logs)
- **Founder effort and lock-in (assessment).** Low app setup effort, with extra
  work to enable and test recovery, monitor actual resource use and ensure logs
  contain no customer data. Containers and logical dumps are portable. Railway
  variables, domains and the PITR bucket workflow need replacement on exit.

## Render

- **Cost and region.** About **$36/month** in Frankfurt on **Hobby**, with one
  paid **Starter (0.5c-512mb)** web service ($7), one **Starter (0.5c-512mb)**
  background worker ($7), and managed PostgreSQL 17 **Basic-1gb (0.5c-1g)**
  ($19), allowing up to $3 for 10 GB at $0.30/GB. The published Hobby allowance
  covers the modeled 5 GB of bandwidth. Paid databases have continuous backups
  in the same region and a three-day Hobby PITR window. Checked 2026-11-25.
  [Render pricing](https://render.com/pricing) · [Compute plan names](https://render.com/docs/compute-plans) ·
  [Frankfurt](https://render.com/docs/regions) ·
  [PostgreSQL 17](https://render.com/changelog/postgresql-17-is-now-available-for-render-postgres-databases) ·
  [Backup and PITR](https://render.com/docs/postgresql-backups)
- **Deployment and operations.** Run the always-on worker as a dedicated
  background service with the API as a paid web service. Render handles TLS
  for the custom domain. Services have outbound connectivity for WordPress and
  Anthropic. Use Render's environment secrets and deploy both Git-backed
  services by the release commit SHA with auto-deploy disabled. Hobby retains
  service logs for seven days. Checked 2026-11-25.
  [Background workers](https://render.com/docs/background-workers) ·
  [Custom domains](https://render.com/docs/custom-domains) ·
  [Outbound networking](https://render.com/docs/outbound-ip-addresses) ·
  [Secrets](https://render.com/docs/configure-environment-variables) ·
  [Deploy by SHA](https://render.com/docs/deploys) · [Logs and retention](https://render.com/docs/logging)
- **Founder effort and lock-in (assessment).** Lowest ongoing effort in this
  comparison. Budget founder time for migration and restore drills, application
  alerts and coordinating API and worker release versions. Containers and
  logical dumps are portable. Service definition, deploy hooks and managed
  recovery are Render-specific.

## Decision and what would change it

Choose **Render Hobby in Frankfurt** for the beta. The roughly $36 bill leaves
room inside the $30–60 budget and buys a dedicated worker, predictable compute,
managed database recovery and deploy-by-SHA without a VPS patching schedule.
Before onboarding, run migrations using a dedicated migration role, verify
`levyrail_app` grants and RLS with two tenants, test a PITR restore, and check
WordPress and Anthropic HTTPS egress from the worker. These are rollout checks.
The managed database role setup and 512 MB runtime sizing are **unverified**
against a deployed Levyrail stack. Sources checked 2026-11-25.
[Render pricing](https://render.com/pricing) · [Recovery](https://render.com/docs/postgresql-backups) ·
[Deploys](https://render.com/docs/deploys) · [PostgreSQL role privileges](https://www.postgresql.org/docs/17/sql-createrole.html)

Reopen the choice if the database needs a longer recovery window, measured
compute pushes the bill above $60, the provider cannot support the required
role separation, or a customer needs a contractual EU-only log or processing
commitment. If week-long PITR is the only gap, compare the upgraded Render
workspace quote against Fly Basic or Hetzner with DigitalOcean. If the founder
can reliably own server maintenance, the Hetzner split stack saves about
$14/month at the modeled size. Sources checked 2026-11-25.
[Render recovery windows](https://render.com/docs/postgresql-backups) ·
[Fly Managed Postgres](https://fly.io/mpg/) ·
[Hetzner pricing](https://docs.hetzner.com/general/infrastructure-and-availability/price-adjustment/) ·
[DigitalOcean pricing](https://www.digitalocean.com/pricing/managed-databases)
