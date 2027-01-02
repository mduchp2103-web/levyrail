# ADR-032 — Verify only: one call, a signed verdict on an action Levyrail did not run

- Status: **Accepted** on 23/12/2026 (levyrail-ops #4, 7987562826); §9 records the maintainer's
  decisions. Proposed on 23/12/2026. This is pre-debut must-have 1 (levyrail-ops #4, 7886360251) and decision A
  of 20/12 (7887667318).
- Date: 2026-12-23
- Ticket: pre-Product-Hunt item 1, the verify-only API · hard rules 1, 2, 3, 5, 6, 7, 8 and 16
- Amends, once accepted (§7): ADR-018 §2 and §6 (a second payload schema), ADR-018a §2.5 (its
  builder), ADR-023 §2.1 (a second leaf source), ADR-028 §2.2 and §2.3 (one new event type) and
  api-spec §1.6 (a replay after `202`) and §6.5 (`verifications` in `GET /v1/usage`), and ADR-017
  §2.2 (the route's minimum role). ADR-005 §2.9 (the scopes of each key kind) is **not** amended:
  no new scope (§3.2, amended 23/12/2026).
- Amended 24/12/2026 (levyrail-ops #4, C1 8036504883 and 8037445018, C3 8036622245; the signing
  of a verification, coordinator 8036305930): §3.6 `checks` items are exactly `check`, `result` and
  `checked_at`, `matched_by` may be `null` only when nothing was matched, the signer has its own
  queue, and the verifier's steps are fixed. §3.9 is unchanged: a verification's signatures stay
  after an erasure (its payload holds only hashes, verdicts and fixed labels), and nothing is
  signed for an erased org.
- Amended 25/12/2026 (§9 point 5 decided "publishing as for an action, in a later PR"; C8's
  proposal, levyrail-ops #5 8062812671 and 8063255151): §3.6a, publishing a verification, its
  public read and its data. It also amends ADR-017 §2.2 (the route's minimum role, `admin`).
- Amended 28/12/2026 (accepted, levyrail-ops #5, 8150709470): §3.7, a refund made twice is not
  verified as one, in a verification and in an action's own check.
- Amended 29/12/2026 (accepted by the maintainer, 29 and 31/12/2026): §3.6a, a locked org's
  verification pages are not public.
- Owner of what follows:
  - **C3:** the spec, the contract, the OpenAPI, the verdict table, and the SDK, MCP and n8n
    methods;
  - **C1:** the tables, their RLS and the database functions (§3.9), and the worker's read (§3.4);
  - **C2:** the routes (C3 writes their spec and contract);
  - **C1:** also the signer job for the new schema (`apps/worker/**`);
  - **C3:** also both offline verifiers, the shared vectors and the leaf form, written into the
    ADR-023 §2.1 amendment;
  - **C13:** gates each of these on its signing and anchoring claims, and writes no product code;
  - **C5/C8:** the counter on the dashboard and the receipt page.
- Builds on:
  - ADR-018 and ADR-018a (signed receipts and their keys);
  - ADR-023 (anchoring) and ADR-028 (outbound webhooks);
  - F1 §4a (the connector read, its evidence and its key) and ADR-020 §3.2 (reads by id).

## 1. What exists today (asked in 7886360251 item 1)

Nothing does this. Every verification today starts from a **proposal**:

- `POST /v1/actions` writes an action. Policy decides, a person may approve, and Levyrail either
  runs it (managed) or issues an execution token (delegated).
- In delegated mode the agent acts and reports with `POST /v1/actions/{id}/result`. The worker then
  reads the source with a read-only credential, and the receipt is signed.
- The read proves "made for this action" by time: the object's own time must be after the
  execution token (F1 §4a.1). With no token there is no such bound.
- **Every source starts from a proposal:** the MCP tools (`propose_action`, `report_result`), the
  n8n node, both SDKs and x402 (§4.14). None verifies an action that Levyrail never saw.

**Reused unchanged:**

- each adapter's `prepare` (to validate `expected`) and its judge;
- the read-only connector accounts and their `credential_ref`;
- the signing keys (ADR-018a) and the canonicalizer;
- the outbound webhook sender (ADR-028 §2.5).

**Reused with a change:** each of these is keyed by `action_id` today, and §3 says what replaces
it.

- **The plan:** `verification_plan(snapshot)` takes an action snapshot (§3.4).
- **The port:** every `ConnectorReadRequest` carries `action_id`, and the worker builds the read
  context and credential from the action's token and report (`actionFacts` in
  `apps/worker/src/verify/connector-read.ts`) (§3.4).
- **The signer:** `receipt_sign_input` and `receipt_signatures` (ADR-018a) (§3.6).
- **The Merkle leaves:** each leaf is a `receipt_signatures` row (ADR-023 §2.1) (§3.6).
- **The offline verifiers:** they check `action_id` against the receipt (ADR-018 §6 step 2)
  (§3.6).

## 2. Context

The maintainer's decision A (7887667318) makes "one call, full proof" the core per-call product. An
agent acts with its own tools, then asks Levyrail "is it really there?". Levyrail reads the source
and answers with a signed verdict. No proposal comes first. This is the pay-per-verification entry
point, and it lets customers bring their own control plane: Levyrail adds verification and does
not replace what they already run (Agent 365, n8n, LangSmith, OpenTelemetry).

The ten parts of decision A come in two tiers:

- **Lite:** parts 1, 5 and 6, the source read, the verdict and the signed receipt. This ADR
  specifies lite completely.
- **Full:** adds parts 2–4 and 7–10. Each full part is either specified here (§3.7) or named with
  the ADR that owns it.

## 3. Decision

### 3.1 A verification is its own record, not an action

A verify-only call writes one row of a new table, `verifications` (§3.9), never an `actions` row.

- **Why not an action.** An action carries a policy decision, an approval, an execution and a cost
  hold, and its receipt says who allowed it (ADR-018 §2). A verification has none of these.
  Writing it as an action with empty fields would make every reader of actions handle "no policy,
  no approval", and the receipt would seem to say more than it does.
- **What a verification's receipt says.** Exactly one thing: what an independent read found, when,
  against what the caller expected.

### 3.2 The call

`POST /v1/verifications` takes two kinds of credential:

- **an agent key** with `actions:write`, which every real agent key holds (ADR-005 §2.9);
- **a session, or a human key,** of a user whose role is `approver` or above (ADR-017 §2.2,
  amended: the route joins the `approver` row). A verification is a write in the org's name: it
  uses the org's connector credentials, counts against its quota and ends in a receipt signed by
  the org. `approver` is the lowest role that already attests for the org. The role is read at
  each call, so a user lowered to `viewer` gets `403 insufficient_role` on the next one.
- **No new scope (amended 23/12/2026, maintainer, levyrail-ops #4 8001400072).** A new scope
  would add a value to the closed `scopes` enum of the frozen `GET` and `POST /v1/api-keys`
  answers, which spec §1.9 counts as breaking (`tests/contract/freeze.test.ts`), and every key made
  before it would lack it. So the route takes the scopes keys already hold:
  - an agent key needs `actions:write`: it already lets the key write in the org's name, and a
    verification gives the agent a verdict, never the payload (C4, 8000736934);
  - a human key needs `approvals:decide`, which every human key holds, **and** its user's role is
    `approver` or above, read at each call;
  - a key without the scope gets `403 forbidden_scope`; a sandbox key `422 sandbox_not_verifiable`;
  - the quota counts each call (§3.8).

  The cost: an org cannot give an agent proposals without verifications, or the other way round.
  Scopes are fixed by key kind (ADR-005 §2.9), so no such key exists today.

A sandbox key gets `422 sandbox_not_verifiable`, a new code (`sandbox_type_unsupported` keeps its
api-spec §4.16 meaning). ADR-018 §3 signs no sandbox receipt, and a
verification is nothing without one.

`Idempotency-Key` is required (spec §1.6). A missing key is `400 idempotency_key_missing`. A
person's key is stored as `user:<user id>:<key>`, as on ADR-020 §2.1. The tenant (org, client,
agent) comes from the credential, never from the body (rule 2).

```json
{
  "type": "notion.create_page",
  "account": "<connector account id, optional>",
  "expected": { "parent": { "kind": "page", "id": "…" }, "title": "Launch notes" },
  "object": { "id": "<the provider's object id>" },
  "since": "2026-12-23T09:00:00.000Z",
  "tier": "lite",
  "wait": "sync",
  "external": {
    "source": "n8n",
    "action_id": "<the caller's own id, 1–255 printable ASCII characters with no space, `!` to `~`>",
    "trace_id": "<W3C trace-id, 32 lower-case hex>"
  }
}
```

**`type`** is an action type that the registry lists as verifiable.

- A type is verifiable when its adapter has a connector read and one of these object rules:
  - **id in the payload:** the object id is already in `expected` (`notion.update_page`'s
    `page.id`, the reverse types' ids);
  - **id from the caller:** the caller must give `object.id` (`notion.create_page`,
    `slack.post_message`);
  - **found by key:** the object is found by a key in the payload (a Shopify handle, a WordPress
    slug).
- The registry records which of these rules each type uses.
- A type with no read (`http.request`) is `422 type_not_verifiable`.
- A reverse type (`undo_only`) is `422 type_not_verifiable` in this version. Its pass is an
  absence, and a verify-only absence proves nothing about who removed the object.

**`expected`** is the payload the type's adapter takes on `POST /v1/actions`, validated by its
`prepare`.

- **What is used:** only `payload` and `payload_schema` from `prepare`. Its `target` and its
  estimate are not used.
- **`expected.account`** must be absent or equal to the top-level `account`
  (`422 account_mismatch`).
- **It is not a command:** `expected` is the claimed end state. Levyrail sends the provider nothing
  but reads.

**`object.id`** depends on the type's object rule:

- **required** for "id from the caller" (`422 object_required` when absent);
- **refused** for "id in the payload" when it differs from the payload's id
  (`422 object_mismatch`);
- **refused** for "found by key" (`422 object_not_accepted`).

It is passed to the judge as `reported_object_id`.

**`since`** stands in for the execution token's time: the object must not have been made or
changed before it.

- **Format:** RFC 3339 UTC with three fraction digits.
- **Range:** required; at most 7 days before the server's clock; no more than 60 seconds after it.
  Anything else is `422 invalid_since`. The window applies to the call only: a re-check (§3.7)
  keeps the first verification's `since`, however old.
- **Precision:** the judges compare it as they compare the token: by the second, or by the minute
  where the provider rounds (Notion). The receipt names it as the caller's claim, never as
  Levyrail's observation.

**`account`** is one of the org's connector accounts for the type's provider, under the rules of
`POST /v1/actions` (F1 §5). Another org's account answers `404`, the same as one that does not
exist.

**`tier`** is `lite` (the default) or `full` (§3.7).

**`wait`**:

- **`sync`** (the default) waits up to 10 seconds. A read that has not ended by then answers `202`;
  the answer is never a guess.
- **`async`** answers `202` at once.

The result then comes by webhook (`verify_only.completed`, §3.5) and from
`GET /v1/verifications/{id}`.

**`external`** holds the caller's own ids, so the record can be joined to its own system.

- **Use:** they are stored and shown on the private record as the caller's. They are never used to
  find or authorise anything.
- **Not signed:** they are not in the signed payload, which carries `external_sha256` instead
  (§3.6).
- **`source`:**
  - the values are `api`, `mcp`, `n8n`, `sdk_ts`, `sdk_python`, `x402`, `langchain`,
    `openai_agents`, `vercel_ai`, `claude_agent_sdk` and `other`;
  - the client libraries set it themselves (§5);
  - a value outside this list is `400 validation_failed`.

**Answers:**

| Status | When                                                                                                                                                                                       |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `201`  | A new verification with its final verdict and its `verification_id`; the signature follows within seconds (§3.6)                                                                           |
| `202`  | A new verification whose read has not ended: `state: "reading"`, no verdict yet                                                                                                            |
| `200`  | A replay of the same key and body. It answers the record's **current** state, as `GET` does, so a replay after a `202` gives the verdict once there is one. This amends api-spec §1.6 here |
| `400`  | `idempotency_key_missing`, `validation_failed`                                                                                                                                             |
| `403`  | `insufficient_role` (a role below `approver`), `forbidden_scope` (an agent key without `actions:write`)                                                                                    |
| `404`  | An unknown or foreign `account`                                                                                                                                                            |
| `409`  | `idempotency_key_mismatch`                                                                                                                                                                 |
| `422`  | `type_not_verifiable`, `object_required`, `object_mismatch`, `object_not_accepted`, `invalid_since`, `account_mismatch`, `sandbox_not_verifiable`, and the adapter's `invalid_payload`     |
| `429`  | `rate_limited`, `quota_exceeded` (§3.8)                                                                                                                                                    |
| `503`  | `service_unavailable`: the key of §3.5 is not set                                                                                                                                          |

`GET /v1/verifications/{id}` answers under the same rules as `GET /v1/actions/{id}` (spec §1.4):

- an agent key sees its own agent's verifications;
- a person sees the org's;
- anything else is `404`.

### 3.3 The verdict

A verification has a **state**: `reading` while a read is due or running, then `done`. It also has
a **verdict**, written once when the state becomes `done` and never changed after (§3.5).

The verdict comes from the judge's result and its code, by this closed table. Any code not listed
is `UNVERIFIABLE`.

| Verdict        | The judge's result and code                                                                                                                                                                                                                                                                                                                                                      | Meaning                                                                                                                                 |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `VERIFIED`     | at least one planned read, and every one `pass`                                                                                                                                                                                                                                                                                                                                  | The object is there as expected, read at the source, and made or changed at or after `since`                                            |
| `MISMATCH`     | `fail` with `failed` of `title`, `status`, `text`, `properties`, `wrong_parent`, `author`, `amount` or `currency`                                                                                                                                                                                                                                                                | The object is there but differs. `failed` names the first failing check (§3.5)                                                          |
| `NOT_FOUND`    | `unknown` with `item_not_found`, `page_not_found`, `reported_not_in_channel` or `reported_not_in_payment`, on a read that answered                                                                                                                                                                                                                                               | The connected read-only account cannot see such an object. It may not exist, or it may not be shared with that account (a Notion `404`) |
| `PENDING`      | `unknown` with `pending` (a refund still pending) or `not_published` (scheduled), or the port error `provider_unavailable`                                                                                                                                                                                                                                                       | Not decided yet (below)                                                                                                                 |
| `UNVERIFIABLE` | `fail` with `object_older_than_token`; `unknown` with `same_second_as_token`, `ambiguous`, `read_truncated`, `list_truncated`, `reported_missing`, `malformed`, `invalid_plan`, `account_mismatch`, `scope_missing` or `no_unpublish_event`; the port errors `no_credential`, `read_failed`, `credential_can_write`, and `item_not_found` as a port error; `payload_gone` (§3.5) | Levyrail cannot say. It is never shown as a pass                                                                                        |

- **The age check.** `object_older_than_token` is a `fail` in every judge. Here it is
  `UNVERIFIABLE`, not `MISMATCH`: the object exists, but this call cannot show it was made by the
  action the caller means.
  - **The order of checks.** The judges check in different orders. Shopify checks the age before
    the title; Notion checks the title first. So an old object with a wrong title is
    `UNVERIFIABLE` for Shopify and `MISMATCH` for Notion. The receipt names the code that decided,
    so a reader sees which check came first.
- **The same second as `since`.** `same_second_as_token` is not transient: `since` and the object's
  time are both fixed, so reading again gives the same answer. The answer adds
  `hint: "send an earlier since"`.
- **`PENDING`:**
  - in `lite`, `PENDING` is the final verdict of that verification, and it is signed. The caller
    may send a new verification later;
  - in `full`, the state stays `reading`. Levyrail reads again after 2, 5 and 15 minutes (§3.7),
    then writes the verdict of the last read. If that is still `PENDING`, the verdict is
    `UNVERIFIABLE`.
- **Rule 6.** `VERIFIED` needs a stored read that passed. A missing read or missing evidence is
  never `VERIFIED`.

### 3.4 The read without an action

The worker reads for a verification through the same `ConnectorPort`, with three differences.

1. **The plan.** It comes from `adapter.verification_plan(s)`, where `s` is a **synthetic
   snapshot**:
   `{ schema: ACTION_SNAPSHOT_SCHEMA, action_type: type, payload: <prepare's payload>, payload_schema }`.
   It is built in memory and never stored or signed. No adapter changes.
2. **The read request.** It carries `verification_id` in place of `action_id`. The two are
   exclusive, and the port's type becomes a union. The worker's read context comes from the
   verification row, not `actionFacts`:
   - `token_issued_at` = `since`;
   - `reported_object_id` = `object.id`, or `null`;
   - the credential = the row's `account`, or the org's single account for the provider (F1 §5).
3. **The evidence key.** The F1 §4a.3 key `(org, provider, object_id)`, "used once", does not
   apply. Verifying the same object twice is normal: it is how a re-check works. The evidence is
   stored with the verification (§3.9).

**Duplicates (part 4, both tiers).** A `VERIFIED` result checks whether an earlier verification is
also `VERIFIED` for the same object within 30 days. A verification's own re-check chain
(`rechecks_of`, both ways) is left out of this check.

- **The match:** on `(org, client, provider, account, object key)`, where the object key is the
  evidence's `object_id`, also for types found by handle or slug.
- **The answer:** if one exists, it carries `duplicate_of`.
- **Read rights:** the lookup runs with the caller's read rights. An agent key sees only its own
  agent's earlier verifications, so it never learns the id of one it could not `GET`.

**What the receipt adds.** It carries `matched_by` (`reported`, or `search` for types found by key).
A match by search within a 7-day `since` can find an object a person made, and the receipt says so.

### 3.5 What is stored, the diff, and the events

- **The row (§3.9):**
  - the tenant, from the credential;
  - `type`, `account`, `object_id`, `since`, `tier`, `wait` and `external`;
  - the stored idempotency key and `request_sha256`, the HMAC-SHA256 of the body's JCS under its
    own derivation of the same secret (label `levyrail/verification-request/v1`, below; corrected
    24/12): the body holds `expected`, so a plain hash would let a short title be guessed from the
    row, and its own label keeps it from ever equalling an `expected_sha256`;
  - `state`, and the `verdict` with its code and `decided_at`.
- **What is not stored:** `expected` is not stored as sent. Only `expected_sha256` is kept, an
  HMAC-SHA256 under a per-org key, so a short title cannot be guessed from its hash. The object
  itself is stored only in full, when the org has opted in (§3.7).
- **The per-org key of `expected_sha256` (amended 23/12/2026, levyrail-ops #4 7999522423,
  7999910314):**
  - **The secret:** a new variable, `LEVYRAIL_VERIFY_HASH_KEY`: 32 random bytes written as **64
    lower-case hex digits** (`openssl rand -hex 32`; corrected 24/12: an earlier text said base64,
    which the API refuses); on the API only, `sync: false`, never logged. It is not
    `LEVYRAIL_PII_KEK`: the vault key keeps one purpose, so a leak of one never opens the other and
    rotating one never changes the other's meaning. Start-up refuses any other form, one byte
    repeated 32 times (a placeholder), and a value that is the same material as one of the API's six
    other keys (`LEVYRAIL_PII_KEK`, `LEVYRAIL_API_KEY_PEPPER`, `LEVYRAIL_CONNECTOR_SECRET_KEY`,
    `LEVYRAIL_CHAT_CODE_KEY`, `LEVYRAIL_IP_HASH_KEY`, `LEVYRAIL_SESSION_SECRET`), written as text in
    any case, hex, base64, base64url or raw bytes.
  - **The per-org key:** HKDF-SHA256 with the secret as input key material, an empty salt, a
    length of 32 bytes, and as `info` the ASCII label `levyrail/verification-expected/v1`, one
    `0x00` byte, then the org id as its 16 UUID bytes in network byte order. `request_sha256` uses
    the same construction with the label `levyrail/verification-request/v1`: one secret, two
    purposes, never the same derived key.
  - **The hash:** `expected_sha256` is the lower-case hex of HMAC-SHA256 under the per-org key of
    the UTF-8 bytes of `JCS(expected)`, with the shared RFC 8785 canonicalizer
    (`packages/contracts/src/jcs.ts`). The same org with the same `expected` gives the same value;
    two orgs never do, by design. Key order in `expected` does not matter.
  - **What stays open:** inside one org the value is deterministic, so whoever can call the route
    for that org and read its receipts can test a guessed `expected` by verifying it and comparing
    the two values. That needs the org's own credential and counts against its quota. It is
    accepted: the org already reads its own objects through its own connectors.
  - **Unset:** `POST /v1/verifications` answers `503 service_unavailable` and stores nothing; there
    is no unkeyed fallback. `/ready` is unchanged (it is public and is Render's health check); the
    deploy's step list names the variable.
  - **Rotation or loss:** stored values and signed receipts stay as they are, and re-checks reuse
    the stored value. Only a repeat of the same `expected` after a rotation stops matching the
    earlier one, which is accepted. A replay of the same key and body across a rotation no longer
    matches `request_sha256` and answers `409 idempotency_key_mismatch`; it is never run twice.
  - **Verifiers:** a verifier holds no key and never recomputes the value; the signature binds it.
  - **Tests (C2's route):** one fixed vector for each of `expected_sha256` (secret, org id, `expected`, hex) and
    `request_sha256` (secret, org id, the whole parsed body with its defaults, hex); two orgs differ; one org is equal; key order does not
    matter; the two values of one body differ; unset gives `503` and stores nothing; a value that
    is not 64 lower-case hex digits, or is a placeholder, is refused at start-up. The variable is new configuration in `render.yaml`, gated by C4.
- **The payload, while a read still needs it:** `prepare`'s payload is kept in
  `verifications.payload` (jsonb, under RLS) only as long as a read can still use it:
  - a `sync` call that ends within its 10 seconds clears it in the transaction that writes the
    verdict, so lite `sync` never keeps it past the call;
  - an `async` call, a `202` and full's `PENDING` re-reads keep it until the verdict is written,
    then clear it in that transaction;
  - full's re-checks at 7 and 30 days keep it until the last re-check is done, at most 31 days.

  A read whose payload is gone (cleared, or removed by an org's erasure) is never judged: its
  verdict is `UNVERIFIABLE` with code `payload_gone`, never a pass. `expected_sha256` stays as the
  lasting record of what was claimed.

- **The diff, in lite:** what the judges give today, and no more:
  - `failed`, the code of the first check that failed, or `null`;
  - the counts each judge already reports (`properties_checked`, for example).

  No field names or values are added. A per-field diff needs a change to judges and ports, which
  §3.7 leaves to full.

- **The verdict is written once.** A row moves from `reading` to `done` once, in the same
  transaction as its event. A re-check is a new linked row (§3.7), never an update of an old
  verdict (rule 3).
- **Events** (the `verification_events` ledger, §3.9):
  - `verify_only.created` and `verify_only.completed`, and in full `verify_only.rechecked`;
  - only `verify_only.completed` is sent as an outbound webhook. The others are ledger only.
- **Amendment of ADR-028 §2.2 and §2.3:** the webhook type is `verify_only.completed`.
  - **Sent when:** the state becomes `done`.
  - **Body fields:** `verification_id`, `type`, `verdict`, `code`, `tier`, `rechecks_of`,
    `drifted` (full re-checks, §3.7) and `verification_url` (`<app>/v/<verification_id>`, the
    owner's page; nothing is public unless published, §3.6).
  - **Event id:** `verify_only:<event id>`. The `verification:` prefix is already taken by
    `action.verification`.
  - **Its migration:** the `event_types` CHECK gains the type, in C1's migration.

### 3.6 The receipt

A verification is signed under a **new schema**, `levyrail.verification_receipt.v1`. This is an
amendment of ADR-018 §2, which so far has one schema per receipt kind. An action's
`levyrail.signed_receipt.v1` and `v2` are unchanged.

The payload follows every rule of ADR-018 §2:

- it is ASCII;
- every value is a string or `null` (it has no integer);
- it is at most 16 KiB;
- it never holds a tenant, client, user, agent, key, site or wallet id, and never free text.

Its keys are exactly these:

| Key               | Value                                                                                                                                                                                                                                           |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `iss`             | As ADR-018 §2                                                                                                                                                                                                                                   |
| `schema`          | `levyrail.verification_receipt.v1`                                                                                                                                                                                                              |
| `verification_id` | The record's UUID                                                                                                                                                                                                                               |
| `type`            | The type, as ADR-018 §2's `type`                                                                                                                                                                                                                |
| `provider`        | The connector provider label                                                                                                                                                                                                                    |
| `object_sha256`   | The sha256 of `<provider>:<id>`, where the id is the object read, else the caller's id, else empty (no object: never with `VERIFIED` or `MISMATCH`, which the builder refuses; amended 24/12). It binds the object; it does not hide it (below) |
| `since`           | The caller's `since`, RFC 3339 with three fraction digits, `Z`                                                                                                                                                                                  |
| `since_by`        | `"caller"`, a fixed marker: it carries no choice, it says in the payload whose `since` it is                                                                                                                                                    |
| `expected_sha256` | As §3.5                                                                                                                                                                                                                                         |
| `verdict`         | One of the five verdicts                                                                                                                                                                                                                        |
| `code`            | The judge's code that decided, or `null` for `VERIFIED`                                                                                                                                                                                         |
| `checks`          | Each read's `check`, `result` and `checked_at`, exactly these three keys, ordered as ADR-018 §2 (amended 24/12)                                                                                                                                 |
| `matched_by`      | `reported` or `search`, or `null` when nothing was matched (amended 24/12)                                                                                                                                                                      |
| `failed`          | As §3.5, or `null`                                                                                                                                                                                                                              |
| `external_sha256` | The sha256 of the JCS of `external`, or `null`                                                                                                                                                                                                  |
| `duplicate_of`    | A verification UUID or `null`                                                                                                                                                                                                                   |
| `rechecks_of`     | A verification UUID or `null`                                                                                                                                                                                                                   |
| `tier`            | `lite` or `full`                                                                                                                                                                                                                                |

What is never in it:

- **no `policy`, `approval`, `execution` or `cost`:** their absence is what this schema says, that
  Levyrail authorised and ran nothing;
- **no signing time:** as ADR-018 §2, a re-signature gives the same bytes.

**What the hashes do and do not hide.** `object_sha256` and `external_sha256` are plain sha256.
They bind the receipt to one object and one set of caller ids. They do not hide them: a short id
(`wordpress:123`) can be found again by trying ids, and two orgs that check the same object get
the same `object_sha256`. Only `expected_sha256` is keyed (§3.5). §9 point 5 is to be weighed with
this in mind.

**The JWS header.** `{"alg":"EdDSA","kid":…,"typ":"levyrail-verification+jws"}`. A verifier of
action receipts refuses it at the header step (`malformed`) before reading any payload, and a
verifier of verifications refuses an action receipt's header the same way. The SDKs give
verifications their own entry point (`verifyVerificationReceipt` / `verify_verification_receipt`),
never one call that takes both kinds. The shared vectors hold both cross-kind cases.

**The builder.** It is a new source of ADR-018a §2.5, `verification_sign_input(verification_id)`
(C1), the only builder of this schema. It is an allowlist copy, as `receipt_sign_input` is.

**The store.** Signatures go in `verification_signatures` (`verification_id`, `kid`, the JWS),
written by the same signer with the same keys, `kid` and issuer (ADR-018a). There is one version,
since the verdict never changes. **Amended 24/12:** the queue is its own, `verification_sign_jobs`,
one row per verification, queued in the transaction that makes the verification `done` (by a read
or by giving up); a second transition or a replay queues nothing; the `jobs` table, which belongs to actions, is unchanged.

**The verifiers.** Both offline verifiers (TS, Python) accept the new schema with exactly its keys
and compare `verification_id` where they now compare `action_id`. A verifier that knows only v1 and
v2 answers **`malformed`** (ADR-018 §6: the schema is unknown), never `valid`. The shared vectors
gain the new schema (C3; C13 gates them).

**Amended 24/12 (the verifier's steps).** The steps and results are ADR-018 §6's, with these
points fixed for this kind, and the shared vectors
(`tests/contract/fixtures/verification-receipts/`) pin each:

- A JWS longer than 22036 characters (a 16 KiB payload with this header and the signature) is
  `malformed` with no `kid`, before the header is read.
- After the signature, a payload byte above 0x7F is `malformed`. This is defence in depth: every
  field form is ASCII already. The vector "non-ASCII digits in since" tells it apart only for a
  verifier whose digit class is Unicode (Python's `\d`).
- The caller names the verification it asked about (required). A receipt of another verification
  is `malformed`, checked after the payload's form and before the issuer.
- `provider` is the contract's form `[a-z][a-z0-9_]{0,31}`; `code` and `failed` are
  `[a-z][a-z0-9_]{0,63}`.
- The verifier relates two fields only: `code` is `null` exactly for `VERIFIED`, and `matched_by`
  is never `null` for `VERIFIED`. Other relations (`failed` against the verdict, a `fail` check
  under `VERIFIED`, the prefix of `type` against `provider`) are the builder's: it is the only
  source of this schema, and a signature covers the payload as built, as ADR-018 §2 does for an
  action's.

**Anchoring (ADR-023 §2.1, amended).** A leaf is either a `receipt_signatures` row or a
`verification_signatures` row. A verification's leaf is exactly the ADR-023 §2.1 form,
`SHA-256(0x00 ‖ salt ‖ jws_ascii)`, with no extra byte, and receipt leaves and their proofs are
unchanged. Its salt is a fresh 32-byte CSPRNG value per signature, kept in the verification's own
leaf row and never in the batch row. The two kinds cannot collide: the JWS signs `schema` and its
header's `typ` differs. C3 writes this into the ADR-023 amendment; C13 gates it. **Amended 24/12:**
verification leaves enter the daily batch as soon as anchoring is turned on, which stays off until
January 2027 (no date in the code holds them back); until then a verification receipt is signed and
not anchored, and nothing public says it is anchored.

**The page.** A verification is private to its org, and the owner sees it at `<app>/v/<id>`. A
public page needs the same act of publishing as an action's (spec §6.6), as §3.6a sets out. Its
words are "Checked by Levyrail. Not run or approved by Levyrail."

**When it is signed.** A `201` carries the `verification_id` and `signature: "pending"`. The signer runs
within seconds of `done`, and `GET` then carries the JWS. Lite does not wait for the signature.

### 3.6a Publishing a verification (amended 25/12/2026)

§9 point 5 decided: a verification may be made public as an action is (api-spec §6.6, ADR-005
§2.11). Nothing is public until a person publishes it, and a withdrawal ends the link at once.

**The route.** `POST /v1/verifications/{id}/publication`.

- **Who may call it.** A session only, with CSRF. A key gets what it gets on the action's route:
  an agent key `403 wrong_principal_kind`, a person's key `403 session_required` (spec §6.1). The minimum role is `admin`, as for
  `POST /v1/actions/{id}/publication`.
  - This amends ADR-017 §2.2. The route joins the `admin` row there in the route's own PR (C8),
    together with its probe in `apps/api/test/role-admin-row.pg.test.ts`, which fails for a row
    route without one. That probe is an edit of a merged test and needs a rule 9 OK from C4 on
    that PR.
- **The body.** `{ "public": true | false }`, closed: an unknown field or a body over 1 KiB is
  `400 validation_failed`. The org and the user come from the session.
- **The answer.** `200 { "verification_id", "public", "public_id", "occurred_at" }` with
  `Cache-Control: no-store`.
  - `public_id` has the action's form: a 128-bit random value in base64url, 22 characters, the last
    one of `A`, `Q`, `g`, `w`. It is `null` while not public.
  - `occurred_at` is the time of the publication or withdrawal the answer rests on, or the server's
    clock for a verification never published.
- **The table of api-spec §6.6 holds, row for row,** with one difference: it has no sandbox row. A
  sandbox key cannot make a verification (`422 sandbox_not_verifiable`, §3.2), so none exists.
  - `true` on one that is eligible and not public mints a new `public_id`. After a withdrawal it
    mints a new one again, and an old id stays `404` forever.
  - `true` on one already public and still eligible answers the same `public_id` and writes
    nothing.
  - `true` on one that is not eligible is `409 not_publishable` and writes nothing. That includes
    one whose signature is still pending: `GET /v1/verifications/{id}` says `signature:
"pending"`, so the page can say "try again in a moment" rather than "cannot be published".
  - `false` ends the link at once; `false` on one that is not public writes nothing.
- **Another org's verification, an unknown one and a malformed id** are the generic `404`.
- **Rule 3:** each publication or withdrawal is a row and an event in the `verification_events`
  ledger, committed together. The two new types are `verify_only.published` and
  `verify_only.unpublished`. They are ledger only and never sent as outbound webhooks (§3.5). The
  `event_types` CHECK gains them in C1's migration.
- **The owner's read.** `GET /v1/verifications/{id}` gains `public` (boolean) and `public_id`
  (string or `null`), additive and `planned`, so that `<app>/v/<id>` shows the state without a
  `POST`. They are `true` and the id only while the public read answers that id; otherwise `false`
  and `null`, also when the latest row still says public but the verification is no longer
  eligible (as ADR-031 §2.2). An agent key that may read the verification reads them too: the id
  opens a subset of what that reader already sees. The fields ride in C8's route PR.

**Eligible.** It is read again at every public read, as §6.6 does for an action:

- the verification is `done` and its verdict is `VERIFIED`;
- it is not a re-check (`rechecks_of` is `null`). ADR-034 keeps re-checks off public pages, and a
  re-check's own page needs its own decision;
- it is signed: a `verification_signatures` row exists whose `kid` is not revoked (ADR-018 §5).
  Verification receipts are not anchored while anchoring is off (until January 2027), so with
  every key revoked nothing is left that a visitor could check: the page becomes the generic
  `404`. Once the verification is signed again under a current key (ADR-018a §2.5, §2.7), the
  same `public_id` answers again;
- the org's content is not erased;
- the org is not locked by the operator (ADR-005 §2.4; added 29/12/2026), as for an action's
  receipt. While a lock stands the page is the generic `404`; on unlock it comes back under the same
  `public_id`, and no row is written. A page withdrawn meanwhile stays withdrawn.
  The pages of checks without an account (ADR-038) belong to one organization of ours, so a lock
  of that one hides them all; the asker still reads the result with the secret.

`MISMATCH`, `NOT_FOUND`, `PENDING` and `UNVERIFIABLE` are never public. A page is a claim the org
publishes about a check it asked for. It is never a public statement that another party's object
is wrong or missing.

**Drift.** A later re-check does not change the publication, as for an action (ADR-034 §3: drift
does not change an action's publication). The page shows each check's `checked_at`, so it says
when the object was as stated, and never that it still is.

**A connector revoke.** A verification rests on its reading account (`account_id`, §3.9), as a
`connector_read` action receipt does. `GET /v1/connectors/accounts/{id}/public-links` counts
its public verification pages, and `DELETE …?withdraw_public_links=true` withdraws them too
(an amendment of ADR-037 §2 and api-spec §6.6a: C1's function, C2's route, C3's spec).

**The public read.** `GET /public/verifications/{public_id}`.

- **No credential,** `Cache-Control: no-store`, and the per-IP rate limit class of
  `GET /public/receipts/{public_id}`. As ADR-005 §2.11, nothing branches on the id's form beyond a
  length check, so timing does not tell a malformed id from an unknown one.
- **The generic `404`,** the same body for each case: unknown, withdrawn, replaced by a newer one,
  no longer eligible, or another tenant's.
- **The body** is built by copying an allowlist, never by deleting from the private record. Its
  `schema` is `levyrail.public_verification.v1`, and it has exactly these fields:
  - `schema`, `verification_id`, `type`, `provider`, `verdict` (always `VERIFIED`), `since`,
    `checks` (each `check`, `result` and `checked_at`, as signed) and `tier`;
  - `object_sha256`;
  - `signature`: `{ "kid", "jws" }`, the newest stored signature whose `kid` is not revoked (one
    verification can hold a revoked and a valid one), so that a visitor can check it offline with
    `verifyVerificationReceipt` / `verify_verification_receipt` and the public keys;
  - `published_at`: the `occurred_at` of the publishing row that stands (never `since`, which is
    the caller's time).
- **Never in it:** `external`, `expected`, the object's id or URL, the account, or any tenant,
  client, user, agent, key or site id.
- **Not in this version**, each needing its own amendment:
  - `anchors`: verification leaves enter the daily batch once anchoring is turned on (§3.6), and
    until then nothing public says a verification is anchored;
  - a public evidence pack: ADR-034 §4.1's public pack is an action's;
  - `confirmations`: ADR-034 §3 lists them on a verification's public page "once that page
    ships". That list comes with its own amendment of ADR-034, not here.

**What the JWS makes public.** A published JWS shows its whole signed payload (§3.6). Beyond the
allowlist, that is `iss`, `since_by`, `expected_sha256`, `external_sha256`, `code` and `failed`
(both `null` for a `VERIFIED` one), `matched_by`, `duplicate_of` and `rechecks_of` (`null` for a
publishable one).

- These are hashes, fixed labels and verification UUIDs, never a tenant id or free text (ADR-018
  §2). `expected_sha256` is keyed (§3.5), so it shows nothing about the content.
- `object_sha256` and `external_sha256` are plain sha256. They bind; they do not hide. A short
  object id (`wordpress:123`) or a short caller id (`external.action_id` without a `trace_id`) can
  be found again by trying ids (§9 point 5).
- Two orgs that check the same object get the same `object_sha256` (§3.6), so their public pages
  can be matched to one object.
- `duplicate_of`, when set, shows that the org checked the same object before, and the UUID of
  that earlier verification, which may not be public. The UUID opens nothing: every route that
  takes it answers another org with the generic `404`.
- **The publish dialog says this before the person confirms** (C8 writes it, and C9 reads the
  words): "Anyone with the link can see this check. A short page or post id, or a short id of your
  own sent with the check, can be worked out from what the page shows. Another organisation's
  public check of the same object can be matched to this one, and an earlier check of yours on the
  same object may show."

**The page.** `<app>/rv/<public_id>` shows the public read. Its words are §3.6's: "Checked by
Levyrail. Not run or approved by Levyrail." An unknown, withdrawn or ineligible link shows the
same page.

**The data (C1's migration, at the next free number after ADR-034's groups, 0185 planned; the
schema is in levyrail#2348).**

- `verification_publications`: append-only and parallel to `receipt_publications` (0097). Each
  publish and each withdrawal is a row, and the latest by `seq` per verification stands.
  - **An erasure keeps the rows,** as 0097 keeps its own: they hold ids and times only, and an
    erased org is never eligible. `erasure_apply` does not change for them.
  - It has RLS on `org_id` and a same-tenant check of `verification_id` and of the actor.
  - `public_id` is unique, and set exactly when the row is public.
- `verification_publishable(id)` is this section's eligibility, in the database.
- `set_verification_publication(…)` is `set_receipt_publication`'s twin.
  - It writes the row and its event in one transaction.
  - It raises `verification_not_found` (another org's or unknown) and `not_publishable`.
- `public_verification(public_id)` is `SECURITY DEFINER`, revoked from `PUBLIC` and granted to
  `levyrail_app` only, as `public_receipt_action` (0097); the API calls it with no org in the
  session. It applies `verification_publishable` again on every read, picks the newest signature
  whose `kid` is not revoked, and returns the allowlist alone. Every miss is zero rows.

**Owners and gates.** The contract, the OpenAPI (`planned`) and the spec are C3's. The migration
and functions are C1's, gated by C4. The route, the public read route and `/rv` are C8's, and the
route is gated by C14.

### 3.7 The full tier

| Part                                     | In full                                                                                                                                                                                                                                                                          | Owner                                                                                                         |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| 2. A second source                       | One more read per type where one exists: the public URL answers `200` and its content hash matches (WordPress, Webflow, Shopify), a Stripe event, a mail in Sent. Each type's spec lists its second read; a type without one says `second_source: none`, never a pass by default | C3 (spec per type), C1 (reads)                                                                                |
| 3. A snapshot at check time              | Opt-in per org: the read's object is stored with the evidence. The hash is always stored                                                                                                                                                                                         | C1                                                                                                            |
| 4. Duplicates                            | §3.4 in both tiers. A duplicate at the provider (two refunds of one order) is that type's own check, where its read already lists them                                                                                                                                           | C3, C1                                                                                                        |
| 7. Anchoring and eIDAS                   | The day's root, as §3.6. "Fast anchor" and the eIDAS RFC 3161 timestamp are must-have 4                                                                                                                                                                                          | the day's root: the existing anchoring job (C1); "fast anchor" and eIDAS: must-have 4's owner; C13 gates both |
| 8. Re-checks at 7 and 30 days            | A new linked verification each time (`rechecks_of`), with the first one's `expected_sha256` and `since`. A verdict different from the first one's sets `drifted: true` in its webhook body. Must-have 5 sets the rest                                                            | C1 (scheduler), C3 (spec)                                                                                     |
| 9. JSON, a proof page with QR, and a PDF | JSON is the answer. The page is §3.6 once publishing exists, with the ADR-031 QR. The PDF is must-have 7's evidence pack                                                                                                                                                         | C3 (JSON), C5/C8 (page), must-have 7's owner (pack)                                                           |
| 10. Seconds, or async                    | §3.2                                                                                                                                                                                                                                                                             | C3                                                                                                            |
| `PENDING` re-reads                       | §3.3. Each read is recorded before it is made, and no read is ever a write                                                                                                                                                                                                       | C1                                                                                                            |
| A per-field diff                         | Needs judges and ports to return each compared field's keyed hash: a change to every adapter, in its own ADR                                                                                                                                                                     | C3                                                                                                            |

**A refund made twice (amended 28/12/2026).** A refund passes every check, and the read shows a
second one of the same payment or order, with the same amount and currency, not failed or canceled,
and not provably made before the time the check counts from (the token's, or `since`). Then the
answer is `unknown` / `ambiguous`, which a verification shows as `UNVERIFIABLE`: "more than one
object matches". It is so also when the agent names one of the two: the source shows the money going
back twice, and one of them may be a mistake, so a person looks. Two equal refunds that were both
intended get the same answer. A refund of another amount or currency, one that failed or was
canceled, and one made before that time do not count as the second. A verdict already stored is not
changed by a refund made later; a new check sees it. In WooCommerce, where one recorded by hand
counts too, a reported refund is still read alone: there the rule holds only when no id was
reported, until its port reads the order's list as well.

### 3.8 The counter and the quota

- **`GET /v1/usage`** (spec §6.5, amended) gains
  `verifications: { limit, used, remaining, resets_at }` next to `actions`, the same four fields (corrected 24/12: three were listed here; the
  contract and §6.5 have four, and they win).
- **The same answer gains `api_keys: { limit, live }`** (coordinator, levyrail-ops #4 8006248922
  point 3, additive under the v1 freeze): `limit` is `LEVYRAIL_FREE_MAX_KEYS` (default 10) and
  `live` the org's keys that count toward it, unrevoked and not expired (ADR-005 §2.9 and the trial
  rule 5): the same count the `409` check uses (OAuth grants, ADR-011a §2.7, once they exist, counted by both), so the
  dashboard never shows a key left that the create refuses. Counts, not money. It is the person's
  view: present for a session or a person's key, and never served to an agent key, so an agent
  credential does not learn the org's key inventory (least disclosure). It lets the dashboard say how many
  keys are left before `409 key_limit_reached`.
- **What counts:** a verification counts when it is created (`201` or `202`), whatever its verdict.
  A replay does not count, and neither does a re-check Levyrail made itself.
- **The free tier's daily number** is 20 verifications (§9), a configuration value
  (`LEVYRAIL_FREE_VERIFICATIONS_PER_DAY`, default 20). Over it, the answer is
  `429 quota_exceeded`. It is counted per account (ADR-005 §2.10, amendment of 2/1/2027, proposed).
- **The dashboard's receipt counter** (must-have 3, built by C5/C8) shows verifications on their
  own line.
- **Cost (rule 7).** Lite has no model cost. The reads have a declared cost of `0`, which
  `GET /v1/verifications/{id}` shows as `cost: { state: "known", amount_micros: "0" }`, never as
  missing. A verification receipt carries no cost (§3.6). Nothing is charged before there is a
  legal entity.

### 3.9 The data (C1)

C1's migration, with RLS on each table (rule 2) and a two-tenant test:

- **`verifications`:**
  - `id`, `org_id`, `client_id`, `agent_id` (null for a person), `api_key_id`,
    `created_by_user_id` (null for an agent);
  - `type`, `provider`, `account_id` (same-tenant check against the connector accounts),
    `object_id`, `since`, `tier`, `wait`, `external` (jsonb, the bounded fields of §3.2);
  - `idempotency_key`, `request_sha256`, `expected_sha256`, and `payload` (§3.5, nullable, cleared
    after the last read that needs it);
  - `state`, `verdict`, `code`, `failed`, `matched_by`, `decided_at`;
  - `duplicate_of` and `rechecks_of`, each with a same-tenant check;
  - `created_at`.
  - **Constraints:**
    - unique `(org_id, agent_id, idempotency_key)` for agents, and `(org_id, idempotency_key)` for
      people's `user:` keys;
    - the verdict columns are set once: a trigger refuses any change after `done`.
- **`verification_checks`:** each read and its evidence. They are written before the verdict, in
  the same transaction as it, by `record_verification_read`.
- **`verification_events`:** the ledger, append-only.
- **`verification_signatures`:** §3.6.
- **Jobs:** one `verify_only` job per verification, unique by verification. A full re-read or
  re-check is a new job.
- **Erasure:** an org's erasure removes `payload`, `external` and any snapshot. The hashes, verdicts and
  signatures stay, as for actions.

### 3.10 The order of the verification queue (accepted by the maintainer, 31/12/2026)

- **The rule:** due `verify_only` jobs are claimed **by organisation in turn**, not strictly by
  `run_after`. Each claim serves first the organisations whose last claimed job is oldest (an
  organisation never served first), one job each per round, that organisation's oldest due job
  first; rounds repeat until the claim's limit. One organisation's backlog, or checks that never
  answer, can then delay every other organisation by at most one job per round.
- **One claim at a time:** claims serialise on an advisory lock (`claim:verification`), so parallel
  workers see each other's turns.
- **No cap in flight:** the rule orders claims; it does not limit how many jobs of one organisation
  are being worked at once. If only A has due jobs, A can fill every lane, and an organisation
  whose job becomes due later waits for a lane to free.
- **What is stored:** the time of each organisation's last turn (a job claimed or given up), per
  queue (`org_claim_turns`,
  lane `verification`), written by the claim in its own transaction. It is not content: it holds
  no id of a verification and is kept on erasure as the org row is.
- **Unchanged:** the lease, the give-up after five claims, at most the limit of jobs handled per
  claim (claimed and given up together), the public checks' own lane (ADR-038 §2.7), and the order
  of one organisation's own jobs.
- **Later:** the chat, signing, anchor and mail queues may use the same table with a lane
  of their own, each by its own ADR line.

## 4. Hard rules

- **Rule 1:** no money moves. The quota counts calls, never amounts.
- **Rule 2:** the tenant comes from the credential. `account` is checked against the credential's
  org, and another org's id is `404`. `external` never finds anything. `duplicate_of` respects the
  caller's read rights (§3.4).
- **Rule 3:** the row, its event and its job commit in one transaction. So do the verdict, its
  checks and its event.
- **Rule 5:** reads only. Nothing here sends a write to a provider.
- **Rule 6:** §3.3. A `200` from the caller's own tool means nothing here.
- **Rule 7:** a declared zero, §3.8.
- **Rule 16:** two orgs and two sites in every test (§6).

## 5. Where calls come from

Every source calls the same route and sets `external.source`:

| Source                                                                               | Method                                                                                                                                                                             | Owner                                    |
| ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| API                                                                                  | `POST /v1/verifications`, `GET /v1/verifications/{id}`                                                                                                                             | C2 (route), C3 (spec)                    |
| MCP                                                                                  | Tool `verify`, described so a model calls it after any write it made with another tool (decision B); tool `get_verification`                                                       | C3                                       |
| n8n                                                                                  | The node's operation "Verify", placed after any node that writes                                                                                                                   | C3                                       |
| SDK (TS, Python)                                                                     | `verify()`, `getVerification()`                                                                                                                                                    | C3                                       |
| Framework wrappers (OpenAI Agents, LangChain/LangGraph, Vercel AI, Claude Agent SDK) | An after-tool hook that calls `verify()` for each write tool mapped to a type, and a completion gate that refuses "done" without a `VERIFIED` verification (must-have 2). Own spec | C3, with the owner the coordinator names |
| x402                                                                                 | Pay-per-verification without an account needs its own ADR: the payer's wallet would be the principal, which rule 2 as written does not cover (§9)                                  | C3, C13                                  |

## 6. Acceptance tests (two orgs, two sites each)

1. **Lite, `VERIFIED`:** a `notion.create_page` made after `since` gives `VERIFIED`, and a signed
   `levyrail.verification_receipt.v1` that both offline verifiers accept. Org B's key on org A's id
   answers `404`, and so does another agent of org A.
2. **`MISMATCH`:** a different title gives `MISMATCH` with `failed: "title"`. No title is in the
   record or the receipt.
3. **`NOT_FOUND`:** an id the source does not have.
4. **`UNVERIFIABLE`:** no credential; a broken answer; an object older than `since` (Notion with the
   right title, and Shopify); the same second as `since`, with its hint.
5. **`PENDING`:** a scheduled post. `lite` ends `PENDING`, signed. `full` reads again and ends with
   the last read's verdict.
6. **Wait:** a read longer than 10 seconds answers `202`. Then `GET` and a replay both give the
   verdict, and the webhook is sent once.
7. **Idempotency:** a replay is `200` and is not counted again. The same key with another body is
   `409`. A missing key is `400`.
8. **Duplicates:** a second `VERIFIED` of the same object within 30 days carries `duplicate_of`.
   One made by another agent of the same org does not appear to an agent key; two clients of one
   org never see each other's.
9. **Rule 2:** org A's key with org B's `account` is `404`. A body naming another org in `external`
   changes nothing.
10. **The request checks:** `type_not_verifiable`, `object_required`, `object_mismatch`,
    `object_not_accepted`, `invalid_since` (8 days back, 2 minutes ahead), `account_mismatch` and
    `sandbox_not_verifiable`.
11. **Roles and scopes:** a `viewer` session gets `403 insufficient_role`; an `approver` session
    passes; a human key of a user lowered from `approver` to `viewer` gets `403` on its next call;
    an agent key without `actions:write` gets `403 forbidden_scope`; the ADR-017 drift test finds
    the route in its table.
12. **The payload is kept only while needed:** after the last read it is gone from the database;
    a re-check after an org's erasure is `UNVERIFIABLE`; an empty plan is never `VERIFIED`.
13. **No write:** the fake provider of every test records zero writes.
14. **Old verifiers:** a v1/v2-only verifier given the new schema answers `malformed`.
15. **Usage:** `GET /v1/usage` counts one per verification and none per replay, and the free quota
    answers `429 quota_exceeded` past its number.
16. **Verdict once:** an update of a `done` row's verdict is refused by the database.
17. **Publishing (§3.6a), two orgs, two sites:**
    - an `admin` of org A publishes A's `VERIFIED`, signed verification; the public read returns
      exactly the allowlist, with no `anchors` and no `confirmations`, and its JWS verifies offline;
      the publication row and its `verify_only.published` event commit together;
    - a second `true` returns the same id and writes nothing; `false` ends the link at once and
      `false` again writes nothing; `true` again mints a new id, and the old id is the generic
      `404`;
    - `MISMATCH`, `NOT_FOUND`, `PENDING`, `UNVERIFIABLE`, a re-check, a pending signature and a
      revoked `kid` are each `409 not_publishable`; `true` on a published one that became
      ineligible is `409` too;
    - one that becomes ineligible after publishing (the org erased, the key revoked) reads as the
      generic `404`; the `404` body is identical for an unknown, a withdrawn, an ineligible and a
      malformed id;
    - org B's session gets the generic `404` for A's verification, and B's public id never shows
      A's; a `viewer` or `approver` of A gets `403 insufficient_role`; an agent key gets
      `403 wrong_principal_kind` and a person's key `403 session_required`; a request without CSRF is refused; an unknown field or a body over
      1 KiB is `400 validation_failed`;
    - the public body never has `external`, `expected`, an object id or any tenant id; the per-IP
      limit answers `429` past its number;
    - in the database, with two orgs: B cannot read or set A's `verification_publications` rows;
      an `UPDATE` or `DELETE` of the table is refused, and an erasure keeps A's rows while A's page
      is the generic `404`; `levyrail_worker` and `levyrail_auth` may not run
      `public_verification`, and `levyrail_app` with no org in the session gets the allowlist and
      nothing else;
    - a verification signed under a revoked and under an active `kid` is public and shows the
      active one; with only a revoked one it is the generic `404`, and the same `public_id`
      answers again once it is signed under a current key;
    - the owner's `GET /v1/verifications/{id}` shows `public: true` and the id while the page
      answers, and `false` and `null` once it no longer does; an agent key's read shows the same;
    - a connector revoke with `withdraw_public_links=true` withdraws A's verification pages on
      that account, and the count before it includes them; B's pages are untouched.

## 7. Plan (rule 11, each PR stands alone)

1. **C3:** the contract and spec (§3.2–§3.8), the OpenAPI marked `planned`, and the mock. The
   amendments of api-spec §1.6 and §6.5 ride along.
2. **C3:** the amendments of ADR-018 §2/§6, ADR-018a §2.5, ADR-023 §2.1, ADR-028 §2.2/§2.3,
   and ADR-017 §2.2 (the `approver` row), in one docs PR that each owner reviews. ADR-005 §2.9 and
   the key rules are unchanged (§3.2).
3. **C1:** the migration (§3.9, the `event_types` CHECK included), then the db functions.
4. **C1:** the port's union, the worker's read and the synthetic plan (§3.4).
5. **C2:** the routes.
6. **C1:** the builder and the signer job. **C3:** both verifiers and the shared vectors. C13 gates
   both.
7. **C3:** SDK `verify()`, MCP `verify`, the n8n operation; then the framework wrappers' spec.
8. **C5/C8:** the counter and the owner's page.
9. **Full:** second sources per type, re-checks, the snapshot opt-in and `PENDING` re-reads, each
   its own PR.

10. **Publishing (§3.6a),** in this order: C3 the contract and spec; C1 the migration and its
    functions; C8 the route with the ADR-017 row and its probe, then the public read and `/rv`; C1
    and C2 the connector revoke's count and withdrawal.

Lite (steps 1–7) is due by 12/1 (7887667318). Full follows in the same window where it can.

## 8. Rejected

- **A verification as an action with empty policy, approval and execution:** §3.1.
- **A v3 of the action receipt:** it would hold keys that never apply, and readers of the action
  schema would have to learn that "no approval" can be valid.
- **Keeping F1's "used once" key:** a re-check could then never pass.

## 9. Maintainer decisions (23/12/2026, 7987562826)

Each point follows the proposal: (1) `POST /v1/verifications`; (2) `since` required, at most 7 days
back; (3) x402 without an account in its own ADR; (4) the free tier is **20 verifications a day**, a
configuration value; (5) publishing as for an action, in a later PR. The points as they were put:

1. **The route's name:** `POST /v1/verifications` (proposed: a verification has an id, a state and
   a `GET`) or the `POST /v1/verify` named in the request.
2. **`since`:** required, at most 7 days back (proposed); or optional, with a receipt that then
   claims nothing about when the object was made.
3. **x402 without an account** (§5): a separate ADR (proposed), so this one stays inside rule 2 as
   written.
4. **The free tier's daily number of verifications** (§3.8).
5. **A public page for a verification:** publishing as for an action (proposed, a later PR), or
   never public. A published page shows `object_sha256`, which a short object id can be recovered
   from (§3.6). **Decided: publishing as for an action, set out in §3.6a (25/12/2026).**
