#!/usr/bin/env bash
# A stand-in for rclone in tests: `stub:path` is the directory $STUB_ROOT/path. It implements only
# what daily.sh uses (mkdir, copyto, lsf --files-only, deletefile) and, like rclone's local backend,
# fails to list a directory that does not exist. STUB_FAIL=<command> makes that command fail;
# STUB_HIDE=1 makes `lsf` list nothing (an upload that did not arrive).
set -euo pipefail
path() {
  case $1 in stub:*) printf '%s/%s' "$STUB_ROOT" "${1#stub:}" ;; *) echo "unexpected remote: $1" >&2; exit 99 ;; esac
}
cmd=$1
shift
[[ ${STUB_FAIL:-} != "$cmd" ]] || { echo "stub: $cmd failed" >&2; exit 1; }
case $cmd in
  mkdir) mkdir -p -- "$(path "$1")" ;;
  copyto)
    dest=$(path "$2")
    mkdir -p -- "$(dirname -- "$dest")"
    cp -- "$1" "$dest"
    ;;
  lsf)
    dir=$(path "$1")
    [[ -d $dir ]] || { echo "stub: directory not found" >&2; exit 3; }
    [[ ${STUB_HIDE:-} == 1 ]] || ls -1 -- "$dir"
    ;;
  deletefile) rm -- "$(path "$1")" ;;
  *) echo "stub: unsupported $cmd" >&2; exit 98 ;;
esac
