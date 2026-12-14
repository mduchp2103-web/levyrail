# Runbook: receipt signing keys (ADR-018a)

For the maintainer. A receipt signing key signs the public receipt (ADR-018). The private key lives **only** in two secrets of the
worker service and in the password manager. The public key lives in the database table `receipt_signing_keys` and is published at
`/.well-known/levyrail-receipt-keys.json`. This runbook covers the first key, a planned rotation and a revocation.

**Status of the code:** none of ADR-018a is on `main` yet (tables, owner functions, worker signer, the JWKS route and the ops
script, ADR-018a §5). ADR-018 and ADR-018a are both still Proposed; this runbook follows them as written and is updated if they
change. Until each part ships, the matching step below cannot be done. Steps that need the ops script are marked
**(ops script)**: the script is C2's and is written after the owner functions exist; this runbook does not invent its arguments.
The verifier library or tool that checks a signature (ADR-018 §6) is C3's and is not shipped yet either.
`render.yaml` does not declare the two secrets yet; a later `core` PR adds them as `sync: false`, worker only, with a test that
pins their absence on the API, migrate and web services.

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
staging and production differ). The worker's own issuer setting is not named in ADR-018a yet; the worker PR adds it, and this
table gets a row for it then.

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
- [ ] **2. (ops script)** Add the public row as the table owner: `add_receipt_signing_key(kid, public_key, issuer, activated_at)`.
      For the first key of an issuer the 24-hour wait is waived (ADR-018a §2.6); it may be activated at once. Check that the row
      exists before the next step.
- [ ] **3.** Render → `levyrail-worker` → Environment → set `LEVYRAIL_RECEIPT_SIGNING_KEY` and `LEVYRAIL_RECEIPT_SIGNING_KID`. Save
      only, then deploy the commit currently live. Do **not** set them on any other service (API, MCP, migrate, web, probe, backup).
- [ ] **4.** Check: the API's `/ready` answers 200 with a small `heartbeat_age_ms`; the worker log has no
      `receipt_signing_unavailable` line. Then make a real **non-sandbox** action reach a verified receipt (sandbox actions are never signed, ADR-018a §2.5) and
      confirm that the public receipt carries a signature with this `kid` and that it verifies against
      `/.well-known/levyrail-receipt-keys.json` (with the verifier library, ADR-018 §6, once it ships).

## 4. Planned rotation (ADR-018a §2.6)

- [ ] **1.** Generate the new key (§2).
- [ ] **2. (ops script)** Add its row with `activated_at` **at least 24 hours ahead**. The function refuses less. Verifiers that
      cache the key list see the new key from `created_at`, before the worker uses it.
- [ ] **3.** After `activated_at`: set the two secrets on the worker to the new key and `kid`. Save only, deploy the commit
      currently live.
- [ ] **4.** Check that a new receipt carries the new `kid`. Only then: **(ops script)** `retire_receipt_signing_key(<old kid>)`.
      A worker still holding the old key stops signing (jobs wait) and never signs with a retired key. Old signatures stay valid.
- [ ] **5.** Remove the old private key from the password manager only after the retirement is recorded and a new receipt has
      verified; keep the old public row (it is never deleted).

## 5. Revocation after a suspected compromise (ADR-018a §2.7)

Treat any sign that the private key was seen by someone else (a log line with key material, a pasted value, a lost device) as a
compromise. Do not wait for a rotation date.

- [ ] **1. (ops script)** `revoke_receipt_signing_key(<kid>, reason)` with reason `compromised`, `lost` or `other`. The worker
      refuses the key from then on and the key list shows it as `revoked`, so a verifier holding an old receipt reports
      `key_revoked`.
- [ ] **2.** Generate a new key (§2). **(ops script)** Add it with `activated_at` now: the 24-hour wait is waived only when every
      other key of that issuer is revoked, so revoke first. A **retired** key of the same issuer is not revoked, so
      it also blocks the waiver: either revoke it too (its old signatures then read `key_revoked` and become eligible for
      re-signing) or add the new key with `activated_at` 24 hours ahead and accept that signing stays off until then. ADR-018a
      does not settle this case; the choice needs maintainer approval.
- [ ] **3.** Set the two worker secrets to the new key and `kid`, Save only, deploy the commit currently live. Check as in §3 step 4.
- [ ] **4. (ops script)** Enqueue re-signing: one `receipt_resign` job for each action whose latest receipt version has signatures
      only by revoked keys, in an org that is not erased. The job recomputes the payload from the database. An action whose bytes
      changed ends with `receipt_drift` and is listed for manual review; it is never silently signed as a new version.
- [ ] **5.** Record the `kid`, the time and the reason in the private incident record, not in a public issue (the repository is
      public). Do not copy key material into it. Remove the compromised key from the password manager and delete the leaked value
      wherever it appeared (log, chat) if the platform allows.

If the compromised key is already retired and not in use, only steps 1, 4 and 5 apply.

## 6. If something is wrong

- **`receipt_signing_unavailable` in the worker log:** the reason code says why. Typical causes: the secrets are missing
  (`not_configured`), the `kid` row does not exist in the database, the row's public key does not equal the one derived from the
  private key, the issuer differs, the row's `activated_at` has not passed, or the key is retired or revoked. Signing jobs wait.
  After a redeploy the worker checks at start; otherwise it re-checks at most every 10 minutes (ADR-018a §2.2). Jobs deferred
  while signing was off run again up to one hour after their deferral (`defer_job`, ADR-018a §2.5), so receipts can lag the fix by
  up to an hour.
- **A receipt shows no signature after a rotation:** the worker is still configured with the old key, or the new key's
  `activated_at` has not passed yet, or the signing job is still deferred (up to one hour). Check the two secrets on the worker and the row's `activated_at`.
- **Never** copy the private key, the seed or a log line that contains one into a ticket. Report the `kid` and the time only.
