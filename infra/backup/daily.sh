#!/usr/bin/env bash
# Nightly backup job (docs/lev-005/deploy-spec.md §5): an encrypted dump, copied off the host and
# checked there, and only then older copies are pruned (14 daily, 8 weekly; infra/RUNBOOK.md).
# Any failure exits non-zero, so Render notifies a failed cron run. Prints file names and fixed
# messages only: never a connection value, a key or a passphrase.
#
# Environment (secrets come from the Render service, never from the repository):
#   PGHOST PGPORT PGUSER PGPASSWORD PGDATABASE   the database to dump (libpq variables)
#   PGSSLMODE                                    require, verify-ca or verify-full (outside development)
#   BACKUP_GPG_PUBLIC_KEY                        the public key, armored text (not a secret)
#   BACKUP_GPG_RECIPIENT                         its full 40-hex fingerprint (the primary key's)
#   BACKUP_REMOTE                                a NAMED rclone remote and path, e.g. offsite:levyrail-backups/staging
#                                                (one path per environment: a job prunes everything of its own shape there)
#   RCLONE_CONFIG_<REMOTE>_*                     the remote's settings (secrets), as rclone reads them
#   BACKUP_KEEP_DAILY, BACKUP_KEEP_WEEKLY        optional, default 14 and 8, never below 7 and 4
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
# The dump connection carries the owner's password: encrypted, always, outside development.
if [[ ${LEVYRAIL_ENV:-production} != development ]]; then
  [[ ${PGSSLMODE:-} =~ ^(require|verify-ca|verify-full)$ ]] ||
    die 'PGSSLMODE must be require, verify-ca or verify-full'
fi
recipient=${BACKUP_GPG_RECIPIENT:-}
[[ $recipient =~ ^[0-9A-Fa-f]{40}$ ]] || die 'BACKUP_GPG_RECIPIENT must be a full 40-hex fingerprint'
[[ -n ${BACKUP_GPG_PUBLIC_KEY:-} ]] || die 'BACKUP_GPG_PUBLIC_KEY is required'
remote=${BACKUP_REMOTE:-}
remote=${remote%/}
# A named remote and a path in it. Anything else (a bare path, a typo without the colon) is a local
# directory to rclone, where every copy "succeeds" on this container's own disk.
[[ $remote =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]*:[A-Za-z0-9][^[:space:]]*$ ]] ||
  die 'BACKUP_REMOTE must be a named rclone remote and a path, such as offsite:bucket/path'
daily_keep=${BACKUP_KEEP_DAILY:-14}
weekly_keep=${BACKUP_KEEP_WEEKLY:-8}
[[ $daily_keep =~ ^[1-9][0-9]{0,2}$ && $weekly_keep =~ ^[1-9][0-9]{0,2}$ ]] ||
  die 'BACKUP_KEEP_DAILY and BACKUP_KEEP_WEEKLY must be positive integers'
((daily_keep >= 7 && weekly_keep >= 4)) || die 'BACKUP_KEEP_DAILY must be at least 7 and BACKUP_KEEP_WEEKLY at least 4'

work=$(mktemp -d)
GNUPGHOME=$work/gnupg
export GNUPGHOME
mkdir -m 700 "$GNUPGHOME"
trap 'gpgconf --kill gpg-agent >/dev/null 2>&1 || true; rm -rf -- "$work"' EXIT

# Look at the key before importing it: only a public key, and it must be the one the fingerprint names.
keyinfo=$(printf '%s\n' "$BACKUP_GPG_PUBLIC_KEY" | gpg --batch --with-colons --import-options show-only --import 2>/dev/null) ||
  die 'BACKUP_GPG_PUBLIC_KEY could not be read'
if grep -qE '^(sec|ssb):' <<<"$keyinfo"; then die 'BACKUP_GPG_PUBLIC_KEY holds a private key'; fi
printf '%s\n' "$BACKUP_GPG_PUBLIC_KEY" | gpg --batch --quiet --import 2>/dev/null ||
  die 'BACKUP_GPG_PUBLIC_KEY could not be imported'
