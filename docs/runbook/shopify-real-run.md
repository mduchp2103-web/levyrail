# Shopify content verification: one real run on a development store (F1c)

For the maintainer. Done once, on **staging**, before the Shopify content types (`shopify.publish_product`,
`shopify.publish_article`) are offered to a customer. Spec: `docs/debut/f1c-notion-shopify-content-spec.md`
(§4, §5) and `docs/debut/f1-connectors-spec.md` (§5b, §5c). The reader is the worker's
(`apps/worker/src/verify/connector-read.ts`); this page adds no code.

The F1c spec marks four facts "to check" because they were read from Shopify's documentation and not seen
on a store. This runbook turns each into one small answer you paste on the tracker (§5), and shows the
receipt for each case the code decides (§4).

Rules for every step: **never paste a token, a key, the host name of your shop, or a product or article
handle or title.** Tokens go into files on your own computer (`chmod 600`) that you read with `curl -K`, so
none lands in your shell history; they are deleted in §6. A screen the author has not seen is marked
_(not seen)_: if it differs, say so on the tracker. Use **staging only**, a **development store** with test
products, never a store that sells.

Needs: staging with the same `LEVYRAIL_CONNECTOR_SECRET_KEY` on `levyrail-api` and `levyrail-worker`; an org
with a budget in one currency (the estimate is `0`, but a proposal with no budget in that currency is
`422 budget_unavailable`); a **human** key with `approvals:decide` and an **agent** key with `actions:write`
(dashboard, API keys; sandbox keys are not enough: the worker does not read for them _(to check)_).

## 1. Prepare the store and the two Shopify tokens

1. In the development store, make **three test products** in status **Draft** (handles `lr-check-a`,
   `lr-check-b`, `lr-check-c`) and **one blog** with **one draft article** (handle `lr-check-article`). Note the
   blog's **id** (digits in the address bar) and each product's **id**. Keep a fourth product, `lr-check-old`,
   **Active and published** already.
2. **Reader token** (given to Levyrail): a custom-app Admin API token with **only** `read_products` and
   `read_content` (add `read_orders` only if you also run the refund check). No `write_*` scope and no other
   handle: Levyrail refuses the token otherwise (F1 §5b, §5c). Shopify's Dev Dashboard changes often _(not seen)_.
