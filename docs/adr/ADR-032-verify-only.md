# ADR-032 — Verify only: one call, a signed verdict on an action Levyrail did not run

- Status: **Proposed** on 23/12/2026; needs maintainer approval. §8 lists the decisions that need
  the maintainer. Pre-debut must-have 1 (levyrail-ops #4, 7886360251) and decision A of 20/12
  (7887667318).
- Date: 2026-12-23
- Ticket: pre-Product-Hunt item 1, the verify-only API · hard rules 1, 2, 3, 6, 7, 8 and 16
- Owner of what follows: the spec, the contract, the OpenAPI, the SDK, MCP and n8n methods are C3's;
  the table, its RLS and the database functions are C1's; the route is C2's (C3 writes its spec and
  contract); the worker's read is C1's; the signer, the receipt standard's new schema and anchoring
  are C13's (ADR-018, ADR-023); the dashboard counter is C5/C8's.
- Builds on: ADR-018 (signed receipts), ADR-018a (keys), ADR-023 (anchoring), ADR-028 (outbound
  webhooks), F1 §4a (the connector read, its evidence and its key), ADR-020 §3.2 (reads by id).

## 1. What exists today (asked in 7886360251 item 1)

Nothing does this. Every verification today starts from a **proposal**:

- `POST /v1/actions` writes an action. Policy decides, a person may approve, and Levyrail either
  runs it (managed) or issues an execution token (delegated).
- In delegated mode the agent acts and reports with `POST /v1/actions/{id}/result`. The worker then
  reads the source with a read-only credential, and the receipt is signed.
- The read proves "made for this action" by time: the object's own time must be **after the
  execution token** (F1 §4a.1). Without a token there is no such bound.
- **Every source starts from a proposal:** the MCP tools (`propose_action`, `report_result`), the
  n8n node, both SDKs and x402 (§4.14). None verifies an action that Levyrail never saw.

What can be reused as it is:

- every verifier adapter's `verification_plan` and judge in `packages/connectors-verified`, and the
  worker's reads through the `ConnectorPort`;
- the read-only connector accounts and their `credential_ref`;
- the signer, the keys and the offline verifiers (ADR-018, ADR-018a);
- the daily Merkle root (ADR-023);
- outbound webhooks (ADR-028).

## 2. Context

The maintainer's decision A (7887667318): "one call, full proof" is the core per-call product. An
agent acts with its own tools, then asks Levyrail "is it really there?". Levyrail reads the source
and answers with a signed verdict. No proposal comes first. This is the pay-per-verification entry
point, and "bring your own control plane": Levyrail adds verification, it does not replace what
the customer already runs (Agent 365, n8n, LangSmith, OpenTelemetry).

The ten parts of decision A are delivered in two tiers. **Lite** is parts 1, 5 and 6: the source
read with a field diff, the verdict, and the signed receipt. **Full** adds parts 2–4 and 7–10. This
ADR fixes the call, the verdict, what is stored and the receipt for both tiers, and specifies
lite completely. Each full part is either in this ADR (§3.7) or named with the ADR that owns it.

## 3. Decision

### 3.1 A verification is its own record, not an action

A verify-only call writes one row of a new table, `verifications` (C1, §6), never an `actions` row.

- **Why not an action.** An action carries a policy decision, an approval, an execution and a cost
  hold, and its receipt says who allowed it (ADR-018 §2). A verification has none of these.
  Writing it as an action with empty fields would make every action reader handle "no policy, no
  approval", and the receipt would say less than it seems to. A verification's receipt says
  exactly one thing: what an independent read found, at what time, against what the caller
  expected.
- **What it shares with actions.** The adapter registry and its judges, the connector accounts,
  the worker's reads, the signer and keys, the Merkle root, the webhooks, the public receipt page,
  and the org's receipt counter (§3.8).

### 3.2 The call

`POST /v1/verifications`, with an agent key (scope `verifications:write`, new) or a person's key.
`Idempotency-Key` is required (spec §1.6). The tenant (org, client, agent) comes from the key,
never from the body (rule 2).

```json
{
  "type": "notion.create_page",
  "account": "<connector account id, optional>",
  "expected": { "parent": { "kind": "page", "id": "…" }, "title": "Launch notes" },
  "object": { "id": "<the provider's object id, optional for types that find it>" },
  "since": "2026-12-23T09:00:00Z",
  "tier": "lite",
  "mode": "sync",
  "external": {
    "source": "n8n",
    "action_id": "<the caller's own id, ≤ 255>",
    "trace_id": "<W3C trace-id, 32 hex>"
  }
}
```

- **`type`**: an action type whose adapter has a connector read (F1 §4a). The registry lists which
  types accept verify-only. An adapter marked `undo_only` is accepted too, because a reverse read
  is a read. A type with no read (`http.request`) is `422 type_not_verifiable`.
- **`expected`**: the same payload the type's adapter takes on `POST /v1/actions`, validated by its
  `prepare`. It is the claimed end state, never a command: Levyrail sends nothing to the provider
  except reads.
- **`object.id`**: the provider's id when the agent has it. A type that finds its object by a
  payload key (a Shopify handle, a WordPress slug) may leave it out. A type that needs it and does
  not get it is `422 object_required`.
- **`since`**: the time before which the object must not have been made or changed, in place of
  the execution token (§3.4). It is required, no more than 7 days back, and not in the future
  (`422 invalid_since`). The receipt names it as the caller's claim, never as Levyrail's
  observation.
- **`account`**: one of the org's connector accounts for the type's provider. The rules are those
  of `POST /v1/actions` (F1 §5, `account_mismatch`). Another org's account is `404`, the same
  answer as for none.
- **`tier`**: `lite` (the default) or `full` (§3.7).
- **`mode`**: `sync` (the default) waits up to 10 seconds. `async` answers `202` at once. A sync
  call whose read has not ended in 10 seconds also answers `202`, never a guess. The result then
  comes by webhook (`verification.completed`, ADR-028 allowlist) and from
  `GET /v1/verifications/{id}`.
- **`external`**: ids the caller gives so the receipt can be joined to its own system. They are
  stored and shown as the caller's (`claimed_by_caller`), are never used to find or authorise
  anything, and are length- and pattern-checked. `source` is one of `api`, `mcp`, `n8n`, `sdk_ts`,
  `sdk_python`, `x402`, `langchain`, `openai_agents`, `vercel_ai`, `claude_agent_sdk` or `other`.
  The client libraries set it themselves (§5).

Answers: `201` (a new verification, with its verdict), `200` (a replay of the same key and body),
`202` (pending), `409 idempotency_key_mismatch`, `422` (the codes above and the adapter's
`invalid_payload`), `429 rate_limited` / `quota_exceeded`, and `404` for an unknown account.

### 3.3 The verdict

Each verification ends in one of five verdicts. They map onto the judges' existing results, so no
judge changes meaning:

| Verdict        | From the judge                                                                                                                                  | Meaning                                                                                                 |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `VERIFIED`     | every planned read is `pass`                                                                                                                    | the object is there as expected, read at the source after `since`                                       |
| `MISMATCH`     | any read is `fail` (`mismatch`), with its `failed` code                                                                                         | the object is there but differs: `diff` lists each field read, as expected and as found (§3.5)          |
| `NOT_FOUND`    | `unknown` / `item_not_found` (or the type's equivalent), on a read that succeeded                                                               | the source answered and has no such object                                                              |
| `PENDING`      | `unknown` with a code the adapter marks as transient: `not_published` (scheduled), a provider `429` or `5xx`, `same_second_as_token` on `since` | not decided yet. With `full`, Levyrail reads again by itself (§3.7). With `lite` the caller calls again |
| `UNVERIFIABLE` | any other `unknown`: no credential, a read error that is not transient, a broken answer, `ambiguous`, `object_older_than_token`                 | Levyrail cannot say. It is never shown as a pass                                                        |

Rule 6 holds as it does for actions. `VERIFIED` needs stored evidence of a read that passed. A
missing read, or missing evidence, is never `VERIFIED`. `object_older_than_token` (the object
predates `since`) is `UNVERIFIABLE`, not `MISMATCH`: the object exists, but this call cannot show it
was made by the action the caller means.

### 3.4 "Made for this action" without a token

The judges take the token's time from the read's context (`token_issued_at`, port.ts). For a
verification, the worker passes `since` in that field, and the judge is not changed.

The proof is therefore weaker than an action's, and the receipt says so in words. "Made after
<since>, as the caller stated" replaces "made after Levyrail issued the execution token". A caller
that sets `since` too early gets a weaker proof, never a false one: the object's own time is still
read at the source.

The F1 §4a.3 evidence key `(org, provider, object_id)`, "used once", does **not** apply. Verifying
the same object twice is normal: it is how a re-check works. A verification's evidence is keyed by
its own id. A second `VERIFIED` of the same object in the same org within 30 days answers with
`duplicate_of`, the earlier verification's id (part 4, in lite as well). That is information, not a
refusal.

### 3.5 What is stored, and the diff

- **The row:**
  - the org, client and agent (from the key) and the key's id;
  - `type`, `account`, `object_id`, `since`, `tier`, `external` and the caller's
    `Idempotency-Key`;
  - the verdict and the time the read ended;
  - `request_hash`, the sha256 of the canonical body.
- **`expected` is not stored as sent.** Only its hash is stored, plus the fields the judge compared
  (the field name and the expected value's sha256). Customer content stays out by default
  (decision A part 10). With `snapshot: true` (full only, an opt-in the org sets once), the read's
  object is stored as the evidence's snapshot (§3.7).
- **The diff:** one entry per compared field: `field`, `expected_sha256`, `found_sha256` and
  `equal`. Values are shown only where the adapter already shows them on a receipt (a status, a
  time, a count). A title or a body is compared by hash only.
- **Events:** `verification.created`, `verification.completed`, and in full `verification.rechecked`
  and `verification.drifted`. They are written in the same transaction as the state change
  (rule 3). The table is append-only for its outcome: a re-check is a new linked row (§3.7), never
  an update of the old verdict.

### 3.6 The receipt

A verification is signed under a **new schema**, `levyrail.verification_receipt.v1` (ADR-018 §2
allows a new schema; an action's `levyrail.signed_receipt.v1/v2` is unchanged). Its keys:

- `schema`, `verification_id`, `org`, `issued_at` and `verdict`;
- `type`, `provider`, `object_id` and `since`, marked as the caller's;
- `expected_sha256`;
- `checks`: each read with its `checked_at`, the judge's verdict code and the evidence fields of
  ADR-018 §2;
- `diff` (§3.5);
- `external`, marked `claimed_by_caller`;
- `duplicate_of` and `rechecks_of` (a re-check names the first);
- `tier`.

There is no `policy`, `approval`, `execution` or `cost`. Its absence is what this schema says: "no
action was authorised or run by Levyrail".

Both offline verifiers (TS, Python) accept the new schema with exactly its own keys, as ADR-020
§3.6 did for v2. A v1-only verifier answers `unsupported_schema` (ADR-018 §6), never `valid`.

The receipt joins the daily Merkle root like any other receipt (ADR-023). Its public page is the
one an action's uses, with words of its own: "Checked by Levyrail. Not run or approved by
Levyrail."

### 3.7 The full tier

Each full part has one owner:

| Part                                     | In full                                                                                                                                                                                                                                                                                                  | Owner                               |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| 2. A second source                       | One more read per type where one exists: the public URL answers `200` and its content hash matches (WordPress, Webflow, Shopify), a Stripe event, a mail in Sent. Each type lists its second read in its adapter. A type without one says `second_source: none` on the receipt, never a pass by default. | C3 (spec per type), C1 (reads)      |
| 3. A snapshot at check time              | Opt-in, §3.5. The hash is always stored                                                                                                                                                                                                                                                                  | C1                                  |
| 4. Duplicates                            | §3.4 in both tiers. Provider-level duplicates (two refunds of one order) where the read already lists them (ADR-011c)                                                                                                                                                                                    | C3, C1                              |
| 7. Anchoring and eIDAS                   | The day's root as today (ADR-023). "Fast anchor" and the eIDAS RFC 3161 timestamp follow must-have 4                                                                                                                                                                                                     | C13                                 |
| 8. Re-checks at 7 and 30 days            | One new linked verification each time (`rechecks_of`), with a webhook on any verdict change (`verification.drifted`). Must-have 5 fixes the rest                                                                                                                                                         | C1 (scheduler), C3 (spec)           |
| 9. JSON, a proof page with QR, and a PDF | JSON is the answer. The page is §3.6 with the ADR-031 QR. The PDF is the evidence pack of must-have 7                                                                                                                                                                                                    | C3 (JSON), C5/C8 (page), C13 (pack) |
| 10. Seconds, or async                    | §3.2                                                                                                                                                                                                                                                                                                     | C3                                  |
| `PENDING` re-reads                       | Full only: Levyrail reads again after 2, 5 and 15 minutes, then the verdict stands as `UNVERIFIABLE`. Each read is recorded before it is made. No read is ever a write                                                                                                                                   | C1                                  |

### 3.8 The counter and the quota

Each verification counts once on the org's receipt counter (must-have 3), on its own line next to
actions. A replay does not count, and neither does a re-check Levyrail made itself.

The free tier's daily quota counts verifications separately from actions (spec §6.5). The number is
a maintainer decision (§8). Nothing is charged before there is a legal entity. Lite has no model
cost: the reads are provider API calls with a declared cost of `0` (rule 7: shown as a known zero,
never as a missing value).

## 4. Hard rules

- **Rule 1:** no money moves. The quota counts calls, never amounts.
- **Rule 2:** the tenant comes from the key. `account` is checked against the key's org. Another
  org's id answers `404`. `external` never finds anything.
- **Rule 3:** the row, its event and its read job commit in one transaction.
- **Rule 5:** reads only. Nothing in this ADR sends a write to a provider, so there is nothing to
  resend.
- **Rule 6:** §3.3. `VERIFIED` only on a stored passing read. An HTTP `200` from the caller's own
  tool means nothing here.
- **Rule 7:** declared zero, §3.8.
- **Rule 16:** two orgs and two sites in every test, below.

## 5. Where calls come from

Every source calls the same route, and each sets `external.source`:

| Source                                                                               | Method                                                                                                                                                              | Owner                 |
| ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- |
| API                                                                                  | `POST /v1/verifications`, `GET /v1/verifications/{id}`                                                                                                              | C2 (route), C3 (spec) |
| MCP                                                                                  | tool `verify`, written so a model calls it after any write it made with another tool (decision B), and `get_verification`                                           | C3                    |
| n8n                                                                                  | the node's operation "Verify", after any node that writes                                                                                                           | C3                    |
| SDK (TS, Python)                                                                     | `verify()`, `getVerification()`                                                                                                                                     | C3                    |
| Framework wrappers (OpenAI Agents, LangChain/LangGraph, Vercel AI, Claude Agent SDK) | an after-tool hook that calls `verify()` for each write tool mapped to a type, and a completion gate that refuses "done" without a `VERIFIED` receipt (must-have 2) | C3, C11               |
| x402                                                                                 | pay-per-verification without an account. It needs its own ADR, because the payer's wallet would be the principal, against rule 2 as written (§8 question 3)         | C3, C13               |

## 6. Acceptance tests (two orgs, two sites each)

1. **Lite, `VERIFIED`:** a `notion.create_page` made after `since` gives `VERIFIED` and a signed
   `levyrail.verification_receipt.v1` that both offline verifiers accept. Org B's key on org A's
   verification id answers `404`.
2. **`MISMATCH`:** a different title gives `MISMATCH`, whose `diff` holds `title` with
   `equal: false` and hashes only, never the title.
3. **`NOT_FOUND`:** an id the source does not have.
4. **`UNVERIFIABLE`:** no credential; a broken answer; an object older than `since`.
5. **`PENDING`:** a scheduled post. `lite` answers `PENDING` and stops; `full` reads again and ends.
6. **Sync timeout:** a read longer than 10 seconds answers `202`, and the webhook brings the result.
7. **Idempotency:** a replay is `200` with the same id and is not counted again. The same key with
   another body is `409`.
8. **Duplicate:** a second `VERIFIED` of the same object within 30 days carries `duplicate_of`.
9. **Rule 2:** org A's key with org B's `account` answers `404`, and the body's `external` changes
   nothing.
10. **No write:** the fake provider of every test records zero writes.
11. **Old verifiers:** a v1-only verifier given the new schema answers `unsupported_schema`.
12. **Counter:** the dashboard counts one per verification, none per replay, and the free quota
    answers `429 quota_exceeded` past its number.

## 7. Plan (rule 11, each PR stands alone)

1. C3: the contract and spec (`POST`/`GET /v1/verifications`, the verdicts, the receipt schema),
   with the OpenAPI marked `planned` and the mock.
2. C1: the migration (`verifications`, events, RLS, two-tenant tests), then the db functions.
3. C1: the worker's read with `since` in place of the token.
4. C2: the routes.
5. C13 with C3: the signer and both verifiers for the new schema, with shared vectors.
6. C3: SDK `verify()`, MCP `verify`, the n8n operation, then the framework wrappers.
7. C5/C8: the counter, and the receipt page's wording.
8. Full: second sources per type, re-checks, snapshot opt-in, pending re-reads; each its own PR.

Lite (steps 1–6) is due by 12/1 (7887667318). Full follows in the same window where it can.

## 8. Needs maintainer decision

1. **The route's name:** `POST /v1/verifications` (proposed: a verification has an id, a state and
   a `GET`) or the `POST /v1/verify` of the request.
2. **`since`:** required, at most 7 days back (proposed); or optional, with a receipt that then
   claims nothing about when the object was made.
3. **x402 without an account** (§5): a separate ADR (proposed), so this one stays inside rule 2 as
   written.
4. **The free tier's daily number of verifications** (§3.8).
5. **The new receipt schema** (proposed) rather than a v3 of the action receipt with empty
   policy, approval and execution.
