# ADR-018 — Signed receipts: the format, the public keys and the verifier

- Status: **Accepted** on 24/12/2026 (maintainer decision, levyrail-ops #4, 8029452665). The v1 signer (the worker) and both SDK verifiers are on main; still open: `signatures[]` from `planned` to `implemented` (§10 item 4) once a production receipt verifies with both SDKs (the after-deploy check of 28/12; the signing key has been active on production since 18/12), the v2 signer for undo receipts with `undoes` on the receipt contract (§6, ADR-020 §3.6; the SDKs already verify it), and the keys of ADR-018a (C1), still Proposed
- Date: 2026-12-12
- Ticket: wave 2, signed receipts (#278 7635331774, 7635449626) · hard rules 2, 5, 6, 10 and 16
- Agreed before this ADR: interface #278 7646900468 (C3); C4's points 7636314555 and 7648850311
  (a)–(d); C1's notes 7647388573; the coordinator's request to compare with the open drafts
  7648004855
- Followed by: **ADR-018a** (merged, #1316): where the private key lives, the `kid`, rotation,
  revocation, who signs and when, how a signature is stored. This ADR does not repeat it.
  ADR-018a cites this ADR by the numbers of the interface post: its "ADR-018 §1" (the header) is
  §4 here and its "ADR-018 §8" (wording) is §7; §2, §5, §6 and §7 match. C1 aligns them in
  ADR-018a's next edit.
- Amended:
  - by ADR-023 §4.3 (merged): `untrusted_from` on a revoked key (§5) and the result
    `key_revoked_anchored_before` (§6, §7);
  - by #1388, after the contract review of #1387: a receipt whose current content is not signed
    while an older version is: `unsigned_reason` (§4), the two compare paths and the verdict
    `older_version_signed` (§6, §7);
  - by #1404 (spec §6.6d): the keys route answers `503 service_unavailable` when it cannot serve a
    conforming key set; its problem answers are `no-store` (§5);
  - by #1477 (16/12/2026): a generic action's shown host is not compared, `undoes` is compared,
    and the verdict reports `earlier_revoked` (§6, §7).
  - by ADR-032 §3.6 (24/12/2026): a second schema, `levyrail.verification_receipt.v1`, under its
    own header `typ` `levyrail-verification+jws`, for a verdict on an action Levyrail did not run.
    Every rule of §2 holds for it (ASCII, strings and `null`, at most 16 KiB, no tenant, no free
    text, no signing time), except that it has no integer. The steps and results of §6 are the
    same; each kind has its own verifier entry point (`verifyVerificationReceipt` /
    `verify_verification_receipt`), and each refuses the other kind's JWS as `malformed` at the
    header. The shared vectors are `tests/contract/fixtures/verification-receipts/`.
  - by ADR-034 §4.2 (24/12/2026) and §3.3 (25/12/2026): two more schemas under the same keys, issuer and §2
    rules (ASCII, at most 16 KiB, no tenant, no name or address, no free text, no signing time):
    - `levyrail.confirmation.v1`, header `typ` `levyrail-confirmation+jws`: a person's
      confirmation of a receipt, recorded and signed by Levyrail. Its one integer is
      `receipt_version`. The longest JWS is 22036 characters. A verifier reports a lone
      confirmation as `status_not_checked` beside its result, so it is never read as "still
      confirmed";
    - `levyrail.evidence_pack.v1`, header `typ` `levyrail-pack+jws`: the signature over an
      evidence pack's file list (its hash and count), with no integer. The longest JWS is 22025 characters. Its three results beyond §6
      (`unsigned`, `manifest_mismatch`, `file_mismatch`) are ADR-034 §4.2's.

    Each kind has its own verifier entry point (`verifyConfirmation` / `verify_confirmation`,
    `verifyEvidencePack` / `verify_evidence_pack`), and each refuses another kind's JWS as
    `malformed` at the header. The shared vectors are `tests/contract/fixtures/confirmations/` and
    `tests/contract/fixtures/evidence-packs/`. Their steps and results are §6's, plus those ADR-034 names. Their builders are
    ADR-018a §2.5's.
- Owner of the code that follows: the spec, the contract, the canonicalizer, the payload schema, the
  shared test vectors and both verifier libraries are C3's; the database, `receipt_sign_input` and
  the worker's signer are C1's (ADR-018a §5); the JWKS route, `render.yaml`, the ops script and the
  runbook are C2's

## 1. Context

A Levyrail receipt says what an agent asked to do, who allowed it, what happened and what an
independent read found. Today a reader has to trust the page that shows it: a screenshot or a copied
JSON can be edited, and a receipt cannot be checked without asking Levyrail. The founder wants
receipts that anyone can check off-line, with open tools, before the debut (#278 7635449626).

Levyrail's receipt differs from an agent log in one way that the signature must carry: the outcome
is **checked at the source by a read-only read** (`VERIFIED`, `FAILED`, `UNKNOWN`, with the checks
that were read and when), not only "the agent called this tool". A signature that covered only the
call would lose the reason the receipt exists.

## 2. Decision: the signed payload `levyrail.signed_receipt.v1`

The payload is a JSON object built by copying an allowlist from the database (ADR-018a §2.5,
`receipt_sign_input`, is the only builder), never by deleting from the private receipt. Its
top-level keys are exactly these (C4 point 2; ADR-018a §2.4 step 5 refuses any other):

| Key                     | Value                                                                                                                                                                                      |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `iss`                   | The API's public origin, as configured for the key (ADR-018a §2.1), e.g. `https://api.levyrail.com`; no path, no trailing slash                                                            |
| `schema`                | `levyrail.signed_receipt.v1`                                                                                                                                                               |
| `action_id`             | The action's id (UUID, lower case); the public receipt shows it too (§6.6)                                                                                                                 |
| `receipt_version`       | Integer ≥ 1 (ADR-018a §2.4 step 6). The only number in the payload                                                                                                                         |
| `type`                  | The action type, as on the receipt: an ASCII label of the action contract's type pattern; `custom.<verb>` is allowed, a short label, not free text                                         |
| `snapshot`              | `{ "hash" }`, 64 lower-case hex: the approved snapshot (rule 4)                                                                                                                            |
| `target`                | `{ "host" }`, lower-case ASCII (an IDN as its A-label), only under the public-host rule of spec §6.6; otherwise absent, never `{}` or `null`                                               |
| `execution`             | `{ "status", "closed_at" }`: `SUCCEEDED`, `FAILED` or `UNKNOWN` (a closed state, §3); `closed_at` the time it closed, `null` while `UNKNOWN` (the database sets it only for the other two) |
| `verification`          | `{ "status", "evidence_level", "checks" }`: `status` of `VERIFIED`, `FAILED`, `UNKNOWN`, `NOT_CHECKED`; `evidence_level` of the receipt, or `null`                                         |
| `verification.checks[]` | `{ "check", "result", "checked_at" }` for every check the latest verification cites: `check` a label (`^[a-z][a-z0-9_]{0,63}$`), `result` `pass`/`fail`/`unknown`                          |

- **Times** are RFC 3339 strings in UTC with exactly three fractional digits and `Z`
  (`2026-12-16T14:00:00.000Z`; C4 (a), C1 7647388573), formatted in `receipt_sign_input`; the
  database's microseconds are truncated, never rounded. No time of
  signing is in the payload (it is `signed_at` beside it, §4): a re-signature after a revocation then
  gives the same bytes (C4 point 3).
- **Order:** `checks[]` is sorted by the formatted strings, byte-wise: `checked_at`, then `check`,
  then `result` (JCS sorts object keys, not arrays). The sort runs on the strings as they appear in
  the payload, never on the database's timestamps, so two checks in the same millisecond keep one
  order everywhere. The whole payload is ASCII. Every value is a string, `null` or that one integer, so no float formatting can differ
  between canonicalizers.
- **Never in it:** tenant, client, user, agent, key, site or wallet ids; names or e-mails; the
  payload or snapshot content; URLs with a path; cost, budget and policy; free text; error classes,
  raw responses or HTTP statuses. Cost is left out of v1 because it changes after reconciliation; a
  later version may add it, with a source in ADR-018a §2.5 (C1 7647555761). Every new or changed
  field is a new ADR, a new source in ADR-018a and a new `schema`: v1 is closed, so a v1 verifier
  refuses any key it does not know.
- **The canonical bytes** are the JCS (RFC 8785) of this object in UTF-8. At most 16 KiB (ADR-018a
  §2.4); a receipt over it is not signed and goes to manual review (how it is reported is
  ADR-018a's).

## 3. When a receipt is signed

When the execution reaches a closed state (`SUCCEEDED`, `FAILED`, `UNKNOWN`), `VERIFIED` or not
(C4 point 4; ADR-018a §2.5 lists the events). An honest signed `FAILED` or `UNKNOWN` is still worth
having. `UNKNOWN` is not final: a later read-only reconciliation may close it as `SUCCEEDED` (spec
rule 12). That, like a verification that concludes after the execution closed or a late report, is a
new `receipt_version` with its own signature; nothing is overwritten. An action that closed before
signing started is signed at its next recorded change, as its state at that time; that is not
back-signing (§7), since the signature is made over current data at the moment it is made. Sandbox actions are not signed in v1 (ADR-018a §2.5), and an
erased org's are not signed at all.

## 4. The JWS and where a client finds it

- **Compact JWS** (RFC 7515), not detached, so the JWS alone carries what was signed. The protected
  header is exactly the JCS of `{"alg":"EdDSA","kid":"<kid>","typ":"levyrail-receipt+jws"}` (RFC
  8037, Ed25519); nothing else, no `jku`, `x5u` or `jwk` (a verifier never fetches a key from a URL
  a JWS names). The API rebuilds the JWS from the stored `kid`, payload and signature (ADR-018a
  §2.4).
- **On the receipts:** `signatures: [{ "receipt_version", "kid", "jws", "signed_at" }]` on the
  private receipt (`GET /v1/actions/{id}/receipt`) and, for an eligible action, on
  `GET /public/receipts/{public_id}`. Only the action's own rows (C4 point 6), sorted by
  `receipt_version` from newest, then `signed_at` from oldest. `[]` means not signed (§7); a
  non-empty list does not by itself mean that the content shown is signed (`unsigned_reason`,
  below). The field is `planned` in the spec until the worker signs on production.
  `receipt_version`, `kid` and `signed_at` beside the JWS are not signed; the verifier trusts only
  the values inside the JWS and refuses an entry whose labels differ from them (§6). `signed_at` is
  the time Levyrail recorded the signature, not part of it.
- **`unsigned_reason` (amended, #1388)** beside `signatures[]` says whether the action's **current
  content** is signed. The API always shows current content, and an unsigned version has no
  number (ADR-018a §2.4 step 6 assigns it at signing), so the rule is stated on content:
  - `null` exactly when what `receipt_sign_input` returns for the action now equals the newest
    stored payload, apart from `iss` and `receipt_version`. It is never decided by the job's
    `basis`: a report that changes no field leaves the content signed. A change in a field the
    public receipt does not show still counts.
  - Otherwise the reason (§7, spec §6.6d). With `signatures: []` it is any of them. With older
    signatures it is only `not_signed_yet` (the job is pending, or signing is off) or
    `held_for_review` (over 16 KiB, or drift). `sandbox` and `before_signing_started` describe an
    action that was never signed, so they never come with a signature.

  Example: version 1 is signed, and the content then moves on (a later verification) and is not
  signed yet. The public receipt shows no version number, so without this field a verifier could
  not tell that honest receipt from one whose content was changed.

- **The public receipt gains a field.** Its body stays the copy of spec §6.6's allowlist, and
  `signatures[]` is added to that allowlist in the spec PR (rule 8: this changes what the public
  receipt says). The JWS payload shows more than the generic §6.6 fields: `execution.status` and
  `closed_at`, `verification.status`, `evidence_level`, and every cited check label with its result
  and time (also failed, unknown and address-less checks, which §6.6 leaves out). None of these is a
  tenant id, content or an address; the spec PR lists them. A reader compares the two with the
  verifier (§6).

## 5. Public keys: `GET /.well-known/levyrail-receipt-keys.json`

No credential, `Cache-Control: public, max-age=300`, never `no-store` (the key set; a problem
answer of this route, such as the `503` when no conforming key set can be served, is `no-store`,
amended #1404). Reads only
`receipt_signing_keys` (ADR-018a §2.3). The body is a JWKS (RFC 7517) with Levyrail members:

```json
{
  "issuer": "https://api.levyrail.com",
  "keys": [
    {
      "kty": "OKP",
      "crv": "Ed25519",
      "alg": "EdDSA",
      "use": "sig",
      "kid": "lr-202612-1a2b3c4d",
      "x": "<base64url, 32 bytes>",
      "status": "active",
      "created_at": "…",
      "activated_at": "…",
      "retired_at": null,
      "revoked_at": null
    }
  ]
}
```

- `status` is `revoked` if `revoked_at` is set, else `retired` if `retired_at` is set, else `active`.
  An `active` key may have an `activated_at` in the future: it is listed from `created_at` so that a
  cached JWKS knows it before the first signature (ADR-018a §2.3, §2.6). Retired and revoked keys
  stay listed for ever, so old receipts can still be checked. No private member (`d`) ever.
- Only the keys of this deployment's issuer. The spec gives the exact schema (contract
  `ReceiptKeysResponse`, `planned`); the route is C2's.

## 6. Verifier libraries (off-line)

- **TypeScript:** `verifyReceipt(jws, jwks, options?)` in `@levyrail/sdk`, with Web Crypto Ed25519
  and no new dependency. The canonicalizer (`canonicalize`, RFC 8785) and the payload schema live in
  the same package, and the worker imports them from there: it is the one canonicalizer that makes
  the bytes (C4 point 1). **Python:** `levyrail.verify_receipt(jws, jwks, ...)`, behind the optional
  extra `levyrail[verify]` (the `cryptography` package); the base package keeps no dependencies. Its
  canonicalizer re-canonicalizes to compare and is never used to produce signed bytes. The
  TypeScript library needs Web Crypto Ed25519 (Node 22 or later, current Chrome, Firefox and
  Safari); the exact floor is in its README and its tests run on it.
- The JWKS is an argument, so both run with a saved copy and no network. A helper that fetches it
  is separate and never follows a URL from the JWS. **`expectedIssuer` is required** (the SDK's
  default is the production origin): the JWKS's `issuer` and the payload's `iss` must both equal it,
  so a JWKS an attacker hands over with a borrowed `issuer` and their own key cannot make their JWS
  `valid` unless the caller chose to trust that JWKS for that issuer.
- **Keys:** only a JWK with `kty` `OKP`, `crv` `Ed25519`, `alg` `EdDSA` and an `x` of exactly 32
  bytes is used; a listed key of any other shape is treated as absent (`unknown_kid`), never tried.
  _Amended, R6PY JWK shape (28/12/2026):_ a key that lists a private member `d`, a `use` other than
  `sig`, or `key_ops` other than exactly `["verify"]` is a key of another shape too. The published
  keys carry `use` `sig` and neither of the others (§5 and the strict key contract), so this refuses
  only a JWKS that is not Levyrail's. Both libraries hold this rule, on the shared cases of
  `tests/contract/fixtures/signed-receipts/key-shape.json`. A `status` the library does not know counts as `revoked`.
  _Amended, C13-S1 (29/12/2026):_ a listed key that is not revoked counts only from its
  `activated_at`: until then it is absent (`unknown_kid`), because Levyrail signs nothing with a key
  that is only announced (ADR-018a §2.6). A revoked key stays `key_revoked`, one revoked before its
  time too. The time is compared with the reader's own clock, five minutes of difference allowed, and
  never with a time in the payload, which the signer chooses. A JWKS saved while a key was announced
  needs no update once the time has passed. A key that names no
  `activated_at` is taken as it is: §5 always names it, but a caller may pass one key it already
  trusts, as the signer's own check does (ADR-018a §2.2). One whose `activated_at` is not an RFC 3339
  time is absent. This only refuses more: for a reader whose
  clock is right to five minutes, no receipt Levyrail signed changes; a clock further behind gives
  `unknown_kid` for a new key until it reaches the time. It holds for every kind of signature these
  libraries check. Shared cases: `tests/contract/fixtures/signed-receipts/key-activation.json`.
- **Steps, in this order:** parse the compact form (exactly three parts, canonical base64url
  without padding: no non-zero trailing bits; the header exactly as §4, so `crit`, `b64` or any other
  member is `malformed`) → find the `kid` in the JWKS → check the Ed25519 signature over the received bytes (RFC 8032 strict: `S` < `L`, a
  non-canonical `R` or key encoding refused; the shared vectors avoid cofactor edge cases the two
  libraries may treat differently)
  → parse the payload (UTF-8 JSON, no duplicate key, `schema` known) → re-canonicalize it and require
  byte equality with what was signed (C4 (b): bytes that are valid JSON with equal content but not
  in JCS form are `malformed`, even with a good signature, because Levyrail never signs them) →
  check `iss` and the JWKS `issuer` against `expectedIssuer` → apply the key's status.
- **Results** (one per JWS): `valid`; `valid_key_retired` (still valid; Levyrail's records say it
  was signed before the key was retired, which the verifier cannot check off-line, since no signing
  time is signed); `key_revoked` (no longer trusted, whatever its date); `unknown_kid`;
  `invalid_signature`; `malformed`; `wrong_issuer`. `payload` is returned only for `valid` and
  `valid_key_retired`; for the others a diagnostic `untrusted_payload` may be returned, which no UI
  shows as signed.
- **Against a shown receipt:** `compareReceipt(payload, receipt)` returns `payload_mismatch` with the
  list of fields that differ. Times are compared as instants at millisecond precision (the receipt's
  may carry more digits), never as strings. Mapping per receipt shape:
  - both shapes: `action_id`, `type`, `snapshot.hash`, `target.host` (both absent counts as equal;
    present on one side only is a mismatch), `undoes` (amended, #1477: ADR-020 §3.6, a v2 payload
    only; read from the receipt's top-level `undoes`, where `null` counts as absent; both absent is
    equal, present on one side only is a mismatch). Amended, #1477, 16/12/2026: a `target.host`
    shown on a receipt whose signed payload has no `target` and whose type is not
    `cms.publish_post` is not compared (it is unsigned, as ADR-018a §2.5 and spec §6.6 describe for
    generic actions); every other present-on-one-side-only stays a mismatch. This is decided from
    the verified payload only, never from the receipt. The receipt contract adds `undoes` together
    with the v2 signer, as a follow-up; until then a v2 payload with `undoes` against a receipt
    without it is `payload_mismatch` (fails closed);
  - the private receipt: `execution.status` and `closed_at` from its execution axis,
    `verification.status` from its verification axis, `evidence_level`, `receipt_version` when it
    shows one, and `verification.results[]` as the checks (`check`, `result`, `checked_at`) as an
    **exact set**: one more or one less is a mismatch;
  - the public receipt: the fields above that it shows (for a `cms_post`: `execution.status` and
    `closed_at`, `verification.status`), and each shown passing check, which must be in the payload;
    the payload may hold more checks, since §6.6 shows passing public checks only.
    Amended, F4-13 (Fable audit round 2, row 2), 26/12/2026: a public receipt that shows `provider`
    or `verification.evidence_level` (a connector receipt, ADR-037 §3) must also show
    `verification.status`; its `execution` is compared when shown. A shown `evidence_level` is always
    compared. A public receipt must show at least one check: an absent or empty `checks` is a
    mismatch. This only refuses more: nothing that was `valid` against an honest page changes.
    Amended, R6PY-1 (Fable audit round 6), 28/12/2026: the same applies when the signed
    `verification.status` is not `VERIFIED`, whatever the page shows: a public receipt must show
    `verification.status` then, so that dropping `provider`, the level and the status together
    cannot hide a signed `FAILED`, `UNKNOWN` or `NOT_CHECKED`. A page over a signed `VERIFIED` that
    shows no status still claims none. The API publishes a public receipt only for a `SUCCEEDED`
    and `VERIFIED` action with level `verified`, so no honest page changes. A renderer shows
    "verified" only for a status and a level that the page shows and the verdict covered.
- **The receipt-level verdict** `verifyReceiptSignatures(receipt, jwks, options)`:
  1. `signatures: []` gives `unsigned`, never `invalid` (with the receipt's `unsigned_reason`);
  2. each entry is verified; an entry whose `receipt_version` or `kid` label differs from the JWS's
     payload `receipt_version` or header `kid`, or whose payload `action_id` differs from the
     receipt's, is `malformed`;
  3. entries are grouped by the payload's `receipt_version`; the newest version decides; within it
     the best result wins, in this order: `valid` > `valid_key_retired` >
     `key_revoked_anchored_before` (ADR-023 §4.3) > `key_revoked` > `unknown_kid` >
     `invalid_signature` = `malformed` = `wrong_issuer`; every entry counted as valid in one
     version must carry byte-identical payloads, else the version is `malformed`;
  4. then one of two compares (amended, #1388), for a step 3 result of `valid`,
     `valid_key_retired` or `key_revoked_anchored_before`. Any other result stays as it is.
     - **`unsigned_reason` is `null` or absent** (a copy saved before the field existed reads as
       `null`): the full `compareReceipt`. A mismatch gives `payload_mismatch`; otherwise the step
       3 result stands.
     - **`unsigned_reason` is any other value** (an unknown value too; it is an open set): the
       current content is not the signed one. Only what no later version can change is compared:
       `action_id`, `type`, `snapshot.hash`, `target.host` (with the generic exception above) and
       `undoes` (fixed when the action is created or approved, ADR-018a §2.5; `undoes` is set at
       insert and never changed, ADR-020 §2.1, amended #1477; signing happens after execution
       closes, so rule 4's invalidation before dispatch cannot change them between signed
       versions). When the signed payload's
       `execution.status` is `SUCCEEDED` or `FAILED`, which are final (only `UNKNOWN` may still
       change, migrations 0013, 0014, 0053), its `execution.status` and `closed_at` are compared too
       where the receipt shows them. A mismatch gives `payload_mismatch`. Otherwise the verdict is
       `older_version_signed`, carrying the newest signed version's number, its step 3 result and
       its payload. A drift held for review that touched one of these fields gives
       `payload_mismatch` on an honest receipt; that is intended, since nothing signed then
       matches.

  `older_version_signed` never reads as "signed": the content shown is not. What it cannot do:
  off-line, an edited copy with `unsigned_reason` set cannot be told from an honest newer version,
  so an edit of a mutable field (verification, checks) reads as `older_version_signed` instead of
  `payload_mismatch`. That is no stronger than removing `signatures[]`, which already reads as not
  signed. The UI therefore shows what version M's payload says (its execution and verification
  status) next to the text, and "what is shown here is not covered by that signature" (§7).

  An older version signed only by a revoked key stays `key_revoked`, because ADR-018a §2.7 re-signs
  only the latest version (C4 (c)); the user text says so (§7). Removing the newer entries from a
  copied receipt cannot be detected off-line; the UI therefore shows "version N" with the verdict, so
  a reader sees which version was checked.

- **Shared test vectors** (`tests/contract/fixtures/signed-receipts/`, one file used by both
  libraries), each with its expected result: valid → `valid`; retired key → `valid_key_retired`;
  revoked key → `key_revoked`; unknown `kid`, a JWK with the wrong `kty` or `crv` → `unknown_kid`;
  one byte of the payload or of the signature changed, a `kid` swap to another listed key →
  `invalid_signature`; non-JCS bytes with equal content, a duplicate key, an extra header member
  (`jku`, `crit`), wrong `typ` or `alg` (`none`, `HS256`), four parts, non-canonical base64url →
  `malformed`; another issuer, a borrowed JWKS `issuer` → `wrong_issuer`; receipt-level: X's JWS on
  receipt Y → `malformed` (step 2); v1's JWS labelled `receipt_version: 2` → `malformed`; v1's JWS
  correctly labelled on a receipt showing v2's content, with `unsigned_reason: null` →
  `payload_mismatch`; a newer version with one revoked and one invalid signature → `key_revoked`.
  With `unsigned_reason` set (amended, #1388): v1 signed, v2's content and `not_signed_yet` →
  `older_version_signed` (version 1, `valid`); the same with `held_for_review`, and with an
  unknown reason → `older_version_signed`; the same with v1 signed by a retired key →
  `older_version_signed` (version 1, `valid_key_retired`); v1 and v2 signed under v3's content →
  `older_version_signed` (version 2); the newest entry `invalid_signature` → `invalid_signature`;
  a revoked key → `key_revoked`; a different `type`, `snapshot.hash` or `target.host`, `target`
  present on one side only, and a v1 payload with `FAILED` under a receipt showing `SUCCEEDED` →
  `payload_mismatch`. Amended, #1477: a generic action's payload without `target` under a receipt
  showing a host → `valid` (not compared); a `cms.publish_post` payload without `target` under a
  receipt showing a host → `payload_mismatch`; a different `undoes`, or `undoes` on one side only
  → `payload_mismatch`. Keys in the vectors are test keys made for them
  and marked so.

## 7. What a person sees

| Case                                                                                | Text (English; the UI translates)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `valid` / `valid_key_retired`                                                       | "Signed by Levyrail (version N)" with the `kid`; retired adds "key since retired"; `signed_at` as "recorded by Levyrail (not part of the signature)"                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `key_revoked`                                                                       | "Signature no longer trusted: Levyrail revoked this key on <date>"                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `invalid_signature`, `malformed`, `wrong_issuer`, `unknown_kid`, `payload_mismatch` | "This signature does not check out"                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `[]`, a sandbox action                                                              | "Sandbox actions are not signed"                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `[]`, the receipt is held for manual review (too large, drift)                      | "Not signed: held for review by Levyrail"                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `[]`, last change before the first key's `activated_at`, none since                 | "Not signed: issued before receipt signing started"                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `[]`, otherwise                                                                     | "Not signed yet"                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| an older version, only `key_revoked`, newer one valid                               | the newer version's verdict, and "an earlier version's signature used a revoked key"                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `key_revoked` while `unsigned_reason` is set (amended, #1388)                       | "Not signed; an earlier version's signature is no longer trusted: Levyrail revoked its key on <date>"                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `older_version_signed` (amended, #1388)                                             | "Not signed yet: this content is newer than version M, which was signed by Levyrail", with version M's execution and verification status and "what is shown here is not covered by that signature"; held: "Not signed: held for review by Levyrail; version M was signed by Levyrail"; a reason the UI does not know: "Not signed; version M was signed by Levyrail"; an inner `valid_key_retired` adds "key since retired"; an inner `key_revoked_anchored_before`: "Not signed yet; version M was signed with a key Levyrail later revoked, and was anchored on <chain> on <date>, before the key was at risk" (ADR-023 §4.3), never plain "signed by Levyrail" |

- An unsigned receipt is shown exactly as before; "Not signed" is a neutral label, never an error,
  and the verifier says `unsigned`, not `invalid`. No old receipt is signed afterwards in v1 unless
  it changes (§3). The API tells the UI which `[]` case applies; the cases are listed in the spec PR.
  The same field says why the shown version is not signed when an older one is (§4, amended).
- The row "an older version, only `key_revoked`, newer one valid" (amended, #1477, 16/12/2026):
  the verifier reports it as `earlier_revoked`, on `valid` and `valid_key_retired` only.
- "Signed by Levyrail" means Levyrail recorded this receipt as shown. It never says "verified" for a
  state that is not `VERIFIED` (rule 6), and nothing reads as a compliance, tax or legal claim (rule
  10). Public pages and marketing say "signed" only once signing runs on production (founder,
  7635449626).

## 8. Comparison with the open drafts (coordinator 7648004855)

Every agent-receipt proposal found is an individual Internet-Draft, not adopted by a working group,
with an expiry date; none is a standard yet. The building blocks they share are standards, and
ADR-018 uses those:

| Proposal                                                     | What it is                                                                                     | Levyrail                                                                                                                                           |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `draft-sahu-agent-action-receipts`                           | Individually signed JSON records, hash-chained: agent, action, params, success, optional actor | Same idea of a small signed JSON per action. No params (content) and no actor (tenant data, rule 2); no chain in v1 (`receipt_version` per action) |
| `draft-farley-acta-signed-receipts` (Veritas Acta)           | Signed access-control decisions, Ed25519 over canonical JSON, open verifier and test vectors   | Same primitives (Ed25519, canonical JSON, shared vectors); it records the decision, Levyrail also the checked outcome                              |
| SCITT agent profiles (`draft-noa-scitt-ai-agent-receipt`, …) | Signed statements (COSE_Sign1) registered with a transparency service                          | Not in v1; the JCS payload can later be wrapped as a COSE_Sign1 signed statement with the same Ed25519 key and registered, without a new payload   |

- **Why not adopt one now:** each is a moving individual draft; their fields carry the agent's
  identity and parameters, which Levyrail keeps out of anything shareable (rule 2, ADR-010); and
  none we found has a place for a source-side check result. Adopting one would mean either leaking tenant
  data or a profile of a draft that may change. A mapping must never move a tenant id or free text
  into the payload; the allowlist of §2 and ADR-018a §2.5 stays the only source (C4 (d)).
- **What stays compatible:** JSON, Ed25519 and canonical JSON are what the JSON-based drafts use (the
  SCITT profiles use COSE/CBOR instead);
  the key is a plain Ed25519 JWK; the JWKS sits under `/.well-known/`. A later ADR may add a mapping
  document or a COSE envelope once a draft is adopted.
- **What Levyrail adds and the signature carries:** `verification.status`, `evidence_level` and
  `checks[]` with their times: the outcome checked at the source by a read-only read (ADR-006,
  ADR-015), not only "the agent called this tool".

Rejected:

- **W3C Verifiable Credentials 2.0 with Data Integrity:** JSON-LD contexts and their processing make
  an off-line verifier much larger and add remote documents to trust, for no gain here.
  `eddsa-jcs-2022` stays possible later with the same key (ADR-018a §2.1).
- **A detached JWS over the public receipt:** the public receipt changes with eligibility and holds
  more than §2; a reader could not check a non-public receipt.
- **A signature over the full private receipt:** it holds tenant and cost data that must not leave in
  a shareable file.
- **Back-signing old receipts:** a signature made today over old data would read as if it had been
  made then.

## 9. Tests

1. Contract: the payload schema accepts exactly §2 (an extra top-level key, `target: {}`, a float, a
   time without milliseconds or `Z`, an unsorted `checks[]` are refused); `signatures[]` and
   `ReceiptKeysResponse` schemas; the generated OpenAPI lists both as `planned`.
2. Canonicalizer: the RFC 8785 test data, plus the payload vectors; the TypeScript output equals the
   vector bytes, and Python's check accepts exactly the same set.
3. Verifier, both libraries, on the shared vectors of §6: each case gives the same result in both.
4. `compareReceipt`: each listed field changed alone gives `payload_mismatch` with that field; a
   public receipt with fewer checks than the payload does not. With `unsigned_reason` set (§6 step
   4, amended): each fixed field, and the execution status and `closed_at` under a final signed
   status, changed alone gives `payload_mismatch`; verification, `evidence_level`, checks, and the
   execution under a signed `UNKNOWN` do not. The cases with `key_revoked_anchored_before` in
   either compare path need the on-chain result as an input, so their vectors live with ADR-023's
   (ADR-023 §9).
5. The JWKS route (C2): no private member, every status, a future `activated_at`, no credential
   needed, the cache header; the spec's tenant sweep lists it as served without a path parameter.
6. Two tenants (with ADR-018a §4 item 4): org B never sees org A's signatures on either receipt.

## 10. Plan (each PR is `core`; C4 is the gate)

1. Spec and contract (C3): `signatures[]` on both receipts, the JWKS route and its schema, all
   `planned`; OpenAPI and SDK types regenerated.
2. `canonicalize`, the payload schema and `verifyReceipt`/`compareReceipt` in `@levyrail/sdk`, with
   the shared vectors (C3). The worker's signer (C1, ADR-018a §5 PR 3) imports them.
3. Python `verify_receipt` behind `levyrail[verify]` (C3).
4. Routes (C2 the JWKS, the receipts' `signatures[]` with C1's public lookup); then `planned` →
   `implemented` once the worker signs on production.

Code starts after the reset of 16/12 14:00.
