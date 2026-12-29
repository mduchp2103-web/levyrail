# ADR-020 — Undo an action

- Status: **Accepted** on 18/12/2026: the decisions D-u1 to D-u4 of §7 were approved as proposed
  (levyrail-ops #4, 7835113051). Wave 2, undo. Amendment A1 (§8) was accepted on 18/12/2026
  (levyrail-ops #4, 7843798518). Amendments A2 (§9) and A3 (§10) were accepted on 18/12/2026
  (levyrail-ops #4, 7854460735). Amendment A4 (§11, the Webflow reverse) was accepted on 21/12/2026
  (levyrail-ops #4, 7912616913). Amendment A6 (§13, the public view of an undo) was accepted on
  29/12/2026 (levyrail-ops #6, 8178195422, item 5).
- Date: 2026-12-13
- Ticket: wave 2 · hard rules 2, 3, 4, 5, 6, 7 and 16
- Agreed so far, on issue #278:
  - the meaning (an undo is a new action) and the split of the work, C3 7667911104;
  - the split, and "an undo always needs approval" as the proposed default for C4 to confirm,
    coordinator 7667927629.
- Amends: ADR-006 (a new column on `actions`), ADR-008 (the policy cannot ALLOW an undo), ADR-018
  (two receipt fields, §2.7); A6 adds an unsigned `undone` to the public receipt, and so amends
  ADR-005 §2.11 (its allowlist) and spec §6.6. Code starts on 17/12, after this ADR merges
  (rule 8).
- Owners of the code that follows:
  - C1: the migration, the two columns, their checks and index, the database functions and their
    tests (§2, §4, §5 items 1–12), and the worker's `cms.unpublish_post` with test 27 (§6 item 2a)
    and the worker reads of the reverse types (§6 item 4).
  - C3: the reverse of each action type and what verifies it, the types with no undo, the route
    `POST /v1/actions/{id}/undo`, the contract and the receipt fields (§3, §5 items 20–26 and 28).
  - C2 and C5: the button and the receipt view.

## 1. Context

A person who approved the wrong post, or approved the right post at the wrong time, wants it back.
Today they must undo it by hand in WordPress (or Slack, Notion, …), and the receipt keeps saying
"published" with nothing that links to the repair.

Levyrail cannot roll an action back in place:

- events are append-only and a receipt is never edited (rule 3; ADR-018 §3);
- the external system has already changed, so "back" is itself a mutating external call, which needs
  the same policy, approval, record-before-call, unknown-outcome and verification rules as any other
  (rules 4, 5, 6).

## 2. Decision (database and state, C1)

### 2.1 An undo is a new action

An undo is an ordinary row of `actions`, proposed, approved, executed and verified like any other,
with its own events, cost and receipt. It differs from a forward action in two columns:

- `actions.undoes_action_id uuid NULL`: the action it reverses. Set at insert, never changed: the
  existing `actions_guard` trigger (0024) already refuses a change to any column but the statuses.
  Null for every forward action and for every row from before the column.
- `actions.proposed_by_user_id uuid NULL`: the person who proposed an undo from a session (§3.5),
  set from the credential, never the body; null when the agent proposed it. Immutable the same way.
  The action view shows it next to the receipt ("proposed by <person> for <agent>"), so a person's
  undo is never recorded as the agent's own act. It is **not** part of the signed body: ADR-018 §2
  keeps user ids out of the signed payload, and v2 is v1 plus `undoes` only (§3.6).

The undo copies from the original, and the database checks at insert that they are equal: `org_id`,
`agent_id`, `api_key_id`, `sandbox`, `execution_mode`, `target_kind`, and `site_id` when the
original has one. `api_key_id` is copied for every principal, so an `api_key` kill switch on the
agent's key covers its undos too, whoever proposed them. Its `type` is the reverse type named in §3
for the original's type (the database checks only that it is not null; the mapping is the adapter's,
§3).

A `cms_post` undo (`cms.unpublish_post`, §3.2) keeps `target_kind = 'cms_post'`, so
`actions_target_shape` applies. It takes `workflow_id`, `site_id`, `post_id` and
`source_draft_digest` from the original, and `draft_version` is the post's `modified_gmt` in the
original's stored evidence: the version the executor expects to find before it unpublishes (§3.1).
`actions_one_open_per_post` also applies: an undo cannot be proposed while another action on the
same post is open, and the API answers that `409 target_busy`, not `undo_exists`. Every unique
violation is mapped by its constraint name, never as a class.

Idempotency: an undo proposed by a person (a session or a human key, §3.5) stores its
`Idempotency-Key` as `user:<proposed_by_user_id>:<key>`, in `actions.idempotency_key` and as the
claimed key of `idempotency_keys` (whose primary key is `(org_id, key)`, org-wide), so a person's
key never shares the agent's namespace at either layer. Four rules keep the namespace closed:

- an **agent key's** `Idempotency-Key` that starts with `user:` is refused on every route that takes
  one, `400 validation_failed` (an amendment of api-spec §1.6, §3.6), so an agent cannot reach a
  person's namespace;
- a person's key on `POST /v1/actions/{id}/undo` is at most 213 characters, so the stored key (42
  characters of prefix) stays within the 255 of api-spec §1.6; other routes are unchanged;
- the database checks it on `actions` as well (defence in depth): a row with `proposed_by_user_id`
  null has a key that does not start with `user:`, and a row with it set has a key that starts with
  `user:<proposed_by_user_id>:`;
- the migration of §6 item 1 first counts the stored `actions` and `idempotency_keys` rows whose key
  starts with `user:` and stops if there is one (none is expected: no SDK makes such a key), so no
  stored agent key can collide with a person's.

An agent's key is stored as it is today.

Tenant (rule 2): `undoes_action_id` and `proposed_by_user_id` are parent references, so they get the
same-org trigger (`check_refs_same_org`, which has no parent-org exception since 0110). The original
is found by id in the org of the credential only (`org_id = <session or key org>`, not merely
visible under RLS): an action outside the bound org, including a client's action from an agency
session bound to another client (api-spec §6.3a), is "not found", never "not undoable".

### 2.2 What can be undone

An undo may be proposed only if the original, read `FOR UPDATE` in the same transaction:

1. has `execution_status = 'SUCCEEDED'`;
2. is not itself an undo (`undoes_action_id IS NULL`): undoing an undo is a new forward action, not
   a chain (v1);
3. is of a type that has a reverse (§3); otherwise the function raises and the API answers
   `409 not_undoable`;
4. has no live undo (§2.3);
5. has a **known target** in its stored evidence: for a managed original, the post's `modified_gmt`
   from the independent read; for a delegated original, an `object_id` whose read passed the
   identity and time checks (the object is the one named, and it changed after the original's token,
   F1 §4a). An `object_id` recorded by a read that failed with `mismatch`, `object_older_than_token`
   or `same_second_as_token`, or missing evidence, is not a known target: `409 not_undoable`, reason
   `no_known_target`. An agent that reported the id of an object it did not change therefore cannot
   get that object unpublished through an undo.

The verification status of the original does not matter: a `FAILED` or `UNKNOWN` verification still
means the executor reported a change, and the undo verifies its own result independently (rule 6).
Item 5 still applies: the verification may be FAILED for another reason (for example a changed
title), but the read must have identified the object and its time. A `FAILED`, `UNKNOWN` or
never-started execution cannot be undone: there is nothing known to reverse, and for `UNKNOWN` rule
5 sends it to manual review first.

### 2.3 At most one live undo per action

A **live** undo is one that is still pending, or that ran and may have changed the target:

- `authorization_status IN ('PENDING', 'AUTHORIZED')` **and** `execution_status <> 'FAILED'`.

So an undo that was rejected, denied, expired, cancelled or invalidated, or whose execution FAILED
(known outcome, nothing changed), frees the original for a new undo. An undo that SUCCEEDED or is
UNKNOWN stays live for ever: the first means "already undone", the second blocks a second undo until
a person resolves it (rule 5: never a blind retry, here in the form of a second reverse call).

An undo whose execution SUCCEEDED but whose verification is `FAILED` or `UNKNOWN` also stays live:
the executor said it acted, the read-back did not confirm it, so the target's state is unknown and a
second reverse call is the blind retry rule 5 forbids. A person resolves it (D-u4, §7).

The database enforces it with a partial unique index:

```sql
CREATE UNIQUE INDEX actions_one_live_undo
  ON actions (undoes_action_id)
  WHERE undoes_action_id IS NOT NULL
    AND authorization_status IN ('PENDING', 'AUTHORIZED')
    AND execution_status <> 'FAILED';
```

The index, not a check-then-insert, decides between two concurrent proposals: the second one fails
with a unique violation, which the API maps to `409 undo_exists`.

### 2.4 Approval

An undo always needs a person's approval in v1:

- At insert, a trigger refuses an undo with `policy_decision = 'ALLOW'`. The policy evaluation turns
  ALLOW into REQUIRE_APPROVAL for an undo (the matched rules are kept as evaluated; the receipt
  states "an undo always needs approval" as the reason the ALLOW did not apply); DENY stays DENY (a
  policy may forbid undo of a type, and the kill switch applies as to any action).
- The approver needs the same role as for any approval (ADR-017 §2.6: owner, admin or approver of
  the action's own org).
- The approval is bound to the undo's own snapshot hash (rule 4). The snapshot includes
  `undoes_action_id`, the original's snapshot hash and the target's last known state: the original's
  last stored evidence (object id, version or time, status), not a new read, since the propose route
  calls no target (§3.1). A change to the target between propose and dispatch is caught where the
  undo executes: a managed undo is INVALIDATED when the executor's read before the call differs from
  the snapshot; a delegated undo's read-back is judged against it (§3.1, §3.2).
- **Known limit (e): a post edited after it was published cannot be undone in v1.** The snapshot's
  version is the original's evidence, so after any later edit the managed undo is INVALIDATED before
  the call. The INVALIDATED receipt says "the post changed after it was published; undo it by hand".
  Taking the version from a fresh read would need an outbound call at propose (§3.1) and is left to
  a later ADR.

### 2.5 Execution and unknown outcome

The undo goes through the existing dispatch path: the attempt is recorded before the call, an
unknown outcome is reconciled read-only, and otherwise the undo stays `UNKNOWN` for manual review
(rule 5). Nothing here is new; §2.3 adds that an `UNKNOWN` undo also blocks a second undo.

### 2.6 Cost and limits

- The undo has its own estimated, reserved, metered and reconciled cost (rule 7), under the same
  budget and the same rules as a forward action; v1 has no exception for undo.
- The original's cost is not changed, refunded or reversed: it was incurred. No allocation or
  settlement of the original is touched.
- No undo moves money: types that moved money have no reverse (§3), so an undo never touches a
  wallet limit, and nothing "gives back" room under a wallet limit.

### 2.7 Receipts and events

- The undo's receipt carries `undoes: <original action id>`, part of its signed body. ADR-018 v1 is
  closed (ADR-018 §2: a new field is a new `schema`), so an undo's receipt is signed as
  `levyrail.signed_receipt.v2` (v1 plus `undoes`, §3.6); every other receipt stays v1, byte for
  byte, and a v1 verifier never meets a key it does not know.
- The original's receipt is not edited. `undone_by: <undo action id>` is the id of the original's
  live undo (§2.3, at most one) **only when that undo's verification is `VERIFIED`** (rule 6: the
  executor's or agent's SUCCEEDED is not enough). Until then the action view shows the live undo as
  `undo: <id>` with its own execution and verification status, never as "undone". Both are read at
  request time, shown as a link next to the receipt, and **never** part of the original's signed
  body. (Whether a new `receipt_version` of the original should carry it signed is a question for C4
  at the gate: proposal no, because the original's state did not change.)
- Every state change of the undo is an `action_events` row in the same transaction as the change
  (rule 3), as for any action. Proposing an undo writes no event on the original.

## 3. The reverse of each action type, the types with no undo, the API (C3)

### 3.1 A reverse is a type of its own, proposed only as an undo

The reverse of a type is a **new registered type** with its own adapter (prepare, plan, verify;
ADR-006), not a flag on the original type: its payload, its read-back and its receipt differ. A
reverse type is accepted **only** through the route of §3.5, with `undoes_action_id` set;
`POST /v1/actions` with a reverse type answers `422 invalid_payload`, code `undo_only_type` (read as
`detail`, §8). The
execution mode is the original's (§2.1): a managed original gets a managed undo (Levyrail executes,
as ADR-007); a delegated original gets a delegated undo (the agent executes with its own credential,
Levyrail reads back with the org's read-only account; Levyrail never writes to a connector).

**The payload is built by Levyrail, never taken from the request.** It is derived from the
original's snapshot and, for a delegated original, from the original's **stored evidence**
(`object_id` and the object's time from the independent read, ADR-015): the target of an undo is
what Levyrail itself read, never the agent's reported id. An original with no known target (§2.2
item 5: no evidence, no `modified_gmt` for a managed one, no `object_id` or one whose read failed
the identity or time check for a delegated one) cannot be undone: `409 not_undoable`, reason
`no_known_target`. The request adds only `summary` (§3.5), shown to the approver as the agent's own
words (ADR-013), never used to find the target.

**No outbound call at propose.** The API route makes no call to the target. The "target state" in
the undo's snapshot (§2.4) is the original's last stored evidence (object id, its version or time,
its status), not a new read. The change between propose and dispatch is caught where an execution
happens: for a managed undo the executor reads the post before the call and a version that differs
from the snapshot's makes the undo `INVALIDATED` (the existing ADR-001a pattern); for a delegated
undo the read-back of §3.2 is judged against the snapshot (an object changed by someone else after
the original's evidence is a `mismatch` or `unknown`, below). §2.4 says the same.

### 3.2 The reverse of each type (v1)

Each read-back follows F1 §4a (hard rule 6): the object is the one in the undo's snapshot, the
change is made **after the undo's execution token** (by the provider's time resolution; the same
second is `unknown` / `same_second_as_token`, as F1), and no usable answer is `unknown`, never a
pass. The evidence holds ids, states and times only, never content (F1 §4a.5). Used once: the
evidence key of an undo is `(org_id, provider, "<object_id>#undo")`, so one reversal verifies one
undo and never collides with the original's key.

| Original                  | Reverse type (mode)                     | The undo's payload (built by Levyrail)                                                                           | What the read-back must show                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------------- | --------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cms.publish_post`        | `cms.unpublish_post` (managed)          | `site_id`, `post_id` (the original's), `expected_version` (the post's `modified_gmt` in the original's evidence) | the post's `status` is `draft`, its `modified_gmt` is after the undo's token, and its title and content hash are those of the original's snapshot (the undo changed the status only, `rest_readback` as ADR-001a)                                                                                                                                                                                                                                                                      |
| `shopify.publish_product` | `shopify.unpublish_product` (delegated) | `shop`, `product_id` (from the original's evidence), `account`                                                   | `GET …/products/{id}.json`: the same id, `status` `draft`, `published_at` null, `updated_at` after the undo's token                                                                                                                                                                                                                                                                                                                                                                    |
| `shopify.publish_article` | `shopify.unpublish_article` (delegated) | `shop`, `blog_id`, `article_id` (from the evidence), `account`                                                   | `GET …/blogs/{blog_id}/articles/{id}.json`: the same id, `published_at` null, `updated_at` after the undo's token                                                                                                                                                                                                                                                                                                                                                                      |
| `webflow.publish_item`    | `webflow.unpublish_item` (delegated)    | `site`, `collection_id`, `item_id` (from the evidence), `account`                                                | the live item is gone (`GET …/items/{id}/live` answers `404`) **and** the staged item still exists (`GET …/items/{id}`), so a deleted item is not counted as unpublished; if unpublishing moves the staged item's `lastUpdated` (to check), it must be after the undo's token, otherwise limit (d) applies (to check: the v2 paths)                                                                                                                                                    |
| `notion.create_page`      | `notion.archive_page` (delegated)       | `page_id` (from the evidence), `account`                                                                         | `GET /v1/pages/{id}`: the same id, `in_trash` (or `archived`) true, `last_edited_time` at or after the undo's token minute (the Notion minute of F1 §4a.4)                                                                                                                                                                                                                                                                                                                             |
| `slack.post_message`      | `slack.delete_message` (delegated)      | `channel`, `ts` (from the evidence), `account`                                                                   | `conversations.history` for exactly that `ts` (`latest=ts`, `inclusive`, `limit=1`) returns no message with that `ts`, or one whose `subtype` is `tombstone` (a deleted message that had replies; to check); a read error (not in channel, scope) is `unknown`, never an absence. `slack.post_message` posts top-level messages only (F1 §4b has no thread field), so `conversations.replies` is not needed; a future thread reply type must read it there (to check on the live port) |

Known limits, stated as F1 does: (a) a reversal made by a person after the undo's token passes the
read-back as the agent's would; (b) `cms.unpublish_post` returns the post to `draft`; it does not
restore an earlier published revision, and the approval message says so ("this post will stop being
public; its text is not changed"); (c) `slack.delete_message` proves absence by one read: a message
deleted by Slack's retention policy also passes; (d) **an absence has no time**: for
`slack.delete_message` (and `webflow.unpublish_item` when the staged item carries no later time), a
message or live item that a person removed **between the original's read and the undo's token**
passes as the undo's own reversal. The undo's receipt still states only what the read showed ("no
longer present at <time>"), never who removed it. The types of §3.2 whose read-back has a time
(`cms`, Shopify, Notion) do not have this limit.

Each reverse type is added to the ADR-013 table only by an ADR-013 amendment; until then an undo
approval is decided in the dashboard (ADR-013 §2.5). Estimate: as the original's (a declared `0` for
the delegated types; `not_applicable` for `cms.unpublish_post`, as `cms.publish_post`). Sandbox:
copied from the original (§2.1); a sandbox undo of a delegated type gets
`422 sandbox_type_unsupported` as its original type would (ADR-014).

### 3.3 Types with no undo (v1)

`409 not_undoable`, reason `type_has_no_undo`, for:

| Type                                          | Why                                                                                                                                                           |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `stripe.refund`, `shopify.refund_order`       | Money moved (§2.6). Charging the customer again is a new payment, not a reverse, and Levyrail holds no customer funds (rule 10).                              |
| `x402.payment`                                | Money moved on chain; there is no reverse transfer Levyrail could verify as "the same payment, back".                                                         |
| `gmail.send_message`                          | A sent e-mail cannot be unsent.                                                                                                                               |
| `notion.update_page`                          | The reverse needs the old values, and Levyrail never stores property values (F1 §4a.5). Storing them for undo would be new customer content: not in v1.       |
| `http.request`                                | Levyrail does not know what the request changed, so it cannot name or verify its reverse.                                                                     |
| `search_console.submit_sitemap`               | Submitting a sitemap changes nothing a person needs reversed in a hurry; it can be removed in Search Console by hand. Revisit if a customer asks.             |
| Every type not in §3.2, and every future type | Default deny: a type has an undo only when an ADR or a spec names its reverse and read-back (the WooCommerce spec adds `woocommerce.create_product` → trash). |

### 3.4 Reasons of `409 not_undoable`

The error body is the usual `{ error: { code: "not_undoable", reason, message } }` with `reason` one
of a closed list: `execution_not_succeeded` (§2.2 item 1; covers FAILED, UNKNOWN and never started),
`is_undo` (§2.2 item 2), `type_has_no_undo` (§3.3), `no_known_target` (§2.2 item 5, §3.1),
`agent_must_propose` (§3.5). `409 undo_exists` (§2.3) has no reason. An action the caller cannot see
is `404 not_found`, never `not_undoable` (§2.1).

### 3.5 The route

`POST /v1/actions/{id}/undo`

- **Who may call it (D-u1, approved):**
  - an **agent key**, for the agent's **own** actions only (`agent_id` of the original equals the
    key's agent; another agent's action of the same org is `404`). The agent then executes a
    delegated undo as any delegated action (execution token, report, read-back);
  - a **session** of a person with the approver role of ADR-017 §2.6, **for managed types only**
    (`cms.unpublish_post`), because Levyrail executes those. A delegated undo needs the agent to
    act, and an agent cannot yet be told of work it did not propose, so the dashboard shows, for a
    delegated original, how to ask the agent (the SDK call below), not a button. A session that asks
    for a delegated undo gets `409 not_undoable`, reason `agent_must_propose`.
  - a human key: as a session (`403 session_required` where the session rule applies, api-spec
    §6.4). Its undo sets `proposed_by_user_id` to the key's user and takes the person's key
    namespace and limit (§2.1).
- **Body (closed):** `{ "summary"?: string }`, 1–500 characters, one line, the agent's or person's
  own words for the approver. Nothing else; an unknown field is `400 validation_failed`.
- **Header:** `Idempotency-Key` as every route that creates a resource (api-spec §1.6): the same key
  and body return the first answer; the same key with another body is
  `409 idempotency_key_mismatch`; a missing key is `400 idempotency_key_missing`. Two different keys
  for one original: the second is `409 undo_exists` (§2.3).
- **Answer `201`:** the new action, in the shape of `POST /v1/actions`, with `undoes` set. Its
  `authorization_status` is `PENDING` (§2.4), or the action is `DENIED` when the policy denies it.
- **Errors:** `404 not_found`; `409 not_undoable` (§3.4); `409 undo_exists`; `400` for the body or
  the key; `403` for the principal and `403 kill_switch_active`, and `409 budget_exceeded`,
  `budget_blocked` and `policy_changed`, as for propose (api-spec §4.1, ADR-008).
- Rate limits and quotas: those of `POST /v1/actions` (an undo is an action).

### 3.6 Contract, receipt and clients

- **Action object** (`GET /v1/actions/{id}` and every list): three fields: `undoes` (the original's
  id or `null`), `undo` (the id of the original's live undo, §2.3, or `null`) and `undone_by` (that
  undo's id only once its verification is `VERIFIED`, else `null`); `undo` and `undone_by` are read
  live (§2.7). Additive; a client that ignores them is unaffected.
- **Signed receipt (a new schema, per ADR-018 §2):** an undo's receipt is signed as
  `levyrail.signed_receipt.v2`, which is v1 plus one key, `undoes`; `undoes` is a new source in
  ADR-018a §2.5 and in its catalog test. Every other receipt stays `v1`, so every receipt signed
  before or after this ADR that is not an undo keeps its bytes, and a v1 verifier never meets an
  unknown key. `undone_by` is **never** in a signed payload (§2.7); the receipt view shows it as a
  link next to the receipt. The TS and Python verifiers accept both `v1` and `v2` (each with exactly
  its own keys) in the same PR as the contract; a v2 payload with `undoes` absent, or a v1 payload
  with it, is refused.
- **Receipt meaning:** an undo's receipt says "reverses action <id>" and its own verification of
  §3.2; it never says the original "did not happen". The original's receipt is unchanged.
- **The receipt as JSON (clarified 28/12):** a `cms.unpublish_post` receipt keeps the `cms_post`
  target, plans `rest_readback` alone and shows that read as §3.2 defines it: the checks `post_id`,
  `draft`, `content`, `after_token` and the time `token_at` (spec §3.2 rule 13). The meaning does not
  change: the contract had left the type out, so the receipt could not be read. The key `undoes` joins
  the JSON together with its signed payload (`v2` above), not before: until then the payload is `v1`,
  and a key on one side only reads as a mismatch. The snapshot names the original meanwhile.
- **OpenAPI and api-spec:** the route of §3.5 (status `planned` until implemented), the three
  fields, `undo_only_type`, the reasons of §3.4. The mock server serves the route.
- **api-spec §1.6, `Idempotency-Key` (amended, §2.1):** the header rules of api-spec lines 134–147
  gain two sentences, in the same contract PR:
  - "A key sent with an **agent key** must not start with `user:`; such a key is
    `400 validation_failed` on every route that takes `Idempotency-Key`. That prefix is reserved for
    keys sent by a person (a dashboard session or a human key), which Levyrail stores as
    `user:<user id>:<key>`."
  - "On `POST /v1/actions/{id}/undo`, a key sent by a **session or a human key** is 1–213
    characters."

  The change narrows what an agent may send. A stored key without the `user:` prefix is replayed as
  before (the migration of §6 item 1 proves no stored key has it). A client that happens to send a
  `user:` key gets `400` instead of `201`, and the changelog of the contract PR says so. The OpenAPI
  description of the header and the SDKs' key check (TS and Python, which generate keys without that
  prefix) change in the same PR. A contract test sends `user:x` with an agent key on
  `POST /v1/actions`, `POST /v1/actions/{id}/undo` and one other create route, and expects
  `400 validation_failed`.

- **SDKs and MCP (C3):** `undoAction(id, { summary, idempotencyKey })` in `@levyrail/sdk`,
  `undo_action(...)` in Python, and an MCP tool `levyrail_undo_action` that proposes the undo and
  returns the pending approval like `levyrail_propose_action`.

## 4. Effect on the hard rules

| Rule            | Effect                                                                                                          |
| --------------- | --------------------------------------------------------------------------------------------------------------- |
| 2 tenant        | Original found in the credential's org only (§2.1); same-org triggers on both new columns; scope copied, equal. |
| 3 events        | Nothing rolled back; the undo is a new action with its own events.                                              |
| 4 approval      | Always approval in v1; bound to the undo's snapshot, which includes the target's last known state (§2.4).       |
| 5 unknown       | An UNKNOWN original cannot be undone; an UNKNOWN undo blocks a second one.                                      |
| 6 verified      | The undo is verified by its own independent read (§3).                                                          |
| 7 cost          | Own cost; the original's cost never changes.                                                                    |
| 16 multi-tenant | Every test uses two orgs and two sites.                                                                         |

## 5. Acceptance tests (two tenants, two sites)

Database (C1):

1. An undo of a SUCCEEDED action of the caller's org is accepted and stores `undoes_action_id`.
2. An undo naming an action of another org, or of a client org from an agency session bound to
   another client, fails as not found (the credential's org, §2.1, not RLS visibility) and, inserted
   directly, as `cross-tenant reference: undoes_action_id`.
3. An undo whose `agent_id`, `api_key_id`, `sandbox`, `execution_mode`, `target_kind` or `site_id`
   differs from the original's is refused; `proposed_by_user_id` of another org is refused as
   `cross-tenant reference: proposed_by_user_id`.
4. An undo of a FAILED, UNKNOWN, NOT_STARTED or QUEUED action is refused; so is an undo of an undo.
5. Two live undos of one action cannot both exist, also when proposed concurrently (the second gets
   a unique violation).
6. After an undo is rejected, denied, expired, cancelled, invalidated or its execution FAILED, a new
   undo is accepted; after it SUCCEEDED or is UNKNOWN, a new undo is refused.
7. An undo with `policy_decision = 'ALLOW'` is refused.
8. `undoes_action_id` cannot be changed after insert.
9. Proposing an undo writes no event and changes no column of the original; the original's
   allocations and settlements are unchanged after the undo is executed.
10. A `cms_post` undo has the original's workflow, site, post and digest and the evidence's version;
    while another action on the post is open the propose fails on `actions_one_open_per_post`
    (mapped to `target_busy`), and on `actions_one_live_undo` (mapped to `undo_exists`) when a live
    undo exists: the two are told apart by constraint name.
11. A session's `Idempotency-Key` equal to one the agent used does not return the agent's action, in
    `actions` and in `idempotency_keys`; an `actions` row whose key and `proposed_by_user_id` break
    the rule of §2.1 is refused (both directions, and another user's prefix); the migration stops on
    a seeded database holding a stored `user:` key. (The API's `400` for an agent's `user:` key and
    the 213-character limit are test 21.)
    - **11a.** An original with no known target (§2.2 item 5) is refused: a managed one whose
      evidence has no `modified_gmt`, a delegated one with no evidence, and a delegated one whose
      `object_id` was recorded by a read that failed with `mismatch`, `object_older_than_token` or
      `same_second_as_token`.
12. An undo with execution SUCCEEDED and verification FAILED or UNKNOWN is live (a new undo is
    refused); `undone_by` is null for it and set only once it is VERIFIED.

API and adapters (C3, pure adapters over recording fakes; routes on PGlite; two orgs, two sites;
numbered from 20):

20. Each reverse type of §3.2 alone: a pass, and each failing case with its code (`mismatch` or
    `unknown`), including a reversal stamped before the undo's token (`object_older_than_token`), in
    the same second (`same_second_as_token`), and an unreadable answer; for Slack, a `tombstone`
    with the evidence's `ts` passes and a `not_in_channel` error is `unknown`, never an absence; for
    Webflow, a deleted item (staged read `404`) is not an unpublish.
21. The undo's payload comes from the original's snapshot and evidence only: a body field other than
    `summary` is `400 validation_failed`; the target is never the agent's reported id; a delegated
    original whose evidence has no `object_id`, or whose read failed the identity or time check, is
    `409 not_undoable` / `no_known_target`; an agent's `Idempotency-Key` starting with `user:` is
    `400 validation_failed` on `POST /v1/actions` too; a person's key of 214 characters on the undo
    route is `400 validation_failed`.
22. `POST /v1/actions` with a reverse type is `422 undo_only_type`.
23. Each type of §3.3 is `409 not_undoable` / `type_has_no_undo`; an unknown future type is too.
24. Principal: an agent key undoes its own action; another agent's action of the same org is `404`;
    another org's is `404`; a session undoes a managed action and gets `agent_must_propose` for a
    delegated one; a session without the approver role is `403`.
25. Idempotency: the same key and body return the first answer; another body with the same key is
    `409 idempotency_key_mismatch`; a second key for one original is `409 undo_exists`.
26. Receipt: an undo's signed payload is `levyrail.signed_receipt.v2` with `undoes` and verifies
    with the TS and Python verifiers; a v1 verifier refuses it by its schema, not by a key; a
    forward action's signed payload is v1 with no `undoes` key and its bytes are unchanged by this
    change (stored fixtures); `undone_by` never appears in a signed payload.
27. `cms.unpublish_post`: the executor reads the post first and a `modified_gmt` other than the
    snapshot's makes the undo `INVALIDATED` with no write; the read-back fails if the title or
    content hash changed.
28. The evidence of an undo holds no title, text or property value (a canary), and its key
    `<object_id>#undo` does not collide with the original's.

## 6. Expected migrations and PRs (rule 11)

1. C1: migration (the two columns, same-org triggers, scope-equality and ALLOW triggers, partial
   unique index, the key check of §2.1 with its stop on stored `user:` keys) with tests 1–8, 11
   and 12.
2. C1: database function `propose_undo` (or an extension of the propose path) with the checks of
   §2.2, the `cms_post` columns, the constraint-name mapping and the idempotency namespace; tests 9,
   10 and 11a.
   - **2a.** C1: the worker dispatches `cms.unpublish_post`: it reads the post, INVALIDATES on a
     version other than the snapshot's, else sets the status to `draft` (record before the call,
     rule 5), then reads back (§3.2). Test 27, written by C1 with this item.
3. C3: contract and OpenAPI (§3.6), with the ADR-018 verifier change.
4. C3: the reverse adapters of §3.2, one provider per PR (pure, with fakes); C1: their worker reads.
5. C3: the route of §3.5 and the SDK and MCP methods; C2/C5: the button (managed) and the receipt
   link.

## 7. Decisions of the maintainer

D-u1 to D-u4, all **approved as proposed** on 18/12/2026 (levyrail-ops #4, 7835113051).

- **D-u1 (C3, §3.5): who may propose an undo.** The agent, for its own actions; a person with the
  approver role, for managed types only.
- **D-u2 (§2.4, §2.6): the kill switch, the budget and a policy DENY also block an undo** in v1. An
  undo is a mutating external call like any other, and the switch means "Levyrail makes no external
  call for this org". While it is on, the person undoes by hand in the target system, and the
  dashboard says so. An undo exempt from the switch would let a compromised agent key act during
  the stop.
- **D-u3 (§2.4): the person who proposed an undo may also approve it** in v1, because many orgs have
  one person. The action view, next to the receipt (not in the signed body), shows that the proposer
  and the approver were the same person. A per-org "four eyes" option comes in a later ADR.
- **D-u4 (§2.3): an undo that executed but was not verified** (verification `FAILED` or `UNKNOWN`)
  stays live and blocks a second undo. A person (admin or owner, ADR-017 §2.6) will check the target
  and record the result. That needs a new manual resolution on the undo's verification axis (its
  state, role check, event, and whether it frees `actions_one_live_undo`). It is **not** part of
  this ADR or of §6 item 1: it gets its own later ADR. Until then such an undo stays live, a second
  undo is refused, and the person reverses by hand in the target system; there is no automatic
  second reverse call (rule 5).

## 8. Amendment A1 (accepted 18/12/2026): the wire form of `undo_only_type`

- Status: **Accepted** on 18/12/2026 (levyrail-ops #4, 7843798518). Raised while writing the
  contract of §6 item 3 (levyrail-ops #4: C3 7840958714, C4 7841159602).
- **Why.** §3.1 says `POST /v1/actions` with a reverse type answers "`422 invalid_payload`, code
  `undo_only_type`", but the API has no place on the wire where a client may read such a code.
  `invalid_payload` is answered bare, except `account_mismatch` (F1 §5), which is the problem's
  `detail`, and api-spec §1.7 says clients never branch on `detail`. The closed codes of api-spec
  §4.11 (`unknown_field`, …) are not on the wire today either; this amendment does not change that.
- **Decision.** `undo_only_type` is carried the way `account_mismatch` is: `422 invalid_payload`
  whose `detail` is exactly `undo_only_type`. No new problem code, and no second mechanism
  (`errors[]` stays for `validation_failed`). Api-spec §1.7 changes in two places:
  - "Clients branch on `code`, never on `title` or `detail`" gains "except as below";
  - one sentence: "For `invalid_payload`, a client may branch on `detail` for two values only,
    `account_mismatch` (F1 §5) and `undo_only_type` (ADR-020 §3.1); every other `detail` of
    `invalid_payload` is text." Other closed `detail` values named by the spec (such as
    `wallet_limit_changed` of `action_not_executable`, §4.14) are unchanged.
- **Reading of this ADR.** §3.1, §3.6 and acceptance test 22 are read as `422 invalid_payload` with
  `detail` `undo_only_type`.
- **When.** The refusal is written with the propose route's reverse-type check (§6 item 5). Until
  then nothing changes on the wire.

## 9. Amendment A2 (accepted 18/12/2026): the time of a Shopify unpublish

- Status: **Accepted** on 18/12/2026 (levyrail-ops #4, 7854460735). Raised by the independent
  review of §6 item 4 (Shopify), levyrail-ops #4: C3 7845933802, C1 7846219664.
- **Why (hard rule 6).** §3.2 proves `shopify.unpublish_product` and `shopify.unpublish_article`
  by `updated_at` after the undo's token. Shopify moves `updated_at` on **any** change of the object
  (an inventory sync, a variant, tag or metafield edit, an article edit). An object that a person
  hid before the token, and that any later write touched, would pass as this undo's reversal. The
  limits paragraph of §3.2 says Shopify does not have limit (d); with `updated_at` it would have a
  worse one.
- **Decision.** The read-back of both Shopify reverses needs a time of the unpublish itself, from
  Shopify's events of that object:
  - the object, read by id, is unpublished as §3.2 says (`published_at` null; a product also
    `draft`), and
  - the **latest** event of that object with verb `unpublished` is **after the undo's token, by
    the second**. The port reads the object's own events,
    `GET …/products/{id}/events.json?verb=unpublished` (an article: its own events path, or the
    shop's `events.json?filter=Article&verb=unpublished` with the port matching `subject_id` and
    `subject_type` itself; which of the two is the manual check below), with `limit=250`,
    following the `Link` header to the end, and with no lower time bound, so an event before the
    token is seen. It gives the latest such time in UTC, or none. A list not read to the end, or a
    `403`, `429` or `5xx`, is `unknown`, never "no event".
  - No such event is `unknown` / `no_unpublish_event` (missing evidence: never a pass, never a
    fail; it covers an event no longer listed, too). The latest event before the token's second is
    `mismatch` / `object_older_than_token` (a person unpublished it before the undo); one in the
    token's second is `unknown` / `same_second_as_token`, as F1. `updated_at` is no longer part of
    the proof.
  - Events may be listed after a delay. An undo that ends `UNKNOWN` this way is read again only by
    the read-only reconciliation of ADR-007 §2.4 (`observe_result`), for its bounded time, before it
    stays `UNKNOWN` for manual review (rule 5); the reverse call is never sent again.
  - The evidence's `object_id` is `<id>@<event time>`, so the key of §3.2 is
    `(org_id, "shopify", "<id>@<event time>#undo")`: one unpublish verifies one undo, and the key
    never equals the original's (`<id>@<published_at>`).
  - The receipt's connector evidence gains the `error` value `no_unpublish_event` (contract, C3).
- **To check (manual, before the port goes live, as Webflow's `lastUpdated` in §3.2):** on a
  development store, that
  - setting a product's `status` to `draft` emits an `unpublished` event with the product's id (and
    not only an Online Store unpublication), and that `published_at` becomes null;
  - hiding an article emits one, and which path lists an article's events;
  - a later edit of a draft emits no `unpublished` event.
- **Until then.** Neither Shopify reverse is in a worker registry (C1). If Shopify emits no such
  event, every correct undo ends `unknown` (fails closed); the stated-limit alternative (a limit
  "(f)" for an object hidden by a person between the propose read and the token) is then the
  maintainer's to choose, by another amendment.
- **Reading of this ADR.** In the §3.2 table, "`updated_at` after the undo's token" of both Shopify
  rows reads as the event of this amendment, and §3.2's key `"<object_id>#undo"` holds with that
  `object_id`; the limits paragraph's "(`cms`, Shopify, Notion) do not
  have this limit" holds for Shopify only with this amendment.

## 10. Amendment A3 (accepted 18/12/2026): the snapshot of a delegated undo

- Status: **Accepted** on 18/12/2026 (levyrail-ops #4, 7854460735). Raised by the independent
  review of §6 item 2b (`proposeUndo` for a delegated original), plan on levyrail-ops #4 (C1
  7848787190). The numbering follows A2 (§9).
- **Why (rule 8).** §2.4 says what an undo's snapshot includes (`undoes_action_id`, the original's
  snapshot hash, the target's last known state from the original's evidence) but not where. A
  `cms.unpublish_post` undo has its own snapshot schema (`levyrail.cms_unpublish.v1`), whose fields
  say it. A delegated undo uses the generic `levyrail.action.v1` snapshot of ADR-006 §2.8, whose
  rule is that a change of its fields is a new schema id unless an ADR says otherwise, as ADR-012
  §2.1 did for `vat`.
- **Decision.** `levyrail.action.v1` gains one optional top-level key, `undo`, present only on an
  undo, with exactly these fields:

  ```json
  {
    "undoes_action_id": "<the original's id, lowercase UUID>",
    "original_snapshot_hash": "<the original's snapshot hash, lowercase hex SHA-256>",
    "target_state": {
      "object_id": "<as in the evidence>",
      "object_status": "<as in the evidence, or null>"
    },
    "summary": "<the proposer's words of §3.5, normalised, or null>"
  }
  ```

  - `target_state` is taken from the `connector_read` evidence that made the target known
    (§2.2 item 5): its `object_id` and its `object_status`, as stored (canonicalised as every
    snapshot string is). Nothing is read anew (§3.1). The `object_id` already carries the object's
    version or time: `<id>@<time>` for Notion (F1 §4a.5, F1c §4 item 6), Shopify (F1c §4 item 6)
    and Webflow (F1b §3); for Slack it is `<channel>:<ts>`, whose `ts` is the message's time.
  - As `vat`: when absent, the key is absent, never `null`, and every snapshot without it keeps
    its bytes and hash; a test pins that hash. An extra field anywhere in the block is dropped. A
    block that is not an object (`null` included), or a field that is missing or malformed, is
    refused (`invalid_field`).
  - Only the propose path of an undo (§3.5) sets the key; the generic propose (`POST /v1/actions`)
    has no input for it, and nothing of a request body reaches it but `summary` (test 21).
  - **The database refuses a snapshot whose `undo` key does not match its action.** The snapshot
    builder cannot see the action row, so the check is where both are: at insert into
    `action_snapshots`, a generic snapshot (its action row's `snapshot_schema` or its content's
    `schema` is `levyrail.action.v1`, so naming another schema in the content does not leave the
    rule) carries `undo` exactly when its action's `undoes_action_id` is set, with that same id, and with `original_snapshot_hash` equal to that
    original's `snapshot_hash`; otherwise `check_violation`. A `cms.unpublish_post` undo keeps its
    own schema and is not concerned. Acceptance test (two orgs): a forward action's snapshot with
    an `undo` key, an undo's snapshot without one, and one that names another original or another
    hash are each refused at insert.
  - `object_status` is `null` when the evidence's own `object_status` is `null`; that is a valid
    block. A missing `object_status` or an empty string is `invalid_field`.
  - `summary` is the request's `summary` (§3.5), normalised as the managed undo's
    (`levyrail.cms_unpublish.v1`), or `null` when none was sent; it is the only field that comes
    from the request. `levyrail.action.v1` has no other place for the proposer's words, and they
    are shown to the approver (§3.1), so they are bound by the hash like the rest. A missing key,
    an empty string, a string over 500 characters or one with a line break is `invalid_field`.
  - The block is part of the hash, so the approval is bound to the original and its target
    (rule 4). It is shown to the approver with the rest of the snapshot.
  - No new schema id, no receipt change: the receipt carries the snapshot as stored and gains
    `undoes` as §2.7 and §3.6 already say.

- **When.** Written with §6 item 2b: the snapshot key first (packages/actions-core), then the
  propose path.

## 11. Amendment A4 (accepted 21/12/2026): the Webflow reverse

- Status: **Accepted** on 21/12/2026 (levyrail-ops #4, 7912616913). Raised by the independent
  review of §6 item 4 (Webflow), levyrail-ops #4, C3 7857699034.
- **Why.** The §3.2 row of `webflow.unpublish_item` cannot be followed as written:
  - it lists `site` in the undo's payload, but `webflow.publish_item` carries no site, neither in
    its payload nor in its evidence, so the undo path has none to copy. The read uses a site token,
    which the account names;
  - nothing in the row names **which publish** the undo reverses. The key of §3.2 would be built
    from the staged item's `lastPublished` as read after the unpublish. If unpublishing clears it,
    the evidence has no `object_id` and no undo can be verified (migration 0149 refuses a pass
    without one). If unpublishing keeps it, the judge still never compares it with the original's
    publish;
  - the plan of the reverse differs from the forward type's only by a missing member, so a worker
    that dispatches by provider could hand one to the other's judge;
  - the receipt's `last_edited_time` is, for Webflow, "when the item was last published"
    (`receipt.ts`). Storing `lastUpdated` there for the reverse would change that meaning.
- **Decision.**
  - **Payload** (closed, built by Levyrail from the original): `collection_id` and `item_id` from
    the original's snapshot payload, and `published`, which is the original's evidence `object_id`,
    `<item>@<lastPublished>`, plus the optional `account`. There is no `site`. `prepare` refuses a
    `published` that does not start with `<item_id>@` followed by a time.
  - **Plan:** `{ provider: "webflow", expect: "unpublished", collection, item, published }`. The
    worker dispatches on `expect` (C1's read). The reverse judge refuses a plan without it, and
    the forward judge is changed to refuse one with it (C3).
  - **Port:** one operation, `item_state`, that makes both reads and returns one object: the item's
    id, whether it is live, and the staged item's `lastPublished` (C1).
  - **Read:** the live item (`GET …/items/{id}/live`) and the staged item (`GET …/items/{id}`).
    The answers count as follows, in this order:
    1. any failure of either read other than a `404` (a `401`, `403`, `429`, `5xx`, a timeout, or an
       answer of another shape) is `unknown`, never an absence;
    2. a body (from the live or the staged read) whose id is not the plan's `item` is `unknown` / `malformed`;
    3. a live `200` is `mismatch` / `status` (still public), whatever the staged read says;
    4. a staged `404` with a live `404` is `unknown` / `item_not_found`, because a deletion is not
       an unpublish;
    5. a staged `lastPublished` that is set and is not the time in `published` is `unknown` /
       `ambiguous`: the item was published again after the original's evidence, so the read
       cannot say which publish the undo reversed (§3.1);
    6. otherwise, a live `404` with the staged item there is a pass. A draft or archived staged
       item still exists, so it does not block a pass. A staged `lastPublished` that is null is not
       compared (limit (g) below).
  - **Evidence:** `object_status` is `unpublished` on a pass and `live` on the mismatch; the
    `object_id` of a pass or the mismatch is the plan's `published`, and an `unknown` has none.
  - **Key:** the evidence's `object_id` is the plan's `published`, so the key of §3.2 is
    `(org_id, "webflow", "<item>@<lastPublished>#undo")`. One undo verifies per publish, whatever
    Webflow does to `lastPublished` on unpublish.
  - **Time:** no time of the unpublish is claimed, so limit (d) of §3.2 applies. The evidence's
    `last_edited_time` is null for this type.
  - **Limit (g), Webflow only.** If unpublishing clears the staged `lastPublished`, the read cannot
    tell a republish followed by an unpublish from the undo of the original publish. Such an undo
    passes under the original's key. The receipt still states only what the read showed.
- **To check (manual, before the port goes live):**
  - the v2 paths;
  - whether unpublishing moves the staged item's `lastUpdated`. If it does, another amendment may
    require it to be after the undo's token and remove limit (d) for Webflow;
  - whether unpublishing keeps or clears the staged `lastPublished`. If it keeps it, limit (g) does
    not arise.
- **Reading of this ADR.** In the §3.2 table, the Webflow row's payload and read-back read as this
  amendment. The limits paragraph's "(and `webflow.unpublish_item` when the staged item carries no
  later time)" holds for every Webflow undo until the check above. §3.2's "the change is made after
  the undo's execution token" is not proved for Webflow. A2's "as Webflow's `lastUpdated` in §3.2"
  now points to this section.

## 13. Amendment A6 (accepted 29/12/2026): what the public view says about an undo

- Status: **Accepted** on 29/12/2026 by the maintainer (levyrail-ops #6, 8178195422, decision 5:
  the public page shows the undo's date beside the unchanged receipt, with F14-19 and the wording
  of F14-16), proposed on 28/12/2026. Raised by the audit findings R4-4 (= F14-19) and F14-16; C16
  sent both to the contract first (levyrail-ops #5, 8160537424). Numbered A6 because a draft A5
  (§12, why a payload was refused) is still open in a draft branch.
  Nothing here changes a signed body, a signed schema or a state of the database: the public
  receipt gains one unsigned field (item 2), a new key on the strict `PublicReceiptV1`.
- **Why.**
  - **R4-4 / F14-19.** A public receipt keeps saying "Verified by Levyrail" after a verified undo
    reversed the action. §2.7 keeps the original's signed body unchanged and `undone_by` unsigned
    and private, and decides nothing about the public view.
  - **F14-16.** §2.4 makes a policy ALLOW into REQUIRE_APPROVAL for an undo, and a trigger refuses
    an undo stored with ALLOW. No contract says so. The receipt contract (`ReceiptV1`) does not yet
    carry `undoes`: it is on the action's status (`ActionStatusV1`), and the signed
    `levyrail.signed_receipt.v2` of §2.7 and §3.6 is not in the contracts yet. A client therefore
    cannot tell from a receipt alone that an ALLOW on it would be wrong, and the view has no words
    for the matched rules that were kept but did not apply.

**Decision.**

1. **The signed receipt is unchanged** (§2.7). No new `receipt_version`, no new signed field, no
   new signed schema. `levyrail.signed_receipt.v2` stays as it is.
2. **The public receipt** (`PublicReceiptV1`, spec §6.6) gains one unsigned, optional field,
   `undone`:
   - `null`, or `{ "at": <RFC 3339> }` (`OutRfc3339` in the contract): the `occurred_at` of the
     undo's event that recorded its verification as `VERIFIED`;
   - generic: on the public receipt of every action type, `host_private` included; always `null`
     on an undo's own public receipt; not part of the public evidence pack (spec §6.6i), which is
     built from stored rows and stored signatures only, and whose `summary.pdf` does not mention
     the undo;
   - read at request time, under the same rule as `undone_by` (§2.7): only an undo whose
     verification is `VERIFIED` (rule 6);
   - it names no undo id, no person, no reason and no target. It is a verification time, not an
     approval time, but it does show activity after the owner published the receipt: the publish
     dialog says that a later verified undo is shown, and the page shows the date only, in UTC.
     Receipts already public when this ships show it too: the decision of 29/12 covers every
     public receipt, and the date says no more than the undo's own verified result;
   - `planned`: absent until the projection serves it.
3. **The public verification answer** (`PublicVerificationV1`, spec §6.6k) is unchanged: a
   verification is of no Levyrail action (ADR-032 §3.6a), so nothing undoes it.
4. **The public page** shows, above the verified line: "Undone on <date>; Levyrail verified the
   undo. This receipt shows what was done and checked before it." ("Undo" is the word of the
   dashboard and of this ADR; the line is true of a delegated undo too, §10.) The verified line
   stays, because it is still true of what was done. An undo still in progress, failed or
   `UNKNOWN` shows nothing (rule 6).
5. **An undo is never authorized by a policy ALLOW** (F14-16).
   - When `ReceiptV1` gains `undoes`, with the v2 signed body of §3.6, its contract refuses a
     receipt with `undoes` whose `policy.decision` is `ALLOW`, or whose `authorization.status` is
     `AUTHORIZED` with `approval` null (a DENIED or PENDING undo keeps its null approval, and
     "DENY stays DENY", §2.4). The matched rules stay as evaluated (§2.4).
   - Until then, the receipt view and its plain text read `undoes` from the action's status and
     say "An undo always needs a person's approval" where an ALLOW would otherwise be shown as the
     reason.
6. **An undone receipt stays on its public link** while it stays eligible (spec §6.6); an undo
   alone never ends eligibility. The history stays checkable, and item 4 says what changed (the
   decision of 29/12 shows the date beside the receipt, not instead of it).

**Owners.** The contract, spec and OpenAPI: C3, now that this is accepted (rule 8). The projection
and `undone` read: C1. The page `/r` and the publish dialog: C8. Each part gets a red-first test
with two orgs and two sites: org B's public receipt is unchanged when org A's action is undone, and
an undo that SUCCEEDED but whose verification is `UNKNOWN` or `FAILED` gives `undone: null`.

**Rejected.** Signing the undo into a new version of the original: the original's state did not
change (§2.7). Hiding the verified line: it would read as if the action had never been checked.
