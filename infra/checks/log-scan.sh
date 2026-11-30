#!/usr/bin/env bash
# ADR-003 check 5 (deploy spec §8): the log holds no customer content and no secret.
#
#   log-scan.sh <log file> <canary> [<canary> ...]
#
# Run a demo whose post title and body carry a canary (a long random string), export the log of
# the api, worker and migrate job (Dashboard → Logs, or a log stream), then run this. It looks for
# each canary as a FIXED string and for text shaped like a secret, and prints line NUMBERS only,
# never a line (the log may hold what it must not). Exit 0 clean, 1 found, 2 usage.
set -euo pipefail

if [ "$#" -lt 2 ]; then
  echo "usage: log-scan.sh <log file> <canary> [<canary> ...]" >&2
  exit 2
fi
file=$1
shift
if [ ! -f "$file" ]; then
  echo "log-scan: no such file" >&2
  exit 2
fi
for c in "$@"; do
  if [ "${#c}" -lt 8 ]; then
    echo "log-scan: a canary must be at least 8 characters (a short one matches by accident)" >&2
    exit 2
  fi
done

# Line numbers where a fixed string or an extended regex matches, comma separated, "" when none.
numbers() { # numbers <grep options...> -- <pattern> <file>
  grep -n -a "$@" | cut -d: -f1 | paste -sd, - || true
}

found=0
i=0
for c in "$@"; do
  i=$((i + 1))
  lines=$(numbers -F -- "$c" "$file")
  if [ -n "$lines" ]; then
    count=$(printf '%s' "$lines" | awk -F, '{ print NF }')
    echo "FAIL canary #$i (length ${#c}) on $count line(s): $lines"
    found=1
  fi
done

# Shapes of text that must never reach a log. Each is [description]|[extended regex].
patterns=(
  'a database URL with a password|postgres(ql)?://[^[:space:]:@/]+:[^[:space:]@/]+@'
  'a private key|-----BEGIN [A-Z ]*PRIVATE KEY-----'
  'an Anthropic key|sk-ant-[A-Za-z0-9_-]{10,}'
  'a bearer token|[Bb]earer [A-Za-z0-9._~+/=-]{10,}'
  'a SCRAM verifier|SCRAM-SHA-256\$[0-9]+:'
  'a WordPress application password|(application_password|app_password)[=:]'
)
for p in "${patterns[@]}"; do
  desc=${p%%|*}
  re=${p#*|}
  lines=$(numbers -i -E -- "$re" "$file")
  if [ -n "$lines" ]; then
    echo "FAIL secret-like text on line(s): $lines ($desc)"
    found=1
  fi
done

if [ "$found" -ne 0 ]; then
  exit 1
fi
echo "log-scan: ok ($(wc -l <"$file" | tr -d ' ') lines, $# canary/canaries, ${#patterns[@]} secret patterns)"
