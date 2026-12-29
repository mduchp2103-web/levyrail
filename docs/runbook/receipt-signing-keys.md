# Runbook: receipt signing keys (ADR-018a)

For the maintainer. A receipt signing key signs the public receipt (ADR-018). The private key lives **only** in two secrets of the
worker service and in the password manager. The public key lives in the database table `receipt_signing_keys` and is published at
`/.well-known/levyrail-receipt-keys.json`. This runbook covers the first key, a planned rotation and a revocation.

**Status of the code (25/12):** on `main`: the tables and the three owner functions (migration 0114), the reader and the public key
list `/.well-known/levyrail-receipt-keys.json`, the worker signer that reads the two secrets below (`apps/worker/src/receipt-signing.ts`),
the two secrets and the issuer declared in `render.yaml` (`sync: false`, worker only for the two secrets), and the ops script (§6).
ADR-018 is Accepted (24/12); ADR-018a is still Proposed; this runbook follows them as written and is updated if they change. Steps that need the ops
script are marked **(ops script)**: it is `infra/ops/receipt-keys.sh` (§6); the owner functions are in migration 0114.
The verifiers that check a signature (ADR-018 §6) are on `main`: `verifyReceiptSignatures` in `packages/sdk-ts` and the Python verifier in `sdks/python` (registry publication is a separate step).

Rules for every step: a value is entered by hand in the Render dashboard, **Save only**, then _Deploy a specific commit_: the
commit that is currently live, because changing a secret needs no new code (never _Deploy latest commit_, never Blueprint Sync). The private key goes only into the Render environment of the worker and the password
manager, never into the database, a log, chat, a pull request, an issue or git. Staging and production never share a key (a key is
bound to one issuer, ADR-018a §2.1).

## 1. What is configured

| Where                           | Name                           | Value                                                  |
| ------------------------------- | ------------------------------ | ------------------------------------------------------ |
| worker service, per env         | `LEVYRAIL_RECEIPT_SIGNING_KEY` | the private key, PKCS#8 DER, base64, one line (secret) |
| worker service, per env         | `LEVYRAIL_RECEIPT_SIGNING_KID` | `lr-<yyyymm>-<h>`, for example `lr-202612-5664c620`    |
| database `receipt_signing_keys` | one row per key                | the public key (32 bytes), issuer, `activated_at`      |

`<yyyymm>` is the UTC month the key is generated in. `<h>` is the first 8 hex characters of `sha256` of the **raw 32-byte public
key**. The database recomputes `<h>` and refuses a row where it does not match (ADR-018a §2.1). The issuer is that environment's API public
origin exactly as ADR-018 §2 gives it (scheme and host, no path, no trailing slash, for example `https://api.levyrail.com`;
staging and production differ). The API reads the same origin from `LEVYRAIL_RECEIPT_ISSUER` (API service, per environment, not a secret): without it the key
list answers 503; with a value that is not an `https` origin (or `http://localhost` in development) the API refuses to start.
`render.yaml` lists `LEVYRAIL_RECEIPT_ISSUER` on the API and on the worker, and the two signing variables on the worker only, all typed by hand (`sync: false`; a test pins that). The worker reads the issuer with the same value (without it signing stays off); set it on the API first.

If the worker cannot use the key it logs one line `receipt_signing_unavailable` with the `kid` and a reason code (never key
material) and stops signing; other jobs run, and signing jobs wait (ADR-018a §2.2).

## 2. Generate a key (any time before the first key or a rotation)

On the maintainer's own machine, in a temporary directory on an encrypted disk. Nothing here is a server action. Use no screen
sharing and no terminal session logging (tmux or terminal-app logs, `script`) while the private key is printed. The commands need
OpenSSL 3.

