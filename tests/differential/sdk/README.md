# The two SDKs against each other

The TypeScript and the Python SDK each check receipts off-line. This tool gives both the same changed
inputs and lists every case where their answers differ. It is an audit tool: no package and no CI job uses it.

## Run it

It needs Python with the package `cryptography` (tried on 3.13), and `pnpm install` done in the repository.

```bash
python3 -m venv /tmp/sdk-diff && /tmp/sdk-diff/bin/pip install cryptography
mkdir -p /tmp/sdk-diff-out
PY=/tmp/sdk-diff/bin/python OUT=/tmp/sdk-diff-out bash tests/differential/sdk/run.sh proofs 1 5000
PY=/tmp/sdk-diff/bin/python OUT=/tmp/sdk-diff-out bash tests/differential/sdk/run.sh reads 1 5000
```

- **`proofs`:** receipts, verifications, confirmations, anchors and evidence packs.
- **`reads`:** anchors on chain against a made-up JSON-RPC node, and webhooks.
- **The two numbers:** the seed and the number of cases. The same seed on the same code gives the same cases,
  so use a new seed for a new run.
- **One run at a time in a checkout.** A run restores `tests/contract/fixtures` from git, so commit your own
  changes there first.

Everything is signed with the public test keys of the fixtures. `run.sh` sends nothing over the network.

## Read the result

The last lines are `DIFFERENT <n>` and the first ten of those cases, each with both answers. The lines
above count the results: check that `valid` (for `reads`: `anchored` and `ok`) is among them, or the run only
compared refusals.

**Known, and not a wrong pass:** a damaged `manifest.jws` over the size limit is `malformed` in both, but the
TypeScript SDK also fills in `audience` and `signature`. It shows up in a few of 10,000 proof cases.

## Against the real API

This needs a PostgreSQL whose user may create databases (tried on 16). Each run makes its own databases.

```bash
PY=/tmp/sdk-diff/bin/python OUT=/tmp/sdk-diff-out DATABASE_URL=postgres://postgres@127.0.0.1:5432/postgres \
  bash tests/differential/sdk/api.sh
```

It starts the API on a local port. Both SDKs then read the same receipts of two orgs:

- **Evidence packs,** private and public, before and after the worker signs the lists. The bytes and every
  result must be equal, and so must the refusals: a foreign id, an unknown public id and a damaged key.
- **Confirmation lists** of an action and a verification, and the refusal of a foreign id.

Right: vitest prints `1 passed` twice, and the `RESULT after signing` lines say `"pack":"valid"`,
`"sig":["valid"]`, `"anchors":["included","included"]` and `"conf":["valid"]`.
If it does not start after a change of the database helpers, compare the two files in `api/` with
`apps/worker/test/evidence-pack-anchors.pg.test.ts` and `apps/api/test/confirmation-routes.pg.test.ts`,
whose set-up they copy.

## What it cannot find

- **A mistake both SDKs share.** The fixed vectors in `tests/contract/fixtures` are for that.
- **A wrong text for a person:** the field `problem` is left out of the comparison.
- **An error of a different kind:** for on-chain reads and webhooks, two errors count as the same.
- **A node address with a space:** TypeScript refuses it before the call and Python tries it, so no case has one.
- **Anything in a browser,** and the API calls that `api.sh` does not make.
