#!/usr/bin/env bash
# A stand-in for rclone in tests: `stub:path` is the directory $STUB_ROOT/path. It implements only
# what daily.sh uses (mkdir, copyto, lsf --files-only [--format sp], deletefile) and, like rclone's
# local backend, fails to list a directory that does not exist. Fault injection:
#   STUB_FAIL=<command>        that command fails (every call, or only the STUB_FAIL_NTH-th)
#   STUB_HIDE=1                `lsf` lists nothing (an upload that did not arrive)
#   STUB_TRUNCATE=1            `copyto` leaves half of the file (an upload cut short); STUB_TRUNCATE_FROM=n
#                              does so from the n-th `copyto` on
# The real rclone is exercised by the first run on staging (runbook), not by these tests.
set -euo pipefail
path() {
  case $1 in stub:*) printf '%s/%s' "$STUB_ROOT" "${1#stub:}" ;; *) echo "unexpected remote: $1" >&2; exit 99 ;; esac
}
cmd=$1
shift
if [[ ${STUB_FAIL:-} == "$cmd" ]]; then
  counter="$STUB_ROOT/.calls-$cmd"
  n=$(($(cat "$counter" 2>/dev/null || echo 0) + 1))
  echo "$n" >"$counter"
  if [[ -z ${STUB_FAIL_NTH:-} || $n == "$STUB_FAIL_NTH" ]]; then
    echo "stub: $cmd failed" >&2
    exit 1
  fi
fi
format=
args=()
while (($#)); do
  case $1 in
    --format) format=$2; shift 2 ;;
    --files-only) shift ;;
    *) args+=("$1"); shift ;;
  esac
done
case $cmd in
  mkdir) mkdir -p -- "$(path "${args[0]}")" ;;
  copyto)
    dest=$(path "${args[1]}")
    mkdir -p -- "$(dirname -- "$dest")"
    cp -- "${args[0]}" "$dest"
    calls="$STUB_ROOT/.copyto-calls"
    n=$(($(cat "$calls" 2>/dev/null || echo 0) + 1))
    echo "$n" >"$calls"
    if [[ ${STUB_TRUNCATE:-} == 1 || (-n ${STUB_TRUNCATE_FROM:-} && $n -ge ${STUB_TRUNCATE_FROM:-0}) ]]; then
      truncate -s "$(($(wc -c <"$dest") / 2))" "$dest"
    fi
    ;;
  lsf)
    dir=$(path "${args[0]}")
    [[ -d $dir ]] || { echo "stub: directory not found" >&2; exit 3; }
    [[ ${STUB_HIDE:-} == 1 ]] && exit 0
    for f in "$dir"/* "$dir"/.[!.]*; do
      [[ -f $f ]] || continue
      if [[ $format == sp ]]; then printf '%s;%s\n' "$(wc -c <"$f" | tr -d '[:space:]')" "$(basename -- "$f")"; else basename -- "$f"; fi
    done | sort
    ;;
  deletefile) rm -- "$(path "${args[0]}")" ;;
  *) echo "stub: unsupported $cmd" >&2; exit 98 ;;
esac
