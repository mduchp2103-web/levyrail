# Levyrail local integration stack

From `infra/`, copy `.env.example` to `.env` and fill in the three database passwords.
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

The `action-control` profile reserves API and worker service names for
LEV-002/003 images. Set `LEVYRAIL_API_IMAGE`, `LEVYRAIL_WORKER_IMAGE` and
`LEVYRAIL_DATABASE_URL` before enabling it. The PostgreSQL hostname inside
Compose is `postgres`. Compose validates required development variables when
reading the file, including for the default stack. Use a separate, restricted runtime role once
the application migrations are installed. Supply CMS credentials through the
server credential resolver using distinct references for each site.
