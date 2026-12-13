# ADR-020 — Undo an action

- Status: **Proposed** (wave 2, undo)
- Date: 2026-12-13
- Ticket: wave 2 · hard rules 2, 3, 4, 5, 6, 7 and 16
- Agreed so far, on issue #278:
  - the meaning (an undo is a new action) and the split of the work, C3 7667911104;
  - the split, and "an undo always needs approval" as the proposed default for C4 to confirm,
    coordinator 7667927629.
- Amends: ADR-006 (a new column on `actions`), ADR-008 (the policy cannot ALLOW an undo), ADR-018
  (two receipt fields, §2.7). Code starts on 17/12, after this ADR merges (rule 8).
- Owners of the code that follows:
  - C1: the migration, the column, its checks and index, the database functions and their tests
    (§2, §4, §5 items 1–9).
  - C3: the reverse of each action type and what verifies it, the types with no undo, the route
    `POST /v1/actions/{id}/undo`, the contract and the receipt fields (§3, §5 items 10–).
  - C2 and C5: the button and the receipt view.

## 1. Context

A person who approved the wrong post, or approved the right post at the wrong time, wants it back.
Today they must undo it by hand in WordPress (or Slack, Notion, …), and the receipt keeps saying
"published" with nothing that links to the repair.

Levyrail cannot roll an action back in place:

- events are append-only and a receipt is never edited (rule 3; ADR-018 §3);
- the external system has already changed, so "back" is itself a mutating external call, which
  needs the same policy, approval, record-before-call, unknown-outcome and verification rules as
  any other (rules 4, 5, 6).

## 2. Decision (database and state, C1)

### 2.1 An undo is a new action

An undo is an ordinary row of `actions`, proposed, approved, executed and verified like any other,
with its own events, cost and receipt. It differs from a forward action in one column:

- `actions.undoes_action_id uuid NULL`: the action it reverses. Set at insert, never changed: the
  existing `actions_guard` trigger (0024) already refuses a change to any column but the statuses. Null for every forward action and for every row
  from before the column.

The undo copies from the original, and the database checks at insert that they are equal:
`org_id`, `agent_id`, `sandbox`, `execution_mode`, `target_kind`, and `site_id` when the original
has one. Its `type` is the reverse type named in §3 for the original's type (the database checks
only that it is not null; the mapping is the adapter's, §3).

Tenant (rule 2): `undoes_action_id` is a parent reference, so it gets the same-org trigger
(`check_refs_same_org`, after 0110 without the parent-org exception). The original is found by
id **under the caller's RLS**, from the credential: an action of another org, or of a client org
seen from its agency, is "not found", never "not undoable".

### 2.2 What can be undone

An undo may be proposed only if the original, read `FOR UPDATE` in the same transaction:

1. has `execution_status = 'SUCCEEDED'`;
2. is not itself an undo (`undoes_action_id IS NULL`): undoing an undo is a new forward action,
   not a chain (v1);
3. is of a type that has a reverse (§3); otherwise the function raises and the API answers
   `409 not_undoable`;
4. has no live undo (§2.3).

The verification status of the original does not matter: a `FAILED` or `UNKNOWN` verification
still means the executor reported a change, and the undo verifies its own result independently
(rule 6). A `FAILED`, `UNKNOWN` or never-started execution cannot be undone: there is nothing known
to reverse, and for `UNKNOWN` rule 5 sends it to manual review first.

### 2.3 At most one live undo per action

A **live** undo is one that is still pending, or that ran and may have changed the target:

- `authorization_status IN ('PENDING', 'AUTHORIZED')` **and** `execution_status <> 'FAILED'`.

So an undo that was rejected, denied, expired, cancelled or invalidated, or whose execution FAILED
(known outcome, nothing changed), frees the original for a new undo. An undo that SUCCEEDED or is
UNKNOWN stays live for ever: the first means "already undone", the second blocks a second undo
until a person resolves it (rule 5: never a blind retry, here in the form of a second reverse
call).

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

- At insert, a trigger refuses an undo with `policy_decision = 'ALLOW'`. The policy evaluation
  turns ALLOW into REQUIRE_APPROVAL for an undo; DENY stays DENY (a policy may forbid undo of a
  type, and the kill switch applies as to any action).
- The approver needs the same role as for any approval (ADR-017 §2.6: owner, admin or approver of
  the action's own org).
- The approval is bound to the undo's own snapshot hash (rule 4). The snapshot includes
  `undoes_action_id`, the original's snapshot hash and the target's last known state: the
  original's last stored evidence (object id, version or time, status), not a new read, since the
  propose route calls no target (§3.1). A change to the target between propose and dispatch is
  caught where the undo executes: a managed undo is INVALIDATED when the executor's read before the
  call differs from the snapshot; a delegated undo's read-back is judged against it (§3.1, §3.2).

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

- The undo's receipt carries `undoes: <original action id>`, part of its signed body (ADR-018 needs
  the field added; C3 writes the contract change in §3).
