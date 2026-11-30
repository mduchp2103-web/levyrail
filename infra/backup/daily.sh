#!/usr/bin/env bash
# Nightly backup job (docs/lev-005/deploy-spec.md §5): an encrypted dump, copied off the host,
# checked, and only then older copies are pruned (14 daily, 8 weekly; infra/RUNBOOK.md).
# Any failure exits non-zero, so Render notifies a failed cron run. Prints file names and fixed
# messages only: never a connection value, a key or a passphrase.
#
# Environment (secrets come from the Render service, never from the repository):
#   PGHOST PGPORT PGUSER PGPASSWORD PGDATABASE   the database to dump (libpq variables)
#   BACKUP_GPG_PUBLIC_KEY                        the public key, armored text (not a secret)
#   BACKUP_GPG_RECIPIENT                         its full 40-hex fingerprint
#   BACKUP_REMOTE                                an rclone remote path, e.g. offsite:levyrail-backups
#   RCLONE_CONFIG_<REMOTE>_*                     the remote's settings (secrets), as rclone reads them
# The private key is never on this host: only the recovery environment holds it.
set -euo pipefail
umask 077

die() {
  printf 'backup failed: %s\n' "$1" >&2
  exit 1
}

here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)

[[ -z ${BACKUP_ALLOW_PLAINTEXT:-} ]] || die 'BACKUP_ALLOW_PLAINTEXT must not be set on the backup job'
: "${PGDATABASE:?Set PGDATABASE}"
recipient=${BACKUP_GPG_RECIPIENT:-}
[[ $recipient =~ ^[0-9A-Fa-f]{40}$ ]] || die 'BACKUP_GPG_RECIPIENT must be a full 40-hex fingerprint'
[[ -n ${BACKUP_GPG_PUBLIC_KEY:-} ]] || die 'BACKUP_GPG_PUBLIC_KEY is required'
remote=${BACKUP_REMOTE:-}
[[ -n $remote ]] || die 'BACKUP_REMOTE is required'
remote=${remote%/}
daily_keep=${BACKUP_KEEP_DAILY:-14}
weekly_keep=${BACKUP_KEEP_WEEKLY:-8}
[[ $daily_keep =~ ^[1-9][0-9]{0,2}$ && $weekly_keep =~ ^[1-9][0-9]{0,2}$ ]] ||
  die 'BACKUP_KEEP_DAILY and BACKUP_KEEP_WEEKLY must be positive integers'

work=$(mktemp -d)
GNUPGHOME=$work/gnupg
export GNUPGHOME
mkdir -m 700 "$GNUPGHOME"
trap 'rm -rf -- "$work"' EXIT

# Only the public key is imported, and it must be the key the fingerprint names.
printf '%s\n' "$BACKUP_GPG_PUBLIC_KEY" | gpg --batch --quiet --import 2>/dev/null ||
  die 'BACKUP_GPG_PUBLIC_KEY could not be imported'
# gpg exits non-zero when the fingerprint is not in the keyring: that is the refusal below, not a crash.
found=$(gpg --batch --with-colons --fingerprint "$recipient" 2>/dev/null | sed -n 's/^fpr:::::::::\([0-9A-F]*\):$/\1/p' | head -n 1) || found=
[[ ${found^^} == "${recipient^^}" ]] || die 'BACKUP_GPG_PUBLIC_KEY does not contain the fingerprint in BACKUP_GPG_RECIPIENT'
if gpg --batch --with-colons --list-secret-keys 2>/dev/null | grep -q '^sec'; then
  die 'a private key is present on the backup host'
fi

backup=$(BACKUP_DIR="$work/out" "$here/backup.sh")
name=$(basename -- "$backup")
[[ $name == *.dump.gpg && -s $backup && -s $backup.sha256 ]] || die 'the archive or its checksum is missing'

# Copy the archive and its checksum, then look for both on the remote before touching anything.
for file in "$name" "$name.sha256"; do
  rclone copyto "$work/out/$file" "$remote/daily/$file" || die "upload of $file failed"
done
listing=$(rclone lsf "$remote/daily" --files-only) || die 'cannot list the remote'
for file in "$name" "$name.sha256"; do
  grep -qxF -- "$file" <<<"$listing" || die "$file is not on the remote after the upload"
done
# Sundays (UTC) also leave a weekly copy.
if [[ $(date -u +%u) == 7 ]]; then
  for file in "$name" "$name.sha256"; do
    rclone copyto "$work/out/$file" "$remote/weekly/$file" || die "weekly copy of $file failed"
  done
fi

# Prune last, newest first by the timestamp in the name; both files of a backup go together.
prune() {
  local dir=$1 keep=$2 stale base
  rclone mkdir "$remote/$dir" || die "cannot create $dir on the remote"
  stale=$(rclone lsf "$remote/$dir" --files-only | sed -n 's/\.dump\.gpg$//p' | sort -r | tail -n "+$((keep + 1))") ||
    die "cannot list $dir for pruning"
  while IFS= read -r base; do
    [[ -n $base ]] || continue
    rclone deletefile "$remote/$dir/$base.dump.gpg" || die "cannot prune $base"
    rclone deletefile "$remote/$dir/$base.dump.gpg.sha256" || die "cannot prune $base checksum"
  done <<<"$stale"
}
prune daily "$daily_keep"
prune weekly "$weekly_keep"

printf 'backup ok: %s\n' "$name"
