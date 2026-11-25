#!/usr/bin/env bash
set -euo pipefail
umask 077

: "${PGDATABASE:?Set PGDATABASE to the Levyrail source database}"
recipient=${BACKUP_GPG_RECIPIENT:-}
if [[ -z $recipient && ${BACKUP_ALLOW_PLAINTEXT:-0} != 1 ]]; then
  echo 'Set BACKUP_GPG_RECIPIENT. Plaintext requires BACKUP_ALLOW_PLAINTEXT=1.' >&2
  exit 1
fi

infra=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
directory="$infra/.backups"
mkdir -p -- "$directory"
stage=$(mktemp -d "$directory/.partial.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
name="levyrail-$(date -u +%Y%m%dT%H%M%SZ)-${stage##*.}.dump"
if [[ -n $recipient ]]; then
  name+=.gpg
  pg_dump --no-password --format=custom |
    gpg --batch --no-tty --encrypt --recipient "$recipient" --output "$stage/$name"
else
  pg_dump --no-password --format=custom > "$stage/$name"
fi

(cd -- "$stage" && sha256sum -- "$name" > "$name.sha256")
chmod 600 -- "$stage/$name" "$stage/$name.sha256"
# A backup becomes visible only after its matching sidecar is in place.
mv -- "$stage/$name.sha256" "$directory/$name.sha256"
mv -- "$stage/$name" "$directory/$name"
printf '%s\n' "$directory/$name"
