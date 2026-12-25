#!/usr/bin/env bash
# The two SDKs' off-line verifiers against each other on the same mutated inputs.
#   PY=<python with cryptography> OUT=<folder> bash tests/differential/sdk/run.sh proofs|reads <seed> <cases>
# `proofs`: receipts, verifications, confirmations, anchors and packs, re-signed with the public TEST keys.
# `reads`: anchors on chain against a fake JSON-RPC, and webhooks. It ends with "DIFFERENT <n>" and the first ones.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd); root=$(cd "$here/../../.." && pwd); f="$OUT/$1$2"
export PYTHONDONTWRITEBYTECODE=1 PYTHONPATH="$root/sdks/python/src"
"$PY" "$here/gen_$1.py" "$2" "$3" "$f.jsonl"
git -C "$root" checkout -q -- tests/contract/fixtures
"$PY" "$here/run_py.py" "$f.jsonl" > "$f.py.out"
(cd "$root" && pnpm exec tsx "$here/run_ts.ts" "$f.jsonl" > "$f.ts.out")
"$PY" "$here/compare.py" "$f.jsonl" "$f.ts.out" "$f.py.out" 10