```sh
umask 077
cd "$(mktemp -d)"
openssl genpkey -algorithm ED25519 -out receipt-key.pem
# the private key for LEVYRAIL_RECEIPT_SIGNING_KEY: one line (64 characters)
openssl pkey -in receipt-key.pem -outform DER | base64 -w0; echo
# the public key, raw 32 bytes, as hex (for the ops script)
openssl pkey -in receipt-key.pem -pubout -outform DER | tail -c 32 | od -An -tx1 | tr -d ' \n'; echo
# the kid
echo "lr-$(date -u +%Y%m)-$(openssl pkey -in receipt-key.pem -pubout -outform DER | tail -c 32 | sha256sum | cut -c1-8)"
```

(`base64 -w0` and `sha256sum` are the GNU forms. On macOS install OpenSSL 3 with Homebrew and call it by its full path, because
the system LibreSSL is not tested here; use `base64 | tr -d '\n'` and `shasum -a 256` instead.)

- [ ] Store the private key line and the `kid` in the password manager. Do not paste the private key anywhere else.
- [ ] Delete `receipt-key.pem` (`shred -u` on Linux, `rm -P` on macOS), remove the temporary directory, and clear the terminal
      scrollback after both secrets are stored.
- [ ] The public key hex and the `kid` are not secrets: they go to the ops script and may be written in a ticket.

## 3. First key, per environment

- [ ] **1.** Generate the key (§2). The key for staging and the key for production are two different keys.
- [ ] **1b. Pin it first (R9-9, if the probe watches the key list):** add `KID:X` to `LEVYRAIL_PROBE_PINNED_KIDS` on `levyrail-probe` (`X` is the public key in base64url, as the list will show it), so that the new key is expected when it appears.
- [ ] **2. (ops script)** Add the public row as the table owner: `receipt-keys.sh add KID PUBLIC_KEY_HEX ISSUER` (§6).
      For the first key of an issuer the 24-hour wait is waived (ADR-018a §2.6); it may be activated at once. Check that the row
      exists before the next step.
- [ ] **3.** Render → `levyrail-worker` → Environment → set `LEVYRAIL_RECEIPT_SIGNING_KEY` and `LEVYRAIL_RECEIPT_SIGNING_KID`. Save
      only, then deploy the commit currently live. Check that `LEVYRAIL_RECEIPT_ISSUER` is also set on the worker (the same value as on the API; without it the worker does not sign). Do **not** set the two signing variables on any other service (API, MCP, migrate, web, probe, backup).
- [ ] **4.** Check: the API's `/ready` answers 200 with a small `heartbeat_age_ms`; the worker log has no
      `receipt_signing_unavailable` line. Then make a real **non-sandbox** action reach a verified receipt (sandbox actions are never signed, ADR-018a §2.5) and
      confirm that the public receipt carries a signature with this `kid` and that it verifies against
      `/.well-known/levyrail-receipt-keys.json` (with `verifyReceiptSignatures` of `packages/sdk-ts`, ADR-018 §6).

## 4. Planned rotation (ADR-018a §2.6)

- [ ] **1.** Generate the new key (§2).
- [ ] **1b. Pin the new key first** (as in §3 step 1b). Never remove the old pin: a retired key stays listed for ever.
- [ ] **2. (ops script)** `receipt-keys.sh add KID PUBLIC_KEY_HEX ISSUER ACTIVATED_AT` with `ACTIVATED_AT` **at least 24 hours ahead**. The function refuses less. Verifiers that
      cache the key list see the new key from `created_at`, before the worker uses it.
- [ ] **3.** After `activated_at`: set the two secrets on the worker to the new key and `kid`. Save only, deploy the commit
      currently live.
- [ ] **4.** Check that a new receipt carries the new `kid`. Only then: **(ops script)** `receipt-keys.sh retire <old kid>`.
      A worker still holding the old key stops signing (jobs wait) and never signs with a retired key. Old signatures stay valid.
- [ ] **5.** Remove the old private key from the password manager only after the retirement is recorded and a new receipt has
      verified; keep the old public row (it is never deleted).

## 5. Revocation after a suspected compromise (ADR-018a §2.7)

Treat any sign that the private key was seen by someone else (a log line with key material, a pasted value, a lost device) as a
compromise. Do not wait for a rotation date.

