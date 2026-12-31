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

| Type                   | Payload (all required unless marked)                                                                                                                               | Estimate (the hold)               | Verified by (read-only)                                                                                                                                                            |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `stripe.refund`        | exactly one of `payment_intent` (`pi_…`) or `charge` (`ch_…`); `amount` `{amount_micros, currency}`; `reason` (`duplicate`, `fraudulent`, `requested_by_customer`) | none: `0` (§2a)                   | `GET /v1/refunds?payment_intent=…` (or `charge=`; one read of the payment's refunds, the agent's reported id picks the one): status `succeeded`, same amount, currency and payment |
| `shopify.refund_order` | `shop` (`<name>.myshopify.com`, must be the account's, §5), `order_id` (digits), `amount`, `reason` (free text ≤ 200)                                              | none: `0` (§2a)                   | `GET /admin/api/<version>/orders/{id}/refunds.json`: a refund whose transactions sum to the amount                                                                                 |
| `notion.update_page`   | `page_id` (UUID), `properties` (object of at most 50 keys; each value a string, number or boolean, §4a)                                                            | none (`0`, §2a: nothing is spent) | `GET /v1/pages/{id}`: every named property equals the proposed value                                                                                                               |
| `gmail.send_message`   | `to` (1–20 addresses), `subject`, `body_sha256`                                                                                                                    | none                              | no live read at the debut (D5): `self_reported` only; read of the sent message after Google's review                                                                               |
| `slack.post_message`   | `channel` (id), `text_sha256`, `summary`                                                                                                                           | none                              | mock until a developer account exists (D5): the message in the channel history                                                                                                     |

- Money is `{amount_micros: string, currency}` as everywhere (hard rule 1). The adapter converts to
  the provider's minor unit by the currency's exponent, with a closed table; an amount that is not a
  whole minor unit is `invalid_amount`, never rounded.
- A body or message text is **never** in the payload: the agent sends its SHA-256, so the approver
  sees a summary and the ledger holds no customer text.
- `target.host` is the provider host (`api.stripe.com`, `<shop>.myshopify.com`, `api.notion.com`),
  so the existing policy conditions on action type and host work with no new language (§2a).

## 2a. A refund is not a cost of Levyrail (hard rule 7)

A refund is the customer's money moving, not something Levyrail meters. So the **cost estimate of
every connector action is `0`** (a `known` estimate of `0`, basis `customer_estimate`; the
adapter refuses a declared amount above `0` with `invalid_estimate`, never changes it quietly): the LEV-004 budget (what a call costs the org) is
never held for a refund, and a 500 USD refund cannot block a 100 USD AI budget. The amount is a
typed payload field (`amount`), visible to the approver. The debut policy for money-moving types is
by `action_type` and target host, which the language already has (`stripe.refund` → `REQUIRE_APPROVAL`
or `DENY`). A threshold on the **payload amount** ("over 50 USD needs approval; under it, allowed")
needs a new policy condition on a typed payload field; that is an ADR-008 amendment (C1's ADR,
rule 8) written **before** the threshold is built. This spec asks C1 for it as a need; the debut
does not depend on it (F6, #784, takes the same line for x402 payments).

## 3. The flow (all existing routes)

Propose (`POST /v1/actions`, delegated) → policy (e.g. `stripe.refund` requires approval, §2a) → token → the agent calls the provider → `POST …/result` with the provider's object id as
`external_action_id` → the **verifier** (worker) reads the provider and writes evidence → receipt
shows `evidence_level` `verified` or `self_reported` and, if a read could not be made, the reason.
`UNKNOWN` (agent never reported) is left by `observe_result`, the same read (ADR-007 §2.4); a read
that finds nothing never proves "not written" (ADR-001c).

No new public route in this flow (the routes that connect an account are in §5b), no change to the frozen v1 shapes: `type` and `payload` are
already free-form objects there. This spec, the payload schemas (`docs/integrations/connectors.md`)
and the SDK/MCP/n8n/template examples are the public part.

## 4. The read port and the credential

The adapter calls a **port** the worker supplies (as `http_check` today): `connector_read(provider,
operation, params)`. The port resolves the customer's credential by name (`credential_ref`, hard
rule 16), calls the provider with a **bounded, read-only, timeout-limited** request, and returns
`{result: pass|fail|unknown, evidence}`. The port refuses any method but `GET`, follows **no redirect**, and caps the response size
(1 MiB), so an answer cannot pull the credential elsewhere or exhaust the worker. The evidence stores
provider object ids, statuses, amounts and timestamps only (no card data, no customer name, no body).

A credential is **read-only by construction of the provider's own scopes**: a Stripe restricted key
with only "Refunds: Read"; a Shopify custom-app token with only `read_orders`; a Notion internal
integration with only "Read content". Connecting one is refused if the provider says the key can
write (Stripe: the restricted-key permission listing; Shopify: the access-scopes endpoint; Notion: a
write probe is not allowed, the person confirms the capability, D2).

## 4a. What a read must prove: this action, not another (hard rule 6)

An object that the agent names is `VERIFIED` only if **all** of these hold; otherwise the end is
`self_reported`, reason `mismatch`, with the failing check in the evidence
(`object_older_than_token`, `wrong_parent`, `object_reused`, `amount`, `currency`, `status`).
The evidence also says how the object was found (`matched_by`: `reported`, the id the agent gave, or
`search`, the single matching refund after the token when none was reported: a person may have made
it by hand). Beside a refund that passes, a second one like it (same payment or order, amount and
currency, not failed or canceled, not provably older than the token) makes the answer `unknown` /
`ambiguous`, also when the agent names one of the two: the read shows the money going back twice
(ADR-032 §3.7).
A reported id that is a refund of **another** payment or order is a `mismatch`
(`wrong_parent`, F1 §8.2): the Stripe port reads the reported refund by id as well
(`GET /v1/refunds/{id}`) and returns it in `objects` even when it names another payment. Shopify
has no lookup of a refund by id alone (REST needs the order), so there a reported id that is not
among the order's refunds stays `unknown` with the reason `reported_not_in_payment`, as does an id
that exists nowhere:

1. **Made for this action.** The object was created after the moment the execution token was
   issued (for Notion the same minute counts, §4a.4; Stripe `created`; Shopify refund `created_at`; Notion `last_edited_time`, which Notion
   rounds to the minute, so the token time is rounded down to the minute for that provider only). An
   earlier refund of the same payment proves nothing. Stripe and Shopify stamp a whole second, so
   both times are compared **by the second** and an object stamped in the very second the token was
   issued cannot be told from one made just before it: it ends `unknown` / `same_second_as_token`
   (`self_reported`, never `verified`). Codex round 2 (#771) withdrew the earlier "one-second
   window" that let it pass; a refund made after the agent got its token takes longer than that.
2. **Belongs to the payload.** The refund is of the payload's `payment_intent` or `charge`; the
   Shopify refund is of the payload's `order_id`; the Notion page is the payload's `page_id`. The
   amount, currency and status match too (Stripe `succeeded`).
3. **Used once.** One provider object id verifies at most one action per org: the evidence record
   carries a unique key `(org_id, provider, object_id)` (C1's migration, §5). A second action naming
   the same object ends `mismatch` / `object_reused`. The read that lets an action leave `UNKNOWN`
   (§3, LEV-013 §5c) keeps the same rule, and also passes over an object that another action has
   observed or reported and not verified yet. One report does not count (R7-C16-2): the report of a
   refund (Stripe, Shopify, WooCommerce) whose own stored check failed on that object, when the
   provider made the object more than 60 seconds before that action's token was issued. Check 1
   already says that such a refund is not of that action; every other report still holds the object.
4. **Notion values.** Properties that already held the proposed values prove nothing without check
   1. Equality is exact: string with string, boolean with boolean, number with number compared as
      its canonical decimal string (no float); any other value type is `invalid_properties` at prepare.
      Limits (what Notion itself allows): 1 to 50 properties; a name of 1 to 100 characters with no
      control character; a text value of at most 2000 characters (empty is allowed; a line break
      and a tab are the only control characters); a number is a safe integer (a decimal such as
      `12.5` is sent as a string and compared as a string, because the payload is canonical JSON
      and never carries a float). Notion's `last_edited_time` is rounded to the minute, so the
      time check is **by the minute**: an edit made earlier in the minute the token was issued
      passes (a stated one-minute window), an edit in an earlier minute is `mismatch` /
      `object_older_than_token`. The page must not be archived (`status`), and a named property
      that is absent, of another kind or of another value is `mismatch` / `properties`.
5. **Notion evidence and the key.** One page is updated many times, so the evidence key
   `(org_id, provider, object_id)` of §4a.3 uses `object_id = "<page_id>@<last_edited_time>"`: one
   edit of a page verifies one action, and a second action naming the same edit ends `mismatch` /
   `object_reused`. The port returns only the properties the plan names, and the evidence holds the
   page id, the edit time, the status (`active`/`archived`) and a count of the properties checked:
   never a property name or value (they are the customer's content).
   Known limits, stated and not hidden (C4 review of #796): (a) `last_edited_time` is page-level, so
   values that already matched plus an edit of another property after the token can verify an
   action that wrote nothing; a later version records the named values when the token is issued
   and verifies a change only; (b) two honest actions on one page in the same minute end
   `object_reused` for the second; (c) a `date` property is compared as the text of Notion's
   `start` (ISO 8601, no end, no time zone change).

### 4b. Gmail and Slack at the debut (D5)

- **`gmail.send_message`** has no live read: no verification plan and no observe or verify
  capability, so such an action ends `self_reported` and never `VERIFIED`. Payload limits: `to` is
  1 to 20 plain ASCII addresses (no display name, no list separator, none twice, case-insensitive;
  an international domain is punycode), `subject` 1 to 200 characters on one line, `body_sha256` 64
  lower-case hex characters. It takes no `account`: there is no connector account for it yet.
  Closed codes: `unknown_field`, `missing_field`, `invalid_to`, `invalid_subject`,
  `invalid_body_hash`. Target `gmail.googleapis.com`.
- **`slack.post_message`** is verified against the channel history by the port (a mock until a
  developer account exists). The port returns each message as `{id: "<channel>:<ts>", channel,
text_sha256, posted_at}`: it hashes the text and discards it. Checks, in order: the message is in
  the payload's `channel` (`wrong_parent`), carries the payload's `text_sha256` (`text`), and was
  posted at or after the moment the token was issued (`object_older_than_token`). Slack's `ts` has
  microseconds, so this is exact; a message just before the token within the token's own second may
  be clock skew and ends `unknown` / `same_second_as_token`, never a pass. A message posted before the token by the real clock but stamped after it by a fast Slack clock still passes; the window is the skew between the two clocks (NTP, tens of milliseconds), and one Slack message verifies at most one action per org (§4a.3). The agent's reported `<channel>:<ts>` picks the message
  (`matched_by: "reported"`; one not in the history ends `unknown`, `reported_not_in_channel`);
  without one, exactly one matching message after the token passes (`matched_by: "search"`), none
  is `unknown`, two are `ambiguous`. Payload limits: `channel` is a conversation id
  (`C…`, `G…` or `D…`, never a name), `text_sha256` as above, `summary` 1 to 200 characters on one
  line, optional `account`. Closed codes: `unknown_field`, `missing_field`, `invalid_channel`,
  `invalid_text_hash`, `invalid_summary`, `invalid_account`. Target `slack.com`. The evidence holds
  the message id and time, never the text or its hash. The hash of the empty text is refused
  (`invalid_text_hash`): a message of blocks or files only has it, so it would say nothing. Blocks,
  files and attachments are not in the payload and are not checked: a message that carries any of
  them still verifies on its `text`, as for Discord and Teams.

## 5. Where the credential lives (needs C1's migration)

New table `connector_accounts` (C1 writes the migration; RLS; same-org checks; two-tenant test):
`id`, `org_id`, `provider`, `label`, `host` (the provider host for a per-customer one: the Shopify
shop; null for Stripe and Notion), `credential_ref` (a name, never a secret), `created_by_user_id`,
`created_at`, `revoked_at`. The secret itself is stored encrypted by the platform (D3) and
resolved only by the worker, **by the action's org and its `connector_accounts` row**, never by a
`credential_ref` name alone (hard rule 16). **Which host receives the credential comes from the row,
never from the payload**: a Shopify payload whose `shop` is not the account's `host` is refused at
propose (`422 invalid_payload`, code `account_mismatch`, checked by C1's guarded function in the
route), and the port re-checks it at read time and sends nothing if they differ, so an agent that
names a shop it controls receives no token. The same applies to any future provider with a
per-customer host. An org may connect one account per provider in the beta. An action
names its account by `payload.account` (optional; the org's only account of that provider if
absent). Revoking an account makes later verifications `self_reported` with reason `no_credential`.

### 5a. The database shape (C1, migration 0059, issue #789)

Three tables. No runtime role writes any of them directly; each has row-level security by org.

1. **`connector_accounts`**: the columns of §5 plus `revoked_by_user_id`. `provider` is one of
   `stripe`, `shopify`, `notion`, `gmail`, `slack`. `host` is required for Shopify
   (`<shop>.myshopify.com`, lower case) and null for every other provider. `credential_ref` is set
   by the database to `connector/<id>`: a name, never a secret. One live account per org and
   provider (a partial unique index where `revoked_at` is null); a revoked row stays as history and
   a new connection is a new row. Writers: `connect_connector_account(...)` and
   `revoke_connector_account(...)`, both as **a user of exactly the session's org** (an agent key
   has no user, so it can neither connect nor revoke an account).
2. **`connector_secrets`**: one row per live account: `account_id`, `org_id`, `key_id`, `nonce`
   (12 bytes), `ciphertext` (AES-256-GCM, tag appended), `created_at`. Written in the same
   statement as the account row; **deleted at revoke** (the account row is the history, the
   ciphertext is gone). The additional authenticated data is
   `levyrail:connector:v1|<org_id>|<account_id>|<provider>|<host or empty>`, so a ciphertext copied
   to another org's, account's or host's row does not open. The tenant role has **no** `SELECT` on
   this table: the only read is `connector_secret_for(provider)`, which answers for the session's
   org and its live account of that provider, and is called by the worker's port alone. Stated
   limit: the API and the worker share one database role and the API holds the same key to seal a
   secret at connect, so "decrypted only in the worker" (D3) is a property of the code (the open
   function is imported by `apps/worker` only), not of the database. A row whose `key_id` the
   worker does not hold reads `no_credential`; a rotation re-seals or reconnects.
3. **`connector_evidence_keys`** (§4a.3): `(org_id, provider, object_id)` is the primary key, with
   the `action_id` and the `verification_results` row that took it. A trigger on
   `verification_results` writes it for every `connector_read` row whose result is `pass`: the
   evidence must name a known `provider` and a non-empty `object_id` (a pass without them is
   refused), and a key already held by **another** action refuses the row. The verifier's
   recording step looks first, under a transaction lock on the key, and stores a second action's
   check as `fail` with `verdict: mismatch`, `failed: object_reused`, so the trigger is the last
   net and not the normal path. Only a `pass` occupies a key: a `fail` or `unknown` row leaves the
   object free. The same object id in two orgs is two keys. Assumption, stated: an org has one live
   account per provider, so an id that is unique inside one provider account (a Slack
   `<channel>:<ts>` in one workspace, a Shopify refund in one shop) is unique in the key; an org
   that reconnects to another workspace could in theory meet an old id again and would then see
   `object_reused` (never a false pass).
4. **The key in the environment.** `LEVYRAIL_CONNECTOR_SECRET_KEY` (32 bytes, base64) and
   `LEVYRAIL_CONNECTOR_SECRET_KEY_ID` (default `k1`). A worker without the key still runs a
   `connector_read` check; it ends `unknown` / `no_credential`.
5. **At the API.** The five adapters are in the API's registry as in the worker's, so propose
   stores the plan (`["connector_read"]`, `[]` for Gmail). The shop check of §5 runs at propose,
   after the adapter accepted the payload and before anything is stored: `422 invalid_payload`
   with `detail: "account_mismatch"` when the org has a live Shopify account and the payload names
   another shop. With no live account nothing is refused: no credential exists to send, and the
   read ends `no_credential`. The receipt builder shows a `connector_read` row by the closed keys
   of the contract, each by its own pattern; a stored value outside them is `unrecognised` or
   `null`, and a row with no known provider or verdict has no typed evidence.
6. **Slack text (stated limit).** Slack returns `&`, `<` and `>` of a message escaped (`&amp;`,
   `&lt;`, `&gt;`). The port hashes the text as Slack returns it, so a client that hashed the
   unescaped text of such a message gets a `mismatch` (`failed: text`), never a false pass.
   `docs/integrations/connectors.md` (C3) should say to hash the escaped form.

### 5b. Connecting an account by pasting a key (C1 routes; amends §3, "no new public route")

Status: **implemented** (`apps/api/src/routes/connectors.ts`; the contract is api-spec §6.6a, which
wins where this section differs; the check itself is the pure `checkPastedKey` of
`packages/connectors-verified`). The founder made OAuth the main way to connect (#278 7448642423); that needs its own
ADR (issue #812). Pasting a read-only key stays as the fallback and is what the worker can read
today, so it comes first. These three routes are the only new public routes of feature 1.

All three take a **session** of a person of the org (`audience: dashboard`); an agent key is
`403 wrong_principal_kind`, a human key `403 session_required`; writes need the CSRF header. The org
comes from the session, never from the body (hard rule 2).

| Operation                             | Does                                                                                |
| ------------------------------------- | ----------------------------------------------------------------------------------- |
| `GET /v1/connectors/accounts`         | the org's accounts, live and revoked, newest first                                  |
| `POST /v1/connectors/accounts`        | checks the key, seals it, stores the account; `201` with the account                |
| `DELETE /v1/connectors/accounts/{id}` | revokes it and deletes the ciphertext; a revoked account answers the same row again |

An account in an answer is `id`, `provider`, `label`, `host`, `created_at`, `revoked_at`. **No
answer, log line, event or error ever holds the secret or a part of it**, the `credential_ref`
name included.

`POST` body, validated strictly (an unknown field is `422`): `provider` (`stripe`, `shopify` or
`notion`; `slack` and `gmail` are refused at the debut, D5), `label` (1 to 80 characters), `host`
(Shopify only, `<shop>.myshopify.com` in lower case; refused for the others), `secret`, and
`read_only_confirmed: true`, the person's statement that the key cannot write (required for every
provider; for Notion it is the only check, D2).

1. **The secret** is 1 to 4096 bytes of visible ASCII: no space, no CR or LF, no other control
   character (it is sent in a header; nit 4 of the review of #807). The request body is capped at
   8 KiB before parsing.
2. **The check, before anything is stored.** One bounded read with the reader the worker uses
   (`GET` only, the provider's fixed host or the validated shop host and no other, no redirect,
   1 MiB, the same time-out), made from the API process. The reader moves from `apps/worker` to a
   small shared package so there is one implementation.
   - Stripe: the key must start with `rk_` (a restricted key). A secret key (`sk_`) is refused
     without any call. Then `GET /v1/refunds?limit=1` must answer 200.
   - Shopify: `GET /admin/oauth/access_scopes.json` must answer 200, list `read_orders`, and list
     **no** scope whose handle contains `write_` (so `unauthenticated_write_*` is refused too).
   - Notion: `GET /v1/users/me` must answer 200 for a bot.
   - **Not yet checked against the providers' documentation:** the three paths above and the
     shape of their answers were written from memory. Codex compares them with the current
     provider documentation (handoff of #826); this note stays until that is done.
3. **What the check cannot prove, stated.** This spec could not confirm that Stripe offers a read
   of a restricted key's own permissions, and the port never sends anything but `GET`, so for
   Stripe and Notion "cannot write" rests on the key's kind and the person's confirmation, not on a
   proof. §4 said "the restricted-key permission listing"; this point replaces that sentence. The
   worker only ever sends `GET` with the key, so a key that could write is a risk of storage, not
   of use.
4. **Answers.** `400 validation_failed` (shape, a body over 8 KiB); `422 credential_can_write` (a
   Stripe key that is not `rk_`, a `write_` scope, or no confirmation); `422 credential_refused`
   (the provider answered 401, 403 or another 4xx, or its 200 does not show the read: no
   `read_orders`, not a Notion bot); `503 provider_unavailable` (time-out, 429, 5xx, a redirect;
   nothing stored, the person tries again); `409 connector_exists` (the org already has a live
   account of this provider: revoke first; answered **before** the key is sent to the provider);
   `503 service_unavailable` when the API has no sealing key (`LEVYRAIL_CONNECTOR_SECRET_KEY`,
   the worker's: both processes need the same one). A restricted **test** key (`rk_test_`) is
   accepted: it is a restricted key.
5. **Storing.** The API seals the secret (`sealConnectorSecret`, §5a.2) with a new account id and
   calls `connect_connector_account` as the session's user. The plain text lives in the request
   only. The open function stays imported by `apps/worker` alone.
6. **Limits.** Ten `POST`s per org per hour (C2's stored rate limit, bucket
   `connector_post:<org>`), counted before the body is read, refused ones included, so the route
   is not an oracle for testing stolen keys.
7. **Tests first** (two tenants): an agent key and a human key are refused; A never lists or revokes
   B's account (`404`); each answer of point 4, with the fake provider and a count of requests
   (`GET` only, one host); a secret with CR/LF, a space, 4097 bytes; no secret in any answer, log
   capture or `connector_accounts` row; after `DELETE` the ciphertext row is gone and a new `POST`
   succeeds; a Shopify host that is not `*.myshopify.com` makes no request.

### 5c. Amendment for F1c: Shopify content scopes (D-c1)

Status: **agreed** by C1 on 9/12 (#1043 7553705189), option (a) of point 3. The founder decided
D-c1 yes on 9/12 (#278 7548160521, F1c `f1c-notion-shopify-content-spec.md` §5).

1. **What a Shopify key may hold.** §5b point 2 requires `read_orders`. From this amendment a
   Shopify token is accepted when `access_scopes.json` lists **at least one** of `read_orders`,
   `read_products` and `read_content` and **no other handle** (F1c §5: "any subset … refused
   otherwise"); a handle containing `write_` stays `can_write`. A token with none of the three, or
   with any other handle (`read_customers`, `read_all_orders`, …), is `422 credential_refused`.
   Accounts already connected keep working: the rule runs at connect only. §4's sentence "a Shopify
   custom-app token with only `read_orders`" reads "with only read scopes among `read_orders`,
   `read_products` and `read_content`".
2. **What each scope serves.** `read_orders`: `shopify.refund_order` (F1). `read_products`:
   `shopify.publish_product` (F1c). `read_content`: `shopify.publish_article` (F1c). A type whose
   scope the account lacks is never a pass: its read ends `unknown` / `scope_missing` (the code is
   in the receipt contract since #1034).
3. **Where the port learns the scopes (C1 chooses).**
   - (a) **Stored at connect.** The check of §5b point 2 already reads `access_scopes.json`; the
     route stores the granted read handles on the account (a migration: one column on
     `connector_accounts`, C1). The port answers `scope_missing` with no network call, and the
     dashboard can show beside each type whether the account covers it (F1c §5).
   - (b) **Read at verification.** The port reads `access_scopes.json` before the content read:
     no migration, one more `GET` per verification, always current.
   - Chosen: (a) (C1, 9/12). A scope removed later in Shopify then shows as the provider's `403`, which is
     `read_failed` (`unknown`), never a pass, so (a) stays safe without re-reading.
   - **Accounts stored before (a)** (C4 on #1043): the migration backfills each existing Shopify
     row with `{read_orders}`, which §5b guaranteed at connect, and nothing more. A NULL or empty
     value means **no scope**: `scope_missing` (`unknown`), never an implied grant. The column holds
     only the three known handles, filtered at connect; it never stores any other handle, `write_*`
     included.
4. **Code that changes.** `checkPastedKey` (`packages/connectors-verified/src/key-check.ts`, C3):
   the scope rule of point 1, and it returns the granted read handles for (a). Owners (C1 on
   #1043): C3 writes `checkPastedKey` and passes its handles from the two connect routes
   (`apps/api/src/routes/connectors.ts`, with C1's OK, and `connect-oauth.ts`); C1 writes the
   migration, `connect_connector_account` / `oauth_complete_connect`, the `@levyrail/db` wrappers
   and the worker port. `shopify.publish_product` and `shopify.publish_article` also join
   `PER_CUSTOMER_HOST` (#1046).
5. **Tests first.** `checkPastedKey`: each of the three scopes alone is `ok`; none of them is
   `refused`; any `write_` handle is `can_write` whatever else is listed; an unknown read scope
   alone is `refused`, and so is one of the three plus another read handle (`read_customers`). Port: a content type without its scope is `unknown` / `scope_missing` with
   no request to the content endpoint; two tenants, each sees only its own account's scopes; an
   account connected before the migration gives `unknown` / `scope_missing` for
   `shopify.publish_product` while its refund still reads.

## 6. What the receipt says

`evidence_level` is `verified` only after a stored read that `passed`. Every other end is
`self_reported`, with the closed reason the verifier already uses (`no_credential`, `read_failed`,
`mismatch`, `provider_unavailable`). A provider that answers 401 or 403 has refused the key, so that
read ends `no_credential` like a missing or revoked account (the person reconnects). A mismatch (Stripe says the refund is `failed`, or for another
amount) is never softened into a pass: the receipt shows the mismatch and a person settles it (§4.7 of
the API spec); nothing is resent. Pending verification is shown as pending, never as passed.

The receipt shows the read as a `connector_read` result in `verification.results`
(docs/api-spec-v1.md §4.9 rule 13): the plan of the action is that one check, and the evidence is
the closed shape of the judges' output (provider, verdict, object id, status, amount and currency,
times, the failed check or the reason it is unknown), so a receipt of a verified refund is valid
against the contract and never carries a name, a value, a text or a hash. The unique-key refusal of
§4a.3 is stored as a mismatch with `failed: "object_reused"`.

## 7. Ownership and files

- `packages/connectors-verified/**` (new, C3): the five adapters and their pure tests. The exact
  registry line in `apps/worker` and `apps/api` defaults is one import each (C1's files; C1 adds it
  in the PR that wires the first adapter).
- `packages/db`: `connector_accounts` (with `host`), its guarded functions, the unique evidence key
  (§4a.3), and an ADR-008 amendment for a payload-amount policy condition (§2a, not on the debut's
  critical path) (C1). `apps/worker`: the
  `connector_read` port (C1).
- `docs/integrations/connectors.md`, examples in `packages/sdk-ts`, `sdks/python`, MCP, n8n,
  `templates/**` (C3).
- A web screen "connect an account" and the receipt wording (C2).

## 8. Tests (written first)

1. Each adapter, pure: valid payload prepares; every error code of its closed list; unknown field;
   amount not a whole minor unit; both of `payment_intent` and `charge`; hash fields; estimate is `0`
   for every type (§2a); verification plan names the right read; target host; Notion value
   types (string, number, boolean only; a float or object is `invalid_properties`).
2. Verification against a **fake provider** (the same pattern as `packages/wordpress-fake`): pass,
   wrong amount, wrong currency, refund `failed`/`pending`, not found, provider 5xx and timeout
   (`inconclusive`, never `fail`), a read that tries a write is refused by the port, a redirect is not followed, an oversized
   answer is cut. **Identity (§4a):** a refund created before the token was issued, a refund of
   another payment or order, and an object id already used by another action each end `mismatch`
   and never `VERIFIED`; a Notion page whose values were already equal and whose edit time is older
   than the token ends `mismatch`; a Shopify payload `shop` that is not the account's host is
   refused and the fake Shopify host records **no** request.
3. Real PostgreSQL, tenants A and B: A's refund is `VERIFIED` through A's account; B, with no account,
   ends `self_reported`/`no_credential`; B's key never resolves A's `credential_ref` (the lookup is by org and account row); the same
   provider object id cannot verify two actions of one org (unique key), and can in two orgs; revoking A's
   account changes only later verifications; the evidence row holds ids and amounts only.
4. API (PGlite): propose `stripe.refund` with every error code → 422; policy with `estimated_cost`
   requires approval by type and host; the hold on the LEV-004 budget stays `0` for a 500 USD refund; the receipt of a verified and of an unverified action.
5. Contract: the mock server serves a delegated `stripe.refund` flow; the SDKs run it end to end.

## 9. Founder decisions (#278 comment 7434341442, 5 Dec 2026, 08:42 Warsaw)

1. **D1: yes.** Levyrail verifies only with a read-only key of the customer; the agent does the write.
2. **D2: yes.** The customer pastes a restricted read-only key; a key the provider reports as able
   to write is refused (Stripe, Shopify); Notion by the "read-only content access" tick.
3. **D3: encrypted in the database** with a key from the environment
   (`LEVYRAIL_CONNECTOR_SECRET_KEY`, key id for rotation), decrypted only in the worker. No hand-set
   secret on Render.
4. **D4: order** Stripe refund, then Shopify refund, then Notion.
5. **D5: Slack on mocks** until developer accounts exist. **Gmail only writes `self_reported`** at
   the debut; Google's review of the read scope comes after the debut.

Consequences: Gmail has no `connector_read` at the debut (its adapter returns `self_reported`
evidence only, §6); the web screen for pasting a key is C2's (§7) and is part of the debut, not
after it. Next steps, in order: C4 reviews this spec; on merge C1 starts `connector_accounts` and
the `connector_read` port (§5, §7); C3 writes the §8 tests first, then the pure adapters, Stripe
first. The new package `packages/connectors-verified/**` (C3) is created with that first PR; C4 and
the coordinator are asked to confirm the ownership line in §7.
