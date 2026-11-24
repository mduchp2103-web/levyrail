# Levyrail local integration stack

Copy `.env.example` to `.env` in this directory and fill in the three database passwords. Run `docker compose up -d --wait` and `./seed-wordpress.sh 3`. The seed adds three empty-content drafts per site and writes post IDs and per-site credentials into a private, Git-ignored directory printed at the end. Re-running adds fresh drafts and application passwords. Revoke old application passwords when they are no longer needed.

Site A and site B use separate WordPress volumes and table prefixes within the local MariaDB service. Post IDs can overlap across sites. The technical users have the Author role and own their draft pools. PostgreSQL 17 is exposed to the host on loopback for app development. Use a separate, restricted runtime role once application migrations are installed.

The default endpoints use loopback HTTP for local development. WordPress enables Application Passwords in its local environment. To use local HTTPS, put a reverse proxy with trusted development certificates in front of both sites, set `WORDPRESS_A_URL` and `WORDPRESS_B_URL` to their HTTPS origins before seeding, and configure WordPress to recognize HTTPS behind the trusted proxy. Ensure the host and worker can resolve both origins, and trust the same development CA. Keep the loopback ports private.

The `action-control` profile reserves API and worker service names for LEV-002/003 images. Set `LEVYRAIL_API_IMAGE`, `LEVYRAIL_WORKER_IMAGE` and `LEVYRAIL_DATABASE_URL` before enabling it. The Postgres hostname from those containers is `postgres`. Supply CMS credentials through the server credential resolver using distinct references for each site.

Staging and production must use HTTPS. Loopback HTTP works only because `WP_ENVIRONMENT_TYPE=local` enables Application Passwords locally.
