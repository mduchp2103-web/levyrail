#!/bin/sh
set -eu
cd "$(dirname "$0")"
if [ "$#" -ne 1 ] || [ ! -d "$1" ]; then
  printf '%s\n' 'Usage: ./check-stack.sh .seed/run.<id>' >&2
  exit 1
fi
seed_run=$1
ca=.seed/https/ca.crt
for site in a b; do
  case "$site" in
    a) port=8443 ;;
    b) port=8444 ;;
  esac
  host="wp-$site.localhost"
  url="https://$host:$port"
  file="$seed_run/site-$site.txt"
  user=$(sed -n 's/^TECHNICAL_USER=//p' "$file")
  password=$(sed -n 's/^APPLICATION_PASSWORD=//p' "$file")
  draft=$(sed -n 's/^DRAFT_ID=//p' "$file" | head -n 1)

  rest=$(printf 'user = "%s:%s"\n' "$user" "$password" |
    curl -q --config - --fail --silent --show-error --max-time 10 --cacert "$ca" \
      --resolve "$host:$port:127.0.0.1" --noproxy "$host" \
      "$url/wp-json/wp/v2/posts/$draft?context=edit")
  printf '%s\n' "$rest" | node -e '
    const post = JSON.parse(require("node:fs").readFileSync(0, "utf8"))
    const [origin, draftId] = process.argv.slice(1)
    if (post.status !== "draft" || String(post.id) !== draftId ||
        new URL(post.link).origin !== origin) {
      console.error(origin + " REST response did not match the expected draft")
      process.exit(1)
    }
    console.log(origin + " authenticated REST draft read OK")
  ' "$url" "$draft"

  page=$(curl -q --fail --silent --show-error --max-time 10 --cacert "$ca" \
    --resolve "$host:$port:127.0.0.1" --noproxy "$host" "$url/levyrail-https-check/")
  printf '%s\n' "$page" | grep "Levyrail HTTPS check $site" >/dev/null
  printf '%s anonymous public permalink OK\n' "$url"
done