**What the public sees.** The key list (`/.well-known/levyrail-receipt-keys.json`) goes on answering and shows the key as
`revoked`, with `revoked_at` and `untrusted_from`, never with the reason. A cached answer can be up to five minutes old. A
verifier that fetches the list again reports `key_revoked` for what that key signed (`key_revoked_anchored_before` where an
on-chain anchor is older than `untrusted_from`); one that still uses a copy saved
before the revocation cannot know of it, so tell those who hold one to fetch it again. An evidence pack made from now on lists
the key as revoked, and its summary says so; a pack downloaded earlier still says `active` in its own copy, which no verifier trusts.

**Retiring is no substitute after any sign of exposure:** a retired key's signatures still verify (as `valid_key_retired`, forged
ones included), and a retired key of the same issuer also blocks the 24-hour waiver of step 2. Retire only in a planned rotation
(§4).

- [ ] **1. (ops script)** `receipt-keys.sh revoke <kid> compromised|lost|other [UNTRUSTED_FROM]`. `UNTRUSTED_FROM` is the
      **earliest** time the private key may have been in other hands (ADR-023 §4.3), as a UTC time. It is set once and cannot be
      corrected, so when in doubt give the earlier time, and when nobody can say, leave it out: it is then the time the
      key was added. A lost key takes none. Do not wait for the investigation: revoke at once without it. The worker refuses the
      key from then on.
      **Then wait five minutes** (the list is cached for that long, ADR-018 §5), fetch the public key list, and see the key as
      `revoked` before you tell anyone that it is.
- [ ] **2.** Generate a new key (§2). **(ops script)** Add it with `activated_at` now: the 24-hour wait is waived only when every
      other key of that issuer is revoked, so revoke first. A **retired** key of the same issuer is not revoked, so
      it also blocks the waiver: either revoke it too (its old signatures then read `key_revoked` and become eligible for
      re-signing) or add the new key with `activated_at` 24 hours ahead and accept that signing stays off until then. ADR-018a
      does not settle this case; the choice needs maintainer approval.
- [ ] **3.** Set the two worker secrets to the new key and `kid`, Save only, deploy the commit currently live. Check as in §3 step 4.
- [ ] **4. (ops script)** `receipt-keys.sh resign`, after the revoke of step 1 has committed. It enqueues re-signing: one `receipt_resign` job for each action whose latest receipt version has signatures
      only by revoked keys, in an org that is not erased. The job recomputes the payload from the database. An action whose bytes
      changed ends with `receipt_drift` and is listed for manual review; it is never silently signed as a new version. Add the new key of the issuer first (step 2): the script
      refuses while an issuer with a revoked key has no active key. It repeats the call in batches until one returns fewer than
      the batch size, then lists the actions that need manual review (a re-sign ended without a signature). A second run is safe (§6).
- [ ] **5.** Record the `kid`, the time and the reason in the private incident record, not in a public issue (the repository is
      public). Do not copy key material into it. Remove the compromised key from the password manager and delete the leaked value
      wherever it appeared (log, chat) if the platform allows.

If the compromised key is already retired and not in use, only steps 1, 4 and 5 apply.

## 6. The ops script (`infra/ops/receipt-keys.sh`)

Run on a machine of the maintainer that can reach the database. It needs only the owner connection string of that environment
(the same `MIGRATION_DATABASE_URL` value the migrate job uses). Enter it with `read -rs`, so it is never on a command line (and
so not in the shell history), and drop it afterwards. The script prints only public values (kid, status, issuer, times) and
the target `host:port/database` before a retire or revoke. It never reads, prints or stores a private key.

