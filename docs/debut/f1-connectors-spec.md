# Debut feature 1: verified connectors (Stripe refund, Shopify, Notion; Gmail and Slack on mocks)

Status: **proposal, for review (C4) and five founder decisions (§9).** Owner: C3 (connectors,
payload contracts, SDK/MCP/n8n/templates). The database part (one table, §5) is C1's; the screen is
C2's. No code before this spec is agreed (hard rule 8).

## 1. What this is

Today an agent that wants Levyrail to watch its work proposes a `custom.<verb>` or `http.request`
action: Levyrail decides, holds the budget and records, but what the action _is_ stays free text,
and the only independent read is a public URL the customer names. A **connector** makes a named
action type real:

- a typed payload (`stripe.refund`: which payment, how much, in what currency, why), so policy and
  the approver see an amount and a target, not a paragraph;
- a **verification**: after the agent reports, Levyrail reads the effect back from the provider with
  a **read-only** credential of the customer and stores the evidence. A refund the agent says it made
  is `VERIFIED` only when Stripe says so (hard rule 6); with no credential or no answer the action
  stays `self_reported` and says why.

Levyrail does **not** execute these actions in this feature. The agent does, with the customer's own
write credential, in `delegated` mode (ADR-007). Levyrail never holds a key that can move money or
mail (hard rule 10). This is the cheapest safe design: it adds no write path to review, and the
product promise (decide, hold, record, verify, receipt) is unchanged.

## 2. Action types (version 1)

Each is one adapter (ADR-006 §2.2) with `modes: ["delegated"]` and capabilities
`execute: false, observe: true, verify: true, report_cost: false`. `prepare` is pure and refuses
unknown fields, as `http.request` does; the error codes are a closed list per adapter and the API
answers each with `422 invalid_payload`.

| Type                   | Payload (all required unless marked)                                                                                                                               | Estimate (the hold)                                    | Verified by (read-only)                                                                                                                          |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `stripe.refund`        | exactly one of `payment_intent` (`pi_…`) or `charge` (`ch_…`); `amount` `{amount_micros, currency}`; `reason` (`duplicate`, `fraudulent`, `requested_by_customer`) | the refund amount, `basis: exact` (the most it can be) | `GET /v1/refunds/{id}` (id from the agent's report) or `GET /v1/refunds?payment_intent=…`: status `succeeded`, same amount, currency and payment |
| `shopify.refund_order` | `shop` (`<name>.myshopify.com`), `order_id` (digits), `amount`, `reason` (free text ≤ 200)                                                                         | the refund amount, `exact`                             | `GET /admin/api/<version>/orders/{id}/refunds.json`: a refund whose transactions sum to the amount                                               |
| `notion.update_page`   | `page_id` (UUID), `properties` (object of plain values, at most 50 keys)                                                                                           | none (`known`, 0, basis `exact`: nothing is spent)     | `GET /v1/pages/{id}`: every named property equals the proposed value                                                                             |
| `gmail.send_message`   | `to` (1–20 addresses), `subject`, `body_sha256`                                                                                                                    | none                                                   | mock until a developer account exists (D5): the sent message with that subject and recipients                                                    |
| `slack.post_message`   | `channel` (id), `text_sha256`, `summary`                                                                                                                           | none                                                   | mock until a developer account exists (D5): the message in the channel history                                                                   |

- Money is `{amount_micros: string, currency}` as everywhere (hard rule 1). The adapter converts to
  the provider's minor unit by the currency's exponent, with a closed table; an amount that is not a
  whole minor unit is `invalid_amount`, never rounded.
- A body or message text is **never** in the payload: the agent sends its SHA-256, so the approver
  sees a summary and the ledger holds no customer text.
- `target.host` is the provider host (`api.stripe.com`, `<shop>.myshopify.com`, `api.notion.com`),
  so existing policy conditions on host and `estimated_cost` work with no new language.

## 3. The flow (all existing routes)

Propose (`POST /v1/actions`, delegated) → policy (e.g. `stripe.refund` over 50 USD requires
approval) → token → the agent calls the provider → `POST …/result` with the provider's object id as
`external_action_id` → the **verifier** (worker) reads the provider and writes evidence → receipt
shows `evidence_level` `verified` or `self_reported` and, if a read could not be made, the reason.
`UNKNOWN` (agent never reported) is left by `observe_result`, the same read (ADR-007 §2.4); a read
that finds nothing never proves "not written" (ADR-001c).

No new public route in this feature, no change to the frozen v1 shapes: `type` and `payload` are
already free-form objects there. This spec, the payload schemas (`docs/integrations/connectors.md`)
and the SDK/MCP/n8n/template examples are the public part.

## 4. The read port and the credential

The adapter calls a **port** the worker supplies (as `http_check` today): `connector_read(provider,
operation, params)`. The port resolves the customer's credential by name (`credential_ref`, hard
rule 16), calls the provider with a **bounded, read-only, timeout-limited** request, and returns
`{result: pass|fail|unknown, evidence}`. The port refuses any method but `GET`; the evidence stores
provider object ids, statuses and amounts only (no card data, no customer name, no body).