3. **Writer token** (the agent's own, **never given to Levyrail**): a second app with `write_products` and
   `write_content`. It plays the agent. Put each token in a file, for example `writer.curl`:

   ```
   header = "X-Shopify-Access-Token: shpat_xxxxxxxx"
   ```

   Likewise `agent.curl` (`header = "Authorization: Bearer lr_test_..."`) and `human.curl`.
   `<shop>` is `<name>.myshopify.com`, `<api>` the staging API origin: type them, paste them nowhere.

## 2. Connect the reader token

**Do not use the Connect button for this run.** The button asks Shopify for `read_orders` only
(`apps/api/src/routes/connect-providers.ts`, `SHOPIFY_SCOPE`), so an account made with it holds no content scope
and every content read ends `unknown` / `scope_missing`. Use the dashboard's key form, which calls
`POST /v1/connectors/accounts` with `provider: shopify`, the shop host, the reader token and the
"this key cannot write" confirmation.

1. Expect `201`. Refused cases worth seeing once: the writer token is `422 credential_can_write`; a token
   with `read_customers` is `422 credential_refused`; a second live Shopify account is `409 connector_exists`.
2. Write on the tracker only the status codes, not the answers' bodies.

## 3. The flow of one run

For each case of §4, with a fresh `Idempotency-Key` (`$(uuidgen)`) on every POST:

1. **Propose** (agent): `POST /v1/actions` with `type`, `payload` (`shop`, `handle`, `title`, and for an article
   `blog_id`), `estimate` `{ "amount_micros": "0", "currency": "<budget currency>" }` and `expires_at` within one
   hour. Keep `action_id` and `snapshot_hash`.
2. **Approve** (human), if the answer's `policy.decision` is `REQUIRE_APPROVAL`:
   `POST /v1/approvals/<action_id>/decision` with `{ "decision": "approve", "snapshot_hash": "<hash>" }`.
3. **Token** (agent): `POST /v1/actions/<action_id>/execution-token`. **Wait at least 3 seconds after this
   answer.** The proof is a `published_at` after the token **by the second**; the same second is
   `unknown` / `same_second_as_token`, which is a correct answer and not the one you are looking for.
4. **Write as the agent**, with `writer.curl`, directly to Shopify (the part Levyrail never does). Publish a
   product: `PUT https://<shop>/admin/api/2025-01/products/<id>.json` with
   `{"product":{"id":<id>,"status":"active","published":true}}` _(to check: the body that sets `published_at`)_.
5. **Report** (agent): `POST /v1/actions/<action_id>/result` with `{ "execution_token": "...", "outcome":
"succeeded", "cost": { "state": "reported", "items": [] } }`.
6. **Read the receipt** after up to a minute: `GET /v1/actions/<action_id>/receipt`. A pending verification is
   shown as pending, never as passed. Note only: the verdict, the code, the evidence level.

## 4. The cases (one action each)

| #   | Do                                                                                             | Receipt must say                                                                                |
| --- | ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| A   | Product `lr-check-a`: steps 1 to 6 as written.                                                 | **VERIFIED**, check `connector_read`                                                            |
| B   | Product `lr-check-b`: report `succeeded` but do **not** publish (or schedule it for tomorrow). | `unknown` / `not_published`, never VERIFIED                                                     |
| C   | Product `lr-check-c`: publish it, then change its title in Shopify before the report.          | `mismatch` / `title`                                                                            |
| D   | Product `lr-check-old` (already live): propose, token, report without touching it.             | `mismatch` / `object_older_than_token`                                                          |
| E   | Repeat A on the same product with a new proposal.                                              | `mismatch` / `object_reused`, or `object_older_than_token`                                      |
| F   | Article: as A with `shopify.publish_article`, `blog_id` and `lr-check-article`.                | **VERIFIED**                                                                                    |
| G   | A proposal whose `shop` is not the account's shop.                                             | refused at the proposal, or `unknown` / `account_mismatch`; Shopify receives no call either way |
| H   | In Shopify, delete the reader app's token, then repeat A.                                      | `unknown`, the credential-refused code; never a pass                                            |
| I   | Revoke the account in the dashboard, then repeat A.                                            | refused at the proposal, or `unknown` / `no_credential`                                         |
| J   | Reconnect with a reader token holding only `read_orders`, then repeat A.                       | `unknown` / `scope_missing`                                                                     |

Every "repeat A" needs its own **new Draft product** (a published one is `object_older_than_token`), so
make six spare ones in §1. Case E depends on the order in which the checks run; write down which of the two codes you saw. Repeat
nothing after a case that ended `unknown` for a reason you cannot explain: write it down and stop.

## 5. Answers for the tracker

One line each, no host, handle, title or token.

1. **Scope names (F1c §5).** Does `GET /admin/oauth/access_scopes.json` list `read_products` and
   `read_content` for the reader token? Does `read_content` cover reading articles of a blog (case F)?
2. **Title (F1c §4.4).** Make three products and publish them: a title with a **leading or trailing space**, one with
   **two spaces in a row**, one with `&`, `<`, `"` and an emoji. After approval of exactly that text, which of the
   three does Shopify change, and is each case VERIFIED, `mismatch` / `title`, or `malformed`?
3. **Publication (F1c §4.5).** Publish a product to **no sales channel** (status Active, not in Online Store):
   what is `published_at`, and does case A end VERIFIED? Say it plainly: "live" in the receipt means the field,
   not a channel.
4. **Legacy REST (F1c §4).** Do `products.json?handle=` and `blogs/<id>/articles.json?handle=` answer on the
   store with Admin API `2025-01` for these tokens? Any deprecation header (`X-Shopify-API-Deprecated-Reason`)?
5. For each case of §4: the verdict and code you saw, and whether it matches the table.

## 6. Clean up

Revoke the Levyrail account (dashboard, or `DELETE /v1/connectors/accounts/<id>`); revoke both Shopify tokens
and delete both apps; delete the `*.curl` files; revoke the two API keys; delete the test products and the blog.
Nothing of this run stays on staging except the receipts of the actions, which are the evidence.

## 7. What this run does not show

- The body of the product or article is not checked (D-c3); the receipt says so.
- A person who publishes the object by hand after the token, with the approved title, passes (F1c §4,
  "known limits (b)").
- It does not exercise the refund type; run `docs/debut/f1-connectors-spec.md` §5b's refund check separately if wanted.
