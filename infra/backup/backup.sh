#!/usr/bin/env bash
set -euo pipefail
umask 077

: "${PGDATABASE:?Set PGDATABASE to the Levyrail source database}"
recipient=${BACKUP_GPG_RECIPIENT:-}
if [[ -z $recipient && ${BACKUP_ALLOW_PLAINTEXT:-0} != 1 ]]; then
  echo 'Set BACKUP_GPG_RECIPIENT. Plaintext requires BACKUP_ALLOW_PLAINTEXT=1.' >&2
  exit 1
fi
if [[ -n $recipient ]]; then
  # The recipient is the FULL fingerprint of the trusted public key, as `gpg --fingerprint` prints
  # it (spaces and case do not matter). A name or an e-mail address matches whichever key of the
  # keyring carries that user id, and with --trust-model always gpg would encrypt to a key that
  # someone else imported or that it fetched over the network. A fingerprint cannot be forged.
  # (No `!` suffix: it would demand that this very key can encrypt, and a primary key made only
  # for signing cannot; gpg picks the valid encryption subkey of the certificate that was named.)
  recipient=${recipient// /}
  recipient=${recipient^^}
  if [[ ! $recipient =~ ^[0-9A-F]{40}$ ]]; then
    echo 'BACKUP_GPG_RECIPIENT must be the full 40-hex fingerprint of the trusted public key (not a name, an e-mail address or a short key id).' >&2
    exit 1
  fi
fi

infra=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
# BACKUP_DIR: where the archive and its sidecar are made (the nightly job uses a private temp dir).
directory=${BACKUP_DIR:-$infra/.backups}
mkdir -p -- "$directory"
stage=$(mktemp -d "$directory/.partial.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
name="levyrail-$(date -u +%Y%m%dT%H%M%SZ)-${stage##*.}.dump"
if [[ -n $recipient ]]; then
  name+=.gpg
  pg_dump --no-password --format=custom |
    gpg --batch --no-tty --trust-model always --auto-key-locate local --no-auto-key-retrieve \
      --encrypt --recipient "$recipient" --output "$stage/$name"
else
  pg_dump --no-password --format=custom > "$stage/$name"
fi

(cd -- "$stage" && sha256sum -- "$name" > "$name.sha256")
chmod 600 -- "$stage/$name" "$stage/$name.sha256"
# A backup becomes visible only after its matching sidecar is in place.
mv -- "$stage/$name.sha256" "$directory/$name.sha256"
mv -- "$stage/$name" "$directory/$name"
printf '%s\n' "$directory/$name"
