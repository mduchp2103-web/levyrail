# Levyrail local integration stack

Copy `.env.example` to `.env` in this directory and fill in the three database passwords. Run `docker compose up -d --wait` and `./seed-wordpress.sh 3`. The seed adds three empty-content drafts per site and writes post IDs and per-site credentials into a private, Git-ignored directory printed at the end. Re-running adds fresh drafts and application passwords. Revoke old application passwords when they are no longer needed.

Site A and site B use separate WordPress volumes and table prefixes within the local MariaDB service. Post IDs can overlap across sites. The technical users have the Author role and own their draft pools. PostgreSQL 17 is exposed to the host on loopback for app development. Use a separate, restricted runtime role once application migrations are installed.

The default endpoints use loopback HTTP for local development. WordPress enables Application Passwords in its local environment. To use local HTTPS, put a reverse proxy with trusted development certificates in front of both sites, set `WORDPRESS_A_URL` and `WORDPRESS_B_URL` to their HTTPS origins before seeding, and configure WordPress to recognize HTTPS behind the trusted proxy. Ensure the host and worker can resolve both origins, and trust the same development CA. Keep the loopback ports private.

The `action-control` profile reserves API and worker service names for LEV-002/003 images. Set `LEVYRAIL_API_IMAGE`, `LEVYRAIL_WORKER_IMAGE` and `LEVYRAIL_DATABASE_URL` before enabling it. The Postgres hostname from those containers is `postgres`. Supply CMS credentials through the server credential resolver using distinct references for each site.

Staging and production must use HTTPS. Loopback HTTP works only because `WP_ENVIRONMENT_TYPE=local` enables Application Passwords locally.

## HTTPS for the local LEV-003 smoke

Run `./setup-wordpress-https.sh` once from `infra/` to generate a local CA and server certificate under the ignored `.https/` directory. To rotate the certificate, stop the proxy and move that directory aside before rerunning the script.

For a fresh local stack, set these values in the ignored `.env` before seeding:

```dotenv
COMPOSE_FILE=docker-compose.yml:docker-compose.https.yml
WORDPRESS_A_URL=https://wp-a.localhost:8443
WORDPRESS_B_URL=https://wp-b.localhost:8444
```

Run `docker compose up -d --wait` followed by `./seed-wordpress.sh 3`. If the OS resolver does not resolve the two names, map them to `127.0.0.1` in your local hosts file. Verify each TLS endpoint with `curl --cacert .https/ca.pem https://wp-a.localhost:8443/wp-json/` and the equivalent command for site B.

For API and worker processes on the host, set `NODE_EXTRA_CA_CERTS` to the absolute path of `.https/ca.pem`, `LEVYRAIL_ENV=development`, and `LEVYRAIL_DEV_PRIVATE_HOSTS=wp-a.localhost,wp-b.localhost`. The Compose override mounts the CA read-only for the API and worker, sets the development environment variables, and adds both names as proxy aliases on the Compose network.
