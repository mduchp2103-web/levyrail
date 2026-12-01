#!/usr/bin/env bash
# ADR-003 check 5 (deploy spec §8): the log holds no customer content and no secret.
#
#   log-scan.sh <log file> <canary> [<canary> ...]
#
# Run a demo whose post title and body carry a canary (a long random string of letters, digits, `_`
# and `-`), export the log of the api, worker and migrate job (Dashboard → Logs, or a log stream),
# then run this. It looks for each canary as a FIXED string, whatever its case (a WordPress slug
# lowercases a title), and for text shaped like a secret, and prints line NUMBERS only, never a
# line (the log may hold what it must not). Exit 0 clean, 1 found, 2 usage or a log that cannot be
# read (never "ok" for a log that was not read).
set -euo pipefail

usage() {
  echo "usage: log-scan.sh <log file> <canary> [<canary> ...]" >&2
  exit 2
}
[ "$#" -ge 2 ] || usage
file=$1
shift
if [ ! -f "$file" ] || [ ! -r "$file" ]; then
  echo "log-scan: no such readable file" >&2
  exit 2
fi
for c in "$@"; do
  if [ "${#c}" -lt 8 ] || [[ ! "$c" =~ ^[A-Za-z0-9_-]+$ ]]; then
    echo "log-scan: a canary must be 8 or more of A-Z a-z 0-9 _ - (shorter matches by accident; other characters are escaped by loggers)" >&2
    exit 2
  fi
done

# Line numbers where grep matches, comma separated, "" when none. grep exits 1 for "no match" and
# 2 for an error (a read failure): the second stops the script, it is not "clean".
numbers() { # numbers <grep options...> -- <pattern> <file>
  local out status=0
  out=$(grep -n -a "$@") || status=$?
  if [ "$status" -ge 2 ]; then
    echo "log-scan: the log could not be read" >&2
    exit 2
  fi
  if [ -n "$out" ]; then printf '%s\n' "$out" | cut -d: -f1 | sort -un | paste -sd, -; fi
}

found=0
i=0
for c in "$@"; do
  i=$((i + 1))
  lines=$(numbers -i -F -- "$c" "$file") || exit 2
  if [ -n "$lines" ]; then
    count=$(printf '%s' "$lines" | awk -F, '{ print NF }')
    echo "FAIL canary #$i (length ${#c}) on $count line(s): $lines"
    found=1
  fi
done

# Shapes of text that must never reach a log. Each is [description]|[extended regex]; the regexes
# are case sensitive unless they spell both cases.
patterns=(
  'a database URL with a password|postgres(ql)?://[^[:space:]:@/]+:[^[:space:]@/]+@'
  'a private key|-----BEGIN [A-Z ]*PRIVATE KEY-----'
  'an Anthropic key|sk-ant-[A-Za-z0-9_-]{10,}'
  'a bearer token|[Bb]earer [A-Za-z0-9._~+/=-]*[0-9.][A-Za-z0-9._~+/=-]{8,}'
  'a Basic authorization header|[Bb]asic [A-Za-z0-9+/]{12,}={0,2}'
  'a SCRAM verifier|SCRAM-SHA-256\$[0-9]+:'
  'an application password named as such|([Aa]pplication_?[Pp]assword|app_password|APP_PASSWORD)"?[[:space:]]*[=:]'
  # The credentials Levyrail itself issues are the likeliest to leak through a request log. Formats:
  # API key packages/db/src/api/keys.ts (8 public characters, `_`, 43 base64url characters; the
  # public part alone is shown on purpose and is not matched); cookies ADR-005 §2.3; sign-in link
  # ADR-005 §2.1 (`/auth/callback#token=`); execution token ADR-007 §2.3.
  'a Levyrail API key|lr_(live|test)_[A-Za-z0-9]{8}_[A-Za-z0-9_-]{43}'
  'a Levyrail session or CSRF cookie|__Host-levyrail_(session|csrf)=[^;[:space:]]{20,}'
  'a sign-in link|([#?&]|%23|%3[Ff]|%26)token(=|%3[Dd])[A-Za-z0-9_-]{43}'
  'an execution token|lrx1\.[A-Za-z0-9_-]+\.'
)
for p in "${patterns[@]}"; do
  desc=${p%%|*}
  re=${p#*|}
  lines=$(numbers -E -- "$re" "$file") || exit 2
  if [ -n "$lines" ]; then
    echo "FAIL secret-like text on line(s): $lines ($desc)"
    found=1
  fi
done

# A WordPress application password: six groups of four letters or digits with a space between, in
# mixed case (plain prose of six four-letter words has no capital letter, so it is not matched).
shape='[A-Za-z0-9]{4}( [A-Za-z0-9]{4}){5}'
out=$(grep -n -a -o -E -- "$shape" "$file") || status=$?
if [ "${status:-0}" -ge 2 ]; then
  echo "log-scan: the log could not be read" >&2
  exit 2
fi
lines=
if [ -n "$out" ]; then
  lines=$(printf '%s\n' "$out" | grep -E ':.*[A-Z]' | grep -E ':.*[a-z]' | cut -d: -f1 | sort -un | paste -sd, - || true)
fi
if [ -n "$lines" ]; then
  echo "FAIL secret-like text on line(s): $lines (a WordPress application password)"
  found=1
fi

if [ "$found" -ne 0 ]; then
  exit 1
fi
echo "log-scan: ok ($(wc -l <"$file" | tr -d ' ') lines, $# canary/canaries, $((${#patterns[@]} + 1)) secret patterns)"
