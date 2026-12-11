# Levyrail local integration stack

From `infra/`, copy `.env.example` to `.env` and fill in the three database passwords (letters and
digits only: `POSTGRES_PASSWORD` also goes into a URL). The `action-control` profile below needs a
fourth, `LEVYRAIL_RUNTIME_ROLE_PASSWORD`, and a fifth, different one, `LEVYRAIL_WORKER_RUNTIME_ROLE_PASSWORD` (the worker's own login, ADR-015 §2.4).
Set `LEVYRAIL_DEV_CA_PATH` to the absolute path of `.seed/https/ca.crt` in
this directory. Run `pwd` from `infra/` to get the absolute directory. The setup
uses Docker Compose and OpenSSL.

```sh
./setup-https.sh
docker compose up -d --wait
./seed-wordpress.sh 3
```

The proxy serves site A at `https://wp-a.localhost:8443` and site B at
`https://wp-b.localhost:8444`. All published ports bind to `127.0.0.1`.
The setup script keeps the development CA and site certificates under Git-ignored
`.seed/https/`. The proxy mounts only the two site certificates and their keys.

The seed sets both WordPress URL options to the site's HTTPS origin, including on
existing volumes. Each site has its own volume, table prefix, Author account and
draft pool. The seed adds three drafts per site and saves their IDs and each
site's credentials in the private `.seed/run.*` directory it prints. It also
creates one public smoke-check post per site. Re-running adds fresh drafts and
Application Passwords. Revoke old Application Passwords when they are no longer
needed.

Before launching the API or worker with Node on the host, export the following
from `infra/`. The Compose profile sets the same development variables and
mounts the host file at the absolute container path in `NODE_EXTRA_CA_CERTS`.
The Compose network resolves both site
names to the proxy. For a host Node process, if your system resolver does not
resolve these names to loopback, add this entry to your local hosts file.

```text
127.0.0.1 wp-a.localhost wp-b.localhost
```

```sh
export NODE_EXTRA_CA_CERTS="$PWD/.seed/https/ca.crt"
export LEVYRAIL_ENV=development
export LEVYRAIL_DEV_PRIVATE_HOSTS=wp-a.localhost,wp-b.localhost
```

Staging and production must use HTTPS with their own trust configuration.
Keep the development CA and these development settings local.

## Verify both sites

Run the check from `infra/` with curl and Node installed. Pass the directory
printed by the seed. The REST
request reads a private draft with that site's Application Password. The public
request fetches the smoke-check permalink anonymously. The script uses
`curl --cacert .seed/https/ca.crt` for both reads and exits non-zero if a check fails.

```sh
./check-stack.sh .seed/run.REPLACE_ME
```

## API and worker

The `action-control` profile builds the images from the repository, one Dockerfile per service in
`infra/docker/` (the same files Render builds; the build context is the repository root):

| Service   | Dockerfile          | What it is                                                                           |
| --------- | ------------------- | ------------------------------------------------------------------------------------ |
| `migrate` | `tools.Dockerfile`  | one-off job: migrations as the owner, then creates and checks the runtime login role |
| `worker`  | `worker.Dockerfile` | dispatch, reconcile and verify jobs; waits for `migrate` to finish                   |
| `api`     | (next PR)           | name reserved until `apps/api/src/main.ts` is on `main`                              |

Set `LEVYRAIL_RUNTIME_ROLE_PASSWORD` and `LEVYRAIL_WORKER_RUNTIME_ROLE_PASSWORD` in `.env` (see
`.env.example`: letters and digits only, they go into URLs, and the two differ), then, from `infra/`:

```sh
docker compose --profile action-control up -d --build worker
```

Compose starts `postgres`, runs `migrate` to completion, then starts `worker`; both connect to
`postgres` inside the Compose network, `migrate` as the database owner and `worker` as
`levyrail_worker_runtime` (a member of `levyrail_worker` only, which reaches `levyrail_app`
through it; ADR-015 §2.4; the API's `levyrail_runtime` is a member of `levyrail_app` only). The images run TypeScript
with `tsx` (the repository has no build step) and run as the unprivileged `node` user. Supply CMS
credentials through the server credential resolver using distinct references for each site.
The development CA is mounted from the host, never copied into an image.

## Demo seed

`infra/seed/seed.ts` creates the internal demo client **EuroVN** and a sample workspace from
`infra/seed/demo.json`, idempotently and in one transaction, as the owner role (it is the second
command of the release job, `levyrail-migrate`). It only inserts: a name, a budget or a site address
already in the database is never changed, a draft that a workflow holds is never freed, and the
manifest's keys are immutable. A site's address and draft post ids come from the variables the
manifest names (`LEVYRAIL_DEMO_BLOG_URL`, `LEVYRAIL_DEMO_BLOG_DRAFTS`); a site without them is skipped,
and an address that differs from the one already seeded is refused. It runs only with
`LEVYRAIL_SEED_DEMO=true`. The seeded users have no `person_id`, so nobody can sign in as them by
magic link; a demo sign-in uses an address of its own, which creates a provisioned workspace.
Locally, after `docker compose --profile action-control up -d migrate`:
`docker compose --profile action-control run --rm -e LEVYRAIL_SEED_DEMO=true migrate tsx infra/seed/seed.ts`.
