# ADR-018 — Signed receipts: the format, the public keys and the verifier

- Status: **Proposed** (wave 2, signed receipts; the keys are ADR-018a, C1)
- Date: 2026-12-12
- Ticket: wave 2, signed receipts (#278 7635331774, 7635449626) · hard rules 2, 5, 6, 10 and 16
- Agreed before this ADR: interface #278 7646900468 (C3); C4's points 7636314555 and 7648850311
  (a)–(d); C1's notes 7647388573; the coordinator's request to compare with the open drafts
  7648004855
- Followed by: **ADR-018a** (merged, #1316): where the private key lives, the `kid`, rotation,
  revocation, who signs and when, how a signature is stored. This ADR does not repeat it.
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

| Key                     | Value                                                                                                                                                             |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `iss`                   | The API's public origin, as configured for the key (ADR-018a §2.1), e.g. `https://api.levyrail.com`; no path, no trailing slash                                   |
| `schema`                | `levyrail.signed_receipt.v1`                                                                                                                                      |
| `action_id`             | The action's id (UUID, lower case); the public receipt shows it too (§6.6)                                                                                        |
| `receipt_version`       | Integer ≥ 1 (ADR-018a §2.4 step 6). The only number in the payload                                                                                                |
| `type`                  | The action type, as on the receipt                                                                                                                                |
| `snapshot`              | `{ "hash" }`, 64 lower-case hex: the approved snapshot (rule 4)                                                                                                   |
| `target`                | `{ "host" }`, only under the public-host rule of spec §6.6; otherwise the key is absent, never `{}` or `null`                                                     |
| `execution`             | `{ "status", "closed_at" }`: `SUCCEEDED`, `FAILED` or `UNKNOWN` (a terminal state, §3), and the time it closed                                                    |
| `verification`          | `{ "status", "evidence_level", "checks" }`: `status` of `VERIFIED`, `FAILED`, `UNKNOWN`, `NOT_CHECKED`; `evidence_level` of the receipt, or `null`                |
| `verification.checks[]` | `{ "check", "result", "checked_at" }` for every check the latest verification cites: `check` a label (`^[a-z][a-z0-9_]{0,63}$`), `result` `pass`/`fail`/`unknown` |

- **Times** are RFC 3339 strings in UTC with exactly three fractional digits and `Z`
  (`2026-12-16T14:00:00.000Z`; C4 (a), C1 7647388573), formatted in `receipt_sign_input`. No time of
  signing is in the payload (it is `signed_at` beside it, §4): a re-signature after a revocation then
  gives the same bytes (C4 point 3).
- **Order:** `checks[]` is sorted by `checked_at`, then `check`, then `result` (JCS sorts object keys,
  not arrays). Every value is a string, `null` or that one integer, so no float formatting can differ
  between canonicalizers.
- **Never in it:** tenant, client, user, agent, key, site or wallet ids; names or e-mails; the
  payload or snapshot content; URLs with a path; cost, budget and policy; free text; error classes,
  raw responses or HTTP statuses. Cost is left out of v1 because it changes after reconciliation; a
  later version may add it, with a source in ADR-018a §2.5 (C1 7647555761). A new field is a new
  ADR, a new source in ADR-018a and, if a verifier must read it, a new `schema`.
- **The canonical bytes** are the JCS (RFC 8785) of this object in UTF-8. At most 16 KiB (ADR-018a
  §2.4); a receipt over it is not signed and goes to manual review (how it is reported is
  ADR-018a's).

## 3. When a receipt is signed

At a terminal execution state, `VERIFIED` or not (C4 point 4; ADR-018a §2.5 lists the events). An
honest signed `FAILED` or `UNKNOWN` is still worth having. A later change (a verification that
concludes after the execution closed, a late report) is a new `receipt_version` with its own
signature; nothing is overwritten. Sandbox actions are not signed in v1 (ADR-018a §2.5), and an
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
  `receipt_version` from newest, then `signed_at`. `[]` means not signed (§7). The field is
  `planned` in the spec until the worker signs on production.
- The public receipt keeps its allowlist (spec §6.6) for what it shows; the JWS beside it is a
  separate, smaller statement. A reader compares the two with the verifier (§6).

## 5. Public keys: `GET /.well-known/levyrail-receipt-keys.json`

No credential, `Cache-Control: public, max-age=300`, never `no-store`. Reads only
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
  canonicalizer only checks bytes, never makes them.
- The JWKS is an argument, so both run with a saved copy and no network. A helper that fetches it
  is separate and never follows a URL from the JWS.
- **Steps, in this order:** parse the compact form (three parts, base64url without padding, header
  exactly as §4) → find the `kid` in the JWKS → check the Ed25519 signature over the received bytes
  → parse the payload (UTF-8 JSON, no duplicate key, `schema` known) → re-canonicalize it and require
  byte equality with what was signed (C4 (b): bytes that are valid JSON with equal content but not
  in JCS form are `malformed`, even with a good signature, because Levyrail never signs them) →
  check `iss` equals the JWKS `issuer` → apply the key's status.
- **Results** (one per JWS): `valid`; `valid_key_retired` (still valid: signed before retirement);
  `key_revoked` (the signature is no longer trusted, whatever its date); `unknown_kid`;
  `invalid_signature`; `malformed`; `wrong_issuer`. Each result carries the parsed payload only when
  the signature checked. For a receipt with `signatures: []` the receipt-level helper returns
  `unsigned`, never `invalid`.
- **Against a shown receipt:** `compareReceipt(payload, receipt)` returns `payload_mismatch` with the
  list of fields that differ, for each field present in both: `action_id`, `type`, `snapshot.hash`,
  `target.host` (both absent counts as equal), `verification.status`, `evidence_level`, and each
  shown check (`check`, `result`, `checked_at`), which must be in the payload. The public receipt
  shows only passing checks, so a payload with more checks is not a mismatch.
- **A receipt with several signatures:** the verdict is that of the newest `receipt_version`; within
  it, `valid` if any of its signatures is `valid` or `valid_key_retired`. An older version signed
  only by a revoked key stays `key_revoked`, because ADR-018a §2.7 re-signs only the latest version
  (C4 (c)); the user text says so (§7).
- **Shared test vectors** (`tests/contract/fixtures/signed-receipts/`, one file used by both
  libraries): valid; retired key; revoked key; unknown `kid`; one byte of the payload changed; one
  byte of the signature changed; non-JCS bytes with equal content; duplicate key; extra header member
  (`jku`); wrong `typ` or `alg` (`none`, `HS256`); the signature of receipt X shown with receipt Y;
  version 1's signature presented for version 2; a `kid` swap to another listed key; another
  issuer. Keys in the vectors are test keys made for them and marked so.

## 7. What a person sees

| Case                                                            | Text (English; the UI translates)                                                     |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `valid` / `valid_key_retired`                                   | "Signed by Levyrail" with the `kid` and `signed_at`; retired adds "key since retired" |
| `key_revoked`                                                   | "Signature no longer trusted: Levyrail revoked this key on <date>"                    |
| `invalid_signature`, `malformed`, `wrong_issuer`, `unknown_kid` | "This signature does not check out"                                                   |
| `[]`, action closed before the first key's `activated_at`       | "Not signed: issued before receipt signing started"                                   |
| `[]`, otherwise                                                 | "Not signed yet"                                                                      |
| an older version, only `key_revoked`, newer one valid           | the newer version's verdict, and "an earlier version's signature used a revoked key"  |

- An unsigned receipt is shown exactly as before; "Not signed" is a neutral label, never an error,
  and the verifier says `unsigned`, not `invalid`. No old receipt is signed afterwards in v1.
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
  none has a place for a source-side check result. Adopting one would mean either leaking tenant
  data or a profile of a draft that may change. A mapping must never move a tenant id or free text
  into the payload; the allowlist of §2 and ADR-018a §2.5 stays the only source (C4 (d)).
- **What stays compatible:** JWS, JWK and JCS are what these drafts and most verifiers already read;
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
   public receipt with fewer checks than the payload does not.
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