```sh
read -rs MIGRATION_DATABASE_URL; export MIGRATION_DATABASE_URL     # paste the owner URL, Enter
infra/ops/receipt-keys.sh list
infra/ops/receipt-keys.sh add lr-202612-5664c620 <64 hex characters> https://api.example.com
infra/ops/receipt-keys.sh add <kid> <64 hex> <issuer> 2026-12-20T10:00:00Z     # a rotation
infra/ops/receipt-keys.sh retire <kid>
infra/ops/receipt-keys.sh revoke <kid> compromised                             # nobody can say since when
infra/ops/receipt-keys.sh revoke <kid> compromised 2026-12-20T10:00:00Z        # not before this time
infra/ops/receipt-keys.sh resign               # after a revoke: queue re-signing (optional BATCH, default 500)
unset MIGRATION_DATABASE_URL
```

- `<64 hex characters>` is the public key line printed in §2. `<issuer>` is the API's public origin of **that** environment and must
  equal `LEVYRAIL_RECEIPT_ISSUER` on the API (the route lists the keys of that issuer only).
- `retire` and `revoke` cannot be undone. They print the target and the key's current row, then ask you to **type the kid
  again**; from a script pass `--yes` as the last argument. A repeated call prints that it is already done and changes nothing;
  a `revoke` with a different reason than the first one is refused (the first reason stays).
- `add` checks on your machine that the kid is the one derived from the public key you pass (ADR-018a §2.1), so a private key
  or seed pasted by mistake is refused before anything is sent. The script refuses a weak TLS mode off this machine
  (`sslmode` must be `require` or stronger) and ignores any inherited `PG*` environment variable.
- A wrong input is refused before the database is touched (exit 2, with a message; a connection that fails also exits 2); a refusal of the database (the 24-hour wait, an unknown kid) shows its message and writes nothing. `retire` and `revoke` are set once: a second call
  changes nothing.
- `list` before and after each change, and keep the output in the private incident record, never in a public issue.
- `resign [BATCH]` calls `queue_receipt_resign(BATCH)` (owner only, migration 0118) in a READ COMMITTED transaction of its own,
  again and again, until a call queues fewer than `BATCH` jobs (default 500, 1 to 10000; it stops with an error after 100000
  calls, then run it again), then prints the total. Run it after the `revoke` has committed, never inside it. Before the first
  batch it refuses (exit 1, nothing queued) while an issuer that has a revoked key with signed receipts has no key that can
  sign: a re-sign job stores the same bytes, so it needs an active key of the same issuer (`add` one first). After the total it
  lists, for manual review, the actions whose re-sign job ended without a signature (a changed receipt, `receipt_drift`, or one
  held for review) and that are still signed only by revoked keys; an action signed since by a key that is not revoked is not
  listed. It is safe to run again: an action with a queued or claimed re-sign job is skipped, and so is one whose re-sign job
  ended after the latest revocation. If two runs overlap, one can end early with work left: run it once more. It writes jobs
  only; the worker does the signing.
- The script needs the migration that adds `untrusted_from` (`…_receipt_key_untrusted_from.sql`). On a database that does not have it
  yet, every command but `resign` stops with `column "untrusted_from" does not exist` and writes nothing: use the script of the commit that
  is deployed there.
- `revoke` says which `untrusted_from` it takes before it asks for the kid. It refuses a time before the key was added or in the
  future, and any time for a `lost` key. `list` shows it as the last column. A key revoked before the column existed has the
  time it was added.

## 7. If something is wrong

- **`receipt_signing_unavailable` in the worker log:** the reason code says why. Typical causes: the secrets are missing
  (`not_configured`), the `kid` row does not exist in the database, the row's public key does not equal the one derived from the
  private key, the issuer differs, the row's `activated_at` has not passed, or the key is retired or revoked. Signing jobs wait.
  After a redeploy the worker checks at start; otherwise it re-checks at most every 10 minutes (ADR-018a §2.2). Jobs deferred
  while signing was off run again up to one hour after their deferral (`defer_job`, ADR-018a §2.5), so receipts can lag the fix by
  up to an hour.
- **A receipt shows no signature after a rotation:** the worker is still configured with the old key, or the new key's
  `activated_at` has not passed yet, or the signing job is still deferred (up to one hour). Check the two secrets on the worker and the row's `activated_at`.
- **Never** copy the private key, the seed or a log line that contains one into a ticket. Report the `kid` and the time only.
