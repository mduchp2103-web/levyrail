#!/bin/sh
set -eu
cd "$(dirname "$0")"
count=${1:-3}
case "$count" in
  ''|0|*[!0-9]*) printf '%s\n' 'Usage: ./seed-wordpress.sh [positive draft count]' >&2; exit 1 ;;
esac

umask 077
./setup-https.sh
seed_run=$(mktemp -d .seed/run.XXXXXX)
docker compose up -d --wait mariadb wordpress-a wordpress-b proxy >&2

for site in a b; do
  docker compose run --rm -T --entrypoint sh "cli-$site" -s -- "$site" "$count" > "$seed_run/site-$site.txt" <<'WP'
set -eu
site=$1
count=$2
attempt=0
until [ -s wp-config.php ] && wp core version >/dev/null 2>&1; do
  attempt=$((attempt + 1))
  [ "$attempt" -lt 60 ] || exit 1
  sleep 1
done
if ! wp core is-installed >/dev/null 2>&1; then
  admin_password=$(php -r 'echo bin2hex(random_bytes(24));')
  wp core install --url="$SITE_URL" --title="Levyrail $site" --admin_user=levyrail_admin \
    --admin_password="$admin_password" --admin_email="admin-$site@example.invalid" --skip-email >&2
  printf 'ADMIN_PASSWORD=%s\n' "$admin_password"
fi
wp option update home "$SITE_URL" >&2
wp option update siteurl "$SITE_URL" >&2
wp rewrite structure '/%postname%/' >&2
if ! wp user get levyrail_technical --field=ID >/dev/null 2>&1; then
  wp user create levyrail_technical "technical-$site@example.invalid" --role=author --porcelain >&2
fi
technical_id=$(wp user get levyrail_technical --field=ID)
password=$(wp user application-password create levyrail_technical "Levyrail local $(date +%s)" --porcelain)
printf 'SITE_URL=%s\nTECHNICAL_USER=levyrail_technical\nAPPLICATION_PASSWORD=%s\n' "$SITE_URL" "$password"
if [ -z "$(wp post list --post_type=post --post_status=publish --name=levyrail-https-check --field=ID)" ]; then
  wp post create --post_type=post --post_status=publish --post_name=levyrail-https-check \
    --post_title="Levyrail HTTPS check $site" --post_content="Local HTTPS smoke check." \
    --post_author="$technical_id" --porcelain >/dev/null
fi
i=1
while [ "$i" -le "$count" ]; do
  post_id=$(wp post create --post_type=post --post_status=draft --post_title="Levyrail draft $site $i" \
    --post_content='' --post_author="$technical_id" --porcelain)
  printf 'DRAFT_ID=%s\n' "$post_id"
  i=$((i + 1))
done
WP
done
printf 'Seed output saved under %s\n' "$seed_run"