A credential is **read-only by construction of the provider's own scopes**: a Stripe restricted key
with only "Refunds: Read"; a Shopify custom-app token with only `read_orders`; a Notion internal
integration with only "Read content". Connecting one is refused if the provider says the key can
write (Stripe: the restricted-key permission listing; Shopify: the access-scopes endpoint; Notion: a
write probe is not allowed, the person confirms the capability, D2).

## 5. Where the credential lives (needs C1's migration)

New table `connector_accounts` (C1 writes the migration; RLS; same-org checks; two-tenant test):
`id`, `org_id`, `provider`, `label`, `credential_ref` (a name, never a secret), `created_by_user_id`,
`created_at`, `revoked_at`. The secret itself is stored encrypted by the platform (D3) and
resolved only by the worker. An org may connect one account per provider in the beta. An action
names its account by `payload.account` (optional; the org's only account of that provider if
absent). Revoking an account makes later verifications `self_reported` with reason `no_credential`.

## 6. What the receipt says

`evidence_level` is `verified` only after a stored read that `passed`. Every other end is
`self_reported`, with the closed reason the verifier already uses (`no_credential`, `read_failed`,
`mismatch`, `provider_unavailable`). A mismatch (Stripe says the refund is `failed`, or for another
amount) is never softened into a pass: the receipt shows the mismatch and a person settles it (§4.7 of
the API spec); nothing is resent. Pending verification is shown as pending, never as passed.

## 7. Ownership and files

- `packages/connectors-verified/**` (new, C3): the five adapters and their pure tests. The exact
  registry line in `apps/worker` and `apps/api` defaults is one import each (C1's files; C1 adds it
  in the PR that wires the first adapter).
- `packages/db`: `connector_accounts` and its guarded functions (C1). `apps/worker`: the
  `connector_read` port (C1).
- `docs/integrations/connectors.md`, examples in `packages/sdk-ts`, `sdks/python`, MCP, n8n,
  `templates/**` (C3).
- A web screen "connect an account" and the receipt wording (C2).

## 8. Tests (written first)

1. Each adapter, pure: valid payload prepares; every error code of its closed list; unknown field;
   amount not a whole minor unit; both of `payment_intent` and `charge`; hash fields; estimate equals
   the amount (`exact`); verification plan names the right read; target host.
2. Verification against a **fake provider** (the same pattern as `packages/wordpress-fake`): pass,
   wrong amount, wrong currency, refund `failed`/`pending`, not found, provider 5xx and timeout
   (`inconclusive`, never `fail`), a read that tries a write is refused by the port.
3. Real PostgreSQL, tenants A and B: A's refund is `VERIFIED` through A's account; B, with no account,
   ends `self_reported`/`no_credential`; B's key never resolves A's `credential_ref`; revoking A's
   account changes only later verifications; the evidence row holds ids and amounts only.
4. API (PGlite): propose `stripe.refund` with every error code → 422; policy with `estimated_cost`
   requires approval over its bound; the receipt of a verified and of an unverified action.
5. Contract: the mock server serves a delegated `stripe.refund` flow; the SDKs run it end to end.

## 9. Decisions for the founder

**D1.** Levyrail verifies with a **read-only key of the customer** and never executes the write
(agent executes, delegated). Right? (The alternative, Levyrail executing refunds with a write key,
adds a write path, rule 5 recovery per provider and a custody question; recommended: no.)

**D2.** Connecting an account: the person pastes a restricted read-only key in the web screen, and
Levyrail refuses a key the provider reports as able to write (Stripe, Shopify); for Notion the person
ticks "this integration has read-only content access". Enough for the beta?

**D3.** Where the secret is kept, until a vault exists: encrypted in the database with a key from
the environment (`LEVYRAIL_CONNECTOR_SECRET_KEY`, 32 bytes, rotation by a key id as the token keys)
and decrypted only in the worker — or, for the first design partners, a named secret that **you**
set in Render by hand (`credential_ref` = its name), with the screen only after the debut?

**D4.** Order: Stripe refund (money, most useful), then Shopify refund, then Notion. Same order
for effort: about 2 days for the first (shared port, table, fake provider), 1 day each after.

**D5.** Gmail and Slack on mocks only until you have developer accounts (15–20/12): the adapters,
payload contracts and mock verifications ship; the live read is switched on when the accounts exist.
Gmail's read scope (`gmail.readonly`) is "restricted" at Google and needs their app review: is a
verified Gmail read worth that review, or should Gmail verify only "the agent said so"
(`self_reported`) at the debut?