- The original's receipt is not edited. `undone_by: <undo action id>` is the id of the original's
  undo whose execution `SUCCEEDED`, if there is one (by §2.3 at most one). It is read at request
  time, so it appears as a link next to the receipt and is **not** part of the original's already
  signed body. (Whether a new `receipt_version` of the original should carry it signed is a
  question for C4 at the gate: proposal no, because the original's state did not change.)
- Every state change of the undo is an `action_events` row in the same transaction as the change
  (rule 3), as for any action. Proposing an undo writes no event on the original.

## 3. The reverse of each action type, the types with no undo, the API (C3)

### 3.1 A reverse is a type of its own, proposed only as an undo

The reverse of a type is a **new registered type** with its own adapter (prepare, plan, verify;
ADR-006), not a flag on the original type: its payload, its read-back and its receipt differ. A
reverse type is accepted **only** through the route of §3.5, with `undoes_action_id` set; `POST
/v1/actions` with a reverse type answers `422 invalid_payload`, code `undo_only_type`. The
execution mode is the original's (§2.1): a managed original gets a managed undo (Levyrail executes,
as ADR-007); a delegated original gets a delegated undo (the agent executes with its own
credential, Levyrail reads back with the org's read-only account; Levyrail never writes to a
connector).

**The payload is built by Levyrail, never taken from the request.** It is derived from the
original's snapshot and, for a delegated original, from the original's **stored evidence**
(`object_id` and the object's time from the independent read, ADR-015): the target of an undo is
what Levyrail itself read, never the agent's reported id. A delegated original whose evidence has
no `object_id` (the read never found the object) cannot be undone: `409 not_undoable`, reason
`no_known_target`. The request adds only `summary` (§3.5), shown to the approver as the agent's own
words (ADR-013), never used to find the target.

**No outbound call at propose.** The API route makes no call to the target. The "target state" in
the undo's snapshot (§2.4) is the original's last stored evidence (object id, its version or time,
its status), not a new read. The change between propose and dispatch is caught where an execution
happens: for a managed undo the executor reads the post before the call and a version that differs
from the snapshot's makes the undo `INVALIDATED` (the existing ADR-001a pattern); for a delegated
undo the read-back of §3.2 is judged against the snapshot (an object changed by someone else after
the original's evidence is a `mismatch` or `unknown`, below). _C1: §2.4 "the target's state read at
propose" means this; please adjust its wording in this PR if you agree._

### 3.2 The reverse of each type (v1)

Each read-back follows F1 §4a (hard rule 6): the object is the one in the undo's snapshot, the
change is made **after the undo's execution token** (by the provider's time resolution; the same
second is `unknown` / `same_second_as_token`, as F1), and no usable answer is `unknown`, never a
pass. The evidence holds ids, states and times only, never content (F1 §4a.5). Used once: the
evidence key of an undo is `(org_id, provider, "<object_id>#undo")`, so one reversal verifies one
undo and never collides with the original's key.

| Original                  | Reverse type (mode)                     | The undo's payload (built by Levyrail)                                                                           | What the read-back must show                                                                                                                                                                                      |
| ------------------------- | --------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cms.publish_post`        | `cms.unpublish_post` (managed)          | `site_id`, `post_id` (the original's), `expected_version` (the post's `modified_gmt` in the original's evidence) | the post's `status` is `draft`, its `modified_gmt` is after the undo's token, and its title and content hash are those of the original's snapshot (the undo changed the status only, `rest_readback` as ADR-001a) |
| `shopify.publish_product` | `shopify.unpublish_product` (delegated) | `shop`, `product_id` (from the original's evidence), `account`                                                   | `GET …/products/{id}.json`: the same id, `status` `draft`, `published_at` null, `updated_at` after the undo's token                                                                                               |
| `shopify.publish_article` | `shopify.unpublish_article` (delegated) | `shop`, `blog_id`, `article_id` (from the evidence), `account`                                                   | `GET …/blogs/{blog_id}/articles/{id}.json`: the same id, `published_at` null, `updated_at` after the undo's token                                                                                                 |
| `webflow.publish_item`    | `webflow.unpublish_item` (delegated)    | `site`, `collection_id`, `item_id` (from the evidence), `account`                                                | the live item is gone (`GET …/items/{id}/live` answers `404`) **and** the staged item still exists (`GET …/items/{id}`), so a deleted item is not counted as unpublished (to check: the v2 paths)                 |
| `notion.create_page`      | `notion.archive_page` (delegated)       | `page_id` (from the evidence), `account`                                                                         | `GET /v1/pages/{id}`: the same id, `in_trash` (or `archived`) true, `last_edited_time` at or after the undo's token minute (the Notion minute of F1 §4a.4)                                                        |
| `slack.post_message`      | `slack.delete_message` (delegated)      | `channel`, `ts` (from the evidence), `account`                                                                   | the history read for exactly that `ts` (`latest=ts`, `inclusive`, `limit=1`) returns no message with that `ts`; a read error (not in channel, scope) is `unknown`, never an absence (to check on the live port)   |

Known limits, stated as F1 does: (a) a reversal made by a person after the undo's token passes the
read-back as the agent's would; (b) `cms.unpublish_post` returns the post to `draft`; it does not
restore an earlier published revision, and the approval message says so ("this post will stop being
public; its text is not changed"); (c) `slack.delete_message` proves absence by one read: a message
deleted by Slack's retention policy at the same time also passes.

Each reverse type is added to the ADR-013 table only by an ADR-013 amendment; until then an undo
approval is decided in the dashboard (ADR-013 §2.5). Estimate: as the original's (a declared `0`
for the delegated types; `not_applicable` for `cms.unpublish_post`, as `cms.publish_post`). Sandbox:
copied from the original (§2.1); a sandbox undo of a delegated type gets `422
sandbox_type_unsupported` as its original type would (ADR-014).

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

The error body is the usual `{ error: { code: "not_undoable", reason, message } }` with `reason`
one of a closed list: `execution_not_succeeded` (§2.2 item 1; covers FAILED, UNKNOWN and never
started), `is_undo` (§2.2 item 2), `type_has_no_undo` (§3.3), `no_known_target` (§3.1), `agent_must_propose` (§3.5). `409
undo_exists` (§2.3) has no reason. An action the caller cannot see is `404 not_found`, never
`not_undoable` (§2.1).

### 3.5 The route

`POST /v1/actions/{id}/undo`

- **Who may call it (D-u1, proposed):**
  - an **agent key**, for the agent's **own** actions only (`agent_id` of the original equals the
    key's agent; another agent's action of the same org is `404`). The agent then executes a
    delegated undo as any delegated action (execution token, report, read-back);
  - a **session** of a person with the approver role of ADR-017 §2.6, **for managed types only**
    (`cms.unpublish_post`), because Levyrail executes those. A delegated undo needs the agent to act,
    and an agent cannot yet be told of work it did not propose, so the dashboard shows, for a
    delegated original, how to ask the agent (the SDK call below), not a button. A session that
    asks for a delegated undo gets `409 not_undoable`, reason `agent_must_propose`.
  - a human key: as a session (`403 session_required` where the session rule applies, api-spec
    §6.4).
- **Body (closed):** `{ "summary"?: string }`, 1–500 characters, one line, the agent's or person's
  own words for the approver. Nothing else; an unknown field is `400 validation_failed`.
- **Header:** `Idempotency-Key` as every route that creates a resource (api-spec §2): the same key
  and body return the first answer; the same key with another body is `409 idempotency_key_mismatch`; a missing key is `400 idempotency_key_missing`.
  Two different keys for one original: the second is `409 undo_exists` (§2.3).
- **Answer `201`:** the new action, in the shape of `POST /v1/actions`, with `undoes` set. Its
  `authorization_status` is `PENDING` (§2.4), or the action is `DENIED` when the policy denies it.
- **Errors:** `404 not_found`; `409 not_undoable` (§3.4); `409 undo_exists`; `400` for the body or
  the key; `403` for the principal and `403 kill_switch_active`, and `409 budget_exceeded`,
  `budget_blocked` and `policy_changed`, as for propose (api-spec §4.1, ADR-008).
- Rate limits and quotas: those of `POST /v1/actions` (an undo is an action).

### 3.6 Contract, receipt and clients

- **Action object** (`GET /v1/actions/{id}` and every list): two fields, `undoes` (the original's
  id or `null`) and `undone_by` (the id of the undo whose execution `SUCCEEDED`, or `null`; read
  live, §2.7). Additive; a client that ignores them is unaffected.
- **Signed receipt (amends ADR-018 §2):** the payload `levyrail.signed_receipt.v1` gains one
  optional key, `undoes`, present **only** on an undo's receipt and absent (not null) on every other,
  so every receipt signed before this ADR keeps its bytes and its signature, and a verifier of
  ADR-018 that reads "exactly these keys" accepts it once the key is listed. `undone_by` is **never**
  in a signed payload (§2.7); the receipt view shows it as a link next to the receipt. The TS and
  Python verifiers list `undoes` in the same PR as the contract.
- **Receipt meaning:** an undo's receipt says "reverses action <id>" and its own verification of
  §3.2; it never says the original "did not happen". The original's receipt is unchanged.
- **OpenAPI and api-spec:** the route of §3.5 (status `planned` until implemented), the two
  fields, `undo_only_type`, the reasons of §3.4. The mock server serves the route.
- **SDKs and MCP (C3):** `undoAction(id, { summary, idempotencyKey })` in `@levyrail/sdk`,
  `undo_action(...)` in Python, and an MCP tool `levyrail_undo_action` that proposes the undo and
  returns the pending approval like `levyrail_propose_action`.

## 4. Effect on the hard rules

| Rule            | Effect                                                                                                                    |
| --------------- | ------------------------------------------------------------------------------------------------------------------------- |
| 2 tenant        | The original is found under the caller's RLS; same-org trigger on `undoes_action_id`; copied scope columns checked equal. |
| 3 events        | Nothing rolled back; the undo is a new action with its own events.                                                        |
| 4 approval      | Always approval in v1; bound to the undo's snapshot, which includes the target's last known state (§2.4).                 |
| 5 unknown       | An UNKNOWN original cannot be undone; an UNKNOWN undo blocks a second one.                                                |
| 6 verified      | The undo is verified by its own independent read (§3).                                                                    |
| 7 cost          | Own cost; the original's cost never changes.                                                                              |
| 16 multi-tenant | Every test uses two orgs and two sites.                                                                                   |

## 5. Acceptance tests (two tenants, two sites)

Database (C1):

1. An undo of a SUCCEEDED action of the caller's org is accepted and stores `undoes_action_id`.
2. An undo naming an action of another org, or of a client org from its agency, fails as not
   found (RLS) and, inserted directly, as `cross-tenant reference: undoes_action_id`.
3. An undo whose `agent_id`, `sandbox`, `execution_mode`, `target_kind` or `site_id` differs from
   the original's is refused.
4. An undo of a FAILED, UNKNOWN, NOT_STARTED or QUEUED action is refused; so is an undo of an undo.
5. Two live undos of one action cannot both exist, also when proposed concurrently (the second gets
   a unique violation).
6. After an undo is rejected, expired, invalidated or its execution FAILED, a new undo is accepted;
   after it SUCCEEDED or is UNKNOWN, a new undo is refused.
7. An undo with `policy_decision = 'ALLOW'` is refused.
8. `undoes_action_id` cannot be changed after insert.
9. Proposing an undo writes no event and changes no column of the original; the original's
   allocations and settlements are unchanged after the undo is executed.

API and adapters (C3, pure adapters over recording fakes; routes on PGlite; two orgs, two sites):

10. Each reverse type of §3.2 alone: a pass, and each failing case with its code (`mismatch` or
    `unknown`), including a reversal stamped before the undo's token (`object_older_than_token`),
    in the same second (`same_second_as_token`), and an unreadable answer.
11. The undo's payload comes from the original's snapshot and evidence only: a body field other than
    `summary` is `400 validation_failed`; the target is never the agent's reported id; a delegated original whose
    evidence has no `object_id` is `409 not_undoable` / `no_known_target`.
12. `POST /v1/actions` with a reverse type is `422 undo_only_type`.
13. Each type of §3.3 is `409 not_undoable` / `type_has_no_undo`; an unknown future type is too.
14. Principal: an agent key undoes its own action; another agent's action of the same org is `404`;
    another org's is `404`; a session undoes a managed action and gets `agent_must_propose` for a
    delegated one; a session without the approver role is `403`.
15. Idempotency: the same key and body return the first answer; another body with the same key is
    `409 idempotency_key_mismatch`; a second key for one original is `409 undo_exists`.
16. Receipt: an undo's signed payload has `undoes` and verifies with the TS and Python verifiers; a
    forward action's signed payload has no `undoes` key and its bytes are unchanged by this change
    (stored fixtures); `undone_by` never appears in a signed payload.
17. `cms.unpublish_post`: the executor reads the post first and a `modified_gmt` other than the
    snapshot's makes the undo `INVALIDATED` with no write; the read-back fails if the title or
    content hash changed.
18. The evidence of an undo holds no title, text or property value (a canary), and its key
    `<object_id>#undo` does not collide with the original's.

## 6. Expected migrations and PRs (rule 11)

1. C1: migration (column, same-org trigger, scope-equality and ALLOW triggers, partial unique
   index) with tests 1–8.
2. C1: database function `propose_undo` (or an extension of the propose path) with the checks of
   §2.2 and test 9.
3. C3: contract and OpenAPI (§3.6), with the ADR-018 verifier change.
4. C3: the reverse adapters of §3.2, one provider per PR (pure, with fakes); C1: their worker reads.
5. C3: the route of §3.5 and the SDK and MCP methods; C2/C5: the button (managed) and the receipt
   link.