# gpg exits non-zero when the fingerprint is not in the keyring: that is the refusal below, not a crash.
found=$(gpg --batch --with-colons --fingerprint "$recipient" 2>/dev/null | sed -n 's/^fpr:::::::::\([0-9A-F]*\):$/\1/p' | head -n 1) || found=
[[ ${found^^} == "${recipient^^}" ]] || die 'BACKUP_GPG_PUBLIC_KEY does not contain the fingerprint in BACKUP_GPG_RECIPIENT'

backup=$(BACKUP_DIR="$work/out" "$here/backup.sh")
name=$(basename -- "$backup")
[[ $name == *.dump.gpg && -s $backup && -s $backup.sha256 ]] || die 'the archive or its checksum is missing'
new_base=${name%.dump.gpg}
size_of() { wc -c <"$1" | tr -d '[:space:]'; }

# Remove what this run put on the remote (best effort), after a failed upload or check.
withdraw() {
  rclone deletefile "$remote/$1/$name" >/dev/null 2>&1 || true
  rclone deletefile "$remote/$1/$name.sha256" >/dev/null 2>&1 || true
}
# The checksum goes first, so an archive is never on the remote without it; then both are looked
# for, by name and by size, before anything else is touched.
upload() {
  local dir=$1 file listing
  for file in "$name.sha256" "$name"; do
    rclone copyto "$work/out/$file" "$remote/$dir/$file" || {
      withdraw "$dir"
      die "upload of $file to $dir failed"
    }
  done
  listing=$(rclone lsf "$remote/$dir" --files-only --format sp) || {
    withdraw "$dir"
    die "cannot list $dir on the remote"
  }
  for file in "$name" "$name.sha256"; do
    grep -qxF -- "$(size_of "$work/out/$file");$file" <<<"$listing" || {
      withdraw "$dir"
      die "$file is not on the remote in $dir after the upload, or its size differs"
    }
  done
}

# Newest first by the timestamp in the name, and only names this job makes. The copy this run just
# made must be among the ones kept: when it is not, the host clock is behind and the run stops
# before it deletes anything (or a night's backup would be the one that is pruned).
prune() {
  local dir=$1 keep=$2 new=$3 listing base i
  local -a bases kept
  rclone mkdir "$remote/$dir" || die "cannot create $dir on the remote"
  listing=$(rclone lsf "$remote/$dir" --files-only) || die "cannot list $dir for pruning"
  mapfile -t bases < <(sed -n 's/\.dump\.gpg$//p' <<<"$listing" | grep -E '^levyrail-[0-9]{8}T[0-9]{6}Z-[A-Za-z0-9]{8}$' | sort -r || true)
  kept=("${bases[@]:0:keep}")
  if [[ -n $new ]]; then
    local found=0
    for base in "${kept[@]}"; do [[ $base == "$new" ]] && found=1; done
    ((found)) || die "the new backup is older than $keep copies already in $dir: the host clock is behind; nothing was pruned"
  fi
  for ((i = keep; i < ${#bases[@]}; i++)); do
    base=${bases[i]}
    # The checksum first and tolerated if it is already gone; the archive must go.
    rclone deletefile "$remote/$dir/$base.dump.gpg.sha256" >/dev/null 2>&1 || true
    rclone deletefile "$remote/$dir/$base.dump.gpg" || die "cannot prune $base"
  done
}

upload daily
weekly_new=
# Sundays (UTC) also leave a weekly copy.
if [[ $(date -u +%u) == 7 ]]; then
  upload weekly
  weekly_new=$new_base
fi
prune daily "$daily_keep" "$new_base"
prune weekly "$weekly_keep" "$weekly_new"

printf 'backup ok: %s\n' "$name"
