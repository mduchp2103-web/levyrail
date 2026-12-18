# Connector: WooCommerce (create a product; refund an order)

- Status: **Approved** on 18/12/2026: D-w1 to D-w4 of §8 were approved as proposed (levyrail-ops #4,
  7826295765). Gates (7783121718): C9 for this spec (docs only) and for the receipt contract and the
  adapters; C4 for ADR-011c, the worker read, the migration and the connect routes (a sealed
  credential). Drafted by C3 and taken over by C10 by the coordinator's assignment (levyrail-ops #1,
  7780276991). ADR-011c is accepted, so the code may follow.
- Owner: C10 (spec, ADR-011c, adapters in `packages/connectors-verified`, the receipt contract). C2:
  the connect routes (OAuth and connect routes). C1: the provider in the database (`need-migration`),
  the worker's reads (template §4 steps 3 and 7).
- **Facts** marked "(docs)" were read from WooCommerce's REST API reference on 17/12/2026
  (`woocommerce.github.io/woocommerce-rest-api-docs`: authentication, the application
  authentication endpoint, order refund properties, the `dp` parameter). Facts marked "to check"
  were not confirmed against a live store; each is a test or a runbook step before the PR that
  relies on it.
- Follows `docs/connectors/TEMPLATE.md` (headings of its §3, in order) and builds on F1
  (`docs/debut/f1-connectors-spec.md` §2a, §4, §4a, §5) and F1c
  (`f1c-notion-shopify-content-spec.md`). WooCommerce is a WordPress plugin: a store is a
  **self-hosted** WordPress site, so unlike Shopify the store's host is any customer domain, its
  clock is not trusted, and plugins on it can change what its API returns (§4, §5).

## 1. What this is

Agencies run WooCommerce stores for clients, and agents there create products and refund orders.
Today Levyrail can approve those only as `http.request`, which ends `self_reported`. This adds two
`delegated` types whose result Levyrail checks by an independent read with the org's key:

| Type                         | Payload (closed, canonical JSON)                                                                                                                                                                       | Estimate | The reads that verify it                                                                                                                                                                    |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `woocommerce.create_product` | `store` (a host, below), `slug` (1–200, `^[a-z0-9]+(-[a-z0-9]+)*$`), `name` (1–255, one line, no leading or trailing space, no `&`, `<` or `>`), `status` (`publish` or `draft`), `account` (optional) | `0`      | `GET /wp-json/wc/v3/products?slug=…&status=any&_fields=id,slug,name,status,type,date_created_gmt`                                                                                           |
| `woocommerce.refund_order`   | `store`, `order_id` (digits, 1–20), `amount` `{amount_micros, currency}`, `reason` (1–200, one line), `account` (optional)                                                                             | `0`      | `GET /wp-json/wc/v3/orders/{order_id}?_fields=id,currency`, then `GET …/orders/{order_id}/refunds/{reported id}?dp=6&_fields=id,amount,refunded_payment,date_created_gmt` (or the list, §3) |

- **`store`** is the store's **host name**, lower case, at most 200 characters, no scheme, port,
  path, user info or IP literal; an international domain is given already in punycode (`xn--…`), and
  prepare refuses a non-ASCII host rather than converting it, so prepare stays a pure check. The store is always reached
  as `https://<store>`. It is the same string as the account's `host` (F1 §5; the existing check is
  a plain string comparison) and the prepared `target.host` (F1 §2). Another is refused at prepare
  (`account_mismatch`), and the read goes only to the account's host.
- An agency runs many client stores, so an org has **one WooCommerce account per store host**, as
  Search Console has one per site (ADR-011b §2.5): `store` selects the account. `account` is
  optional; when given it must be that store's account (`account_mismatch`). This extends C1's
  per-host rule (`PER_CUSTOMER_HOST`, `connector_secret_for`) to `woocommerce`; the
  `need-migration` issue lists both.
- The REST API is pinned to `wc/v3` under `/wp-json/`. A store without pretty permalinks serves it
  only as `?rest_route=`: not supported; connect fails with `rest_unavailable` (§5) and the runbook
  says how to turn permalinks on.
- Every read names its fields with `_fields` (WordPress core): the order read never brings back the
  billing address or e-mail, and a long product description cannot hit the size cap.
- The product **description, price, images and categories** are not in the payload and are not
  checked (§6). The name is checked because it is what the agent was approved to put in the store.
- `refund_order.reason` is for the approver; it is not compared with WooCommerce's refund reason
  and is never in the evidence.
- The agent writes with **its own** WooCommerce key (delegated, F1 §1). Levyrail never writes.

## 2. Estimate and money

- Both types: the estimate is a declared `0` in the org's budget currency, no usage row (F1 §2a).
  A refund is the customer's money moving, not a cost of Levyrail (hard rule 7).
- **Prepare:** `amount.currency` is a known ISO 4217 currency (`currency.ts`); `amount_micros` is a
  string of digits, positive, within int64, and a whole number of the currency's minor units
  (`microsToMinor` must not be null), else `invalid_amount`, as `shopify.refund_order`.
- **The read, a stated deviation from template §2 item 6.** WooCommerce returns amounts as decimal
  strings rounded to the request's `dp`, which the reference documents as an integer parameter,
  default `2` (docs; the store's own price decimals may apply instead, to check: a store showing EUR
  with 0 decimals would read a refund of 10.49 as `"10"`). So every refund read pins
  `dp=6`, and the judge compares **micros**, not minor units: a strict parser in `packages/money`
  (new code there, with its own tests; the existing `parseDecimal` accepts a sign and any number of
  fraction digits) takes digits, an optional `.` and 1–6 fraction digits, at most 25 characters, no
  sign, exponent or space, and gives a `bigint`. Anything else is `unknown` / `malformed`. If a live
  store shows that `dp` is not honoured (more or fewer digits than asked), the answer is `unknown`
  / `malformed` (to check). No rounding at any step (hard rule 1). The refund object's `amount` is
  positive (the order's `refunds[].total` is negative; the judge never reads it).

## 3. The flow

The existing routes: propose → policy → approval → execution token → the agent writes → the agent
reports (`POST /v1/actions/{id}/result`) → the worker reads → receipt. No new action route.

- `create_product`: the read is by the approved `slug`; a reported id is not used.
- `refund_order`: first the order (`currency`); a `404` with code
  `woocommerce_rest_shop_order_invalid_id` is `unknown` / `item_not_found` (to check: the code),
  with or without a reported refund id: the port answers `unavailable` with the read error
  `item_not_found` (a code of the closed list of port errors, issue #1697).
  With a reported refund id, the read is `GET …/orders/{order_id}/refunds/{id}`
  (`matched_by: "reported"`); a `404` there (a refund of another order, or none) is `unknown` /
  `reported_not_in_payment` (F1 §4a). To check on a live store (issue #1700): whether
  `…/orders/{a}/refunds/{b}` answers `200` with a refund that belongs to another order; if it does,
  the read must also compare the refund's `parent_id` with the order before it accepts the refund.
  Without it, the read lists the order's refunds
  (`?per_page=100&dp=6&_fields=…`) and exactly one refund made after the token with the approved
  amount passes (`matched_by: "search"`); none is `unknown` / `item_not_found`; two or more
  candidates that are not provably older (a second gateway refund, but also a manual one, a tie or a
  stamp the clock makes doubtful) are `unknown` / `ambiguous`, never a pass for either. The currency
  is read from the order (refunds carry none) and is judged before any candidate (`mismatch` /
  `currency`). A refund id that is not plain digits (1 to 20, no leading zero) is `unknown` / `malformed` and is never part
  of a key. `X-WP-TotalPages` greater than 1 (or missing) sets the port's
  `truncated`: `unknown` / `list_truncated`, never a pass on a partial list.

## 4. What a read must prove (hard rule 6)

`VERIFIED` only if all of these hold. A failing check is `mismatch` (end `self_reported`, reason
`mismatch`); no usable answer is `unknown`, never a pass and never a fail.

**Time on a self-hosted store.** WooCommerce returns `date_created_gmt` as `YYYY-MM-DDTHH:MM:SS`
without an offset; the judge reads only the `_gmt` fields, as UTC, and the evidence writes the time
in RFC 3339 with `Z` (the store-local `date_created` is never used). A store's clock is not
Shopify's or Stripe's, and both the object time and the HTTP `Date` header have a **whole-second**
resolution, so the rule here differs on purpose from the merged judges (Slack, Discord, Bluesky,
Teams), which compare times of millisecond resolution taken from one clock. Every read also returns
the store's `Date` header, and:

- `Date` missing or unreadable, or more than **5 seconds** from Levyrail's `sent_at` (when the
  request was sent; the store clock is too far off to trust) → `unknown` / `clock_skew` (new code);
- the store's offset is `e = Date − sent_at`, and the **corrected object time** is
  `t_c = date_created_gmt − e`, on Levyrail's clock. The store wrote `Date` somewhere between the
  send and the arrival, so the true offset lies in `[Date − fetched_at, Date − sent_at]` and the
  object's true time on Levyrail's clock lies in `[t_c, t_c + rtt]`, where `rtt = fetched_at −
sent_at` (the read's own latency). The corrected time is uncertain by up to 1 second from the
  `Date` header's resolution and 1 second from the object's own whole second, so the comparison
  with the execution token's time `T` has a window of **2 seconds**, applied to that interval:
  - the whole interval earlier than `T − 2 s` (`t_c + rtt < T − 2 s`) → `mismatch` /
    `object_older_than_token` (provably older: a slow read alone never causes this);
  - `t_c` later than `T + 2 s` (the whole interval later) → this check passes;
  - anything else → `unknown` / `same_second_as_token` (the clocks cannot tell which came first);
- `t_c` later than `fetched_at + 2 s` (`fetched_at` is when the answer arrived) → `unknown` /
  `clock_skew`.

The offset is read from the **send** time, not the arrival: the store writes `Date` after the request
was sent and before the answer arrives, so a slow read makes the store look later than it is and the
object's corrected time earlier. Read from the arrival it would credit the store with the read's own
latency, and an object made before the token could pass (found in the review of the adapter,
18/12). Because a slow read only moves `t_c` earlier by up to `rtt`, it can never cause a pass, and
it is not allowed to cause a `mismatch` either: a mismatch needs the object to be older than the
window even after adding `rtt` back. A read whose `Date` is more than 5 seconds after `sent_at`
(slow, or a fast store clock) is `clock_skew`.

Stated costs: an agent that acts within 2 seconds of its token gets `unknown`, not a pass. The
residual for an object made before the token on a store whose `Date` is true is at most 2 seconds
(it was 5 without the correction); a store that lies about both its `Date` and its object times is
not caught (limit (c)).

**`woocommerce.create_product`**

1. **Found.** The read by slug returns exactly one product. None: `unknown` / `item_not_found`.
   WordPress does not keep slugs unique among drafts, so two or more are `unknown` / `ambiguous`.
   WordPress may add `-2` to a slug that is taken: the agent's product then has another slug and is
   not found; stated, not folded.
2. **Belongs to the payload and the account.** The store is the account's (prepare, and again at
   read). A product whose `type` is `variation` is `unknown` / `malformed` (variations are not
   returned by this read, to check, so one is a broken answer).
3. **Made after the token, as the store says.** The corrected `date_created_gmt` against the token
   by the window of §4 "Time on a self-hosted store" (`object_older_than_token`,
   `same_second_as_token`). This is **not** proof that the product was made for this action:
   `date_created` can be set by an administrator and, through the API, by the agent's own write key
   (limit (a)), so an existing product can be re-dated. The receipt line says so (§6).
   `date_modified_gmt` is never part of the proof.
4. **What was approved.** `name` equals the payload's exactly, as WooCommerce returns it (code
   `title`). WordPress trims a title when it saves it and, for a key without `unfiltered_html`,
   encodes `&` and strips tags (to check on a live store), so prepare refuses a name that has a
   leading or trailing space or contains `&`, `<` or `>` (`invalid_name`): such a name could never
   match what the store keeps and would end in a false mismatch. The limit is lifted when a live
   check shows what a store keeps. `status` equals the
   payload's (`status`); `pending`, `private`, `future` and `trash` never pass.
5. **Used once.** Evidence key `(org_id, "woocommerce", "<store>/product/<id>")` (F1 §4a.3), with
   **no time** in it: a product's `date_created` is writable through the API and in wp-admin, so a
   time in the key would let one product verify many actions. WordPress never reuses a post id. A
   second action naming the same product is `mismatch` / `object_reused`.

**`woocommerce.refund_order`**

1. **Found.** As §3.
2. **Belongs to the payload.** The refund is of the payload's `order_id` (the path is the order's);
   the order's `currency` (first read) equals the payload's (`currency`, `mismatch`).
3. **Made after the token.** The refund's corrected `date_created_gmt` against the token by the
   window of §4 "Time on a self-hosted store" (`object_older_than_token`, `same_second_as_token`).
   A refund has no writable date.
4. **The approved amount.** The refund's `amount` (read with `dp=6`, parsed as §2) equals the
   payload's `amount_micros` (`amount`, `mismatch`).
5. **Money was sent to the gateway.** `refunded_payment` is `true`: WooCommerce asked the payment
   gateway to refund, not only noted it in the store (docs: "If the payment was refunded via the
   API", read-only, on the v3 refund object; its write-only counterpart `api_refund` defaults to
   `true`).
   `false` is `mismatch` / `status` (D-w2). This only means the gateway plugin's `process_refund`
   returned true; the receipt says "WooCommerce recorded a gateway refund", never "the customer was
   paid" (limit (d)).
6. **Used once.** Evidence key `(org_id, "woocommerce", "<store>/refund/<id>")`.

Both types: a field missing or of the wrong type, an id of the wrong form, a body that is not JSON
is `unknown` / `malformed`. The port's own failures (time-out, 429, 5xx, cut or oversized answer)
keep their codes (F1 §4). A `401` or `403` is `unknown` / `no_credential` **only** when its JSON
body's code is `woocommerce_rest_authentication_error` or `woocommerce_rest_cannot_view` (to check:
the codes): the key was deleted or its user lost the right, and the person reconnects. Any other
`401`/`403` (a firewall or security plugin) is `unknown` / `read_failed`. A token time that cannot
be read is `unknown` / `invalid_plan`.

**The evidence** (`ConnectorReadEvidence`, no new field): `object_id` is the key's object part
(`<store>/product/<id>` or `<store>/refund/<id>`; at most 200 + 29 characters, inside the 255 cap
because `store` is capped at 200), `created_at` the object's time with `Z`, `object_status` the
product `status`, or `gateway` / `manual` for a refund's `refunded_payment` true / false (two new strings of the existing
free field `object_status`, which has no closed list, so the contract PR adds no code for them),
`matched_by` for refunds, and for refunds `amount_minor` and `currency` as the other refund
connectors (F1 §4; the approved amount, which the approver already saw). **Never** a name, a slug,
a reason, an e-mail or an address. `properties_checked` stays null (it is Notion's).

**Codes.** Every code above exists in `receipt.ts` except **`clock_skew`**, which is new; to check
in the contract PR that each is allowed for the `woocommerce` provider. `rest_unavailable`,
`key_check_failed` and `key_can_write` (§5) are errors of the connect routes, not receipt codes.

**Known limits, stated:** (a) a person with admin access who creates the product by hand after the
token, with the approved slug, name and status, passes; one who re-dates an older product to after
the token also passes (the date is writable); (b) a person who refunds the order by hand after the
token through the gateway, for the approved amount, passes (`refunded_by` names a WordPress user,
which Levyrail cannot map to "the agent" in a form a read can trust); (c) the store runs code
Levyrail does not control: a plugin can change what the API returns, including `Date`; the receipt
names the store so a reader knows whose server answered; (d) a gateway plugin can return true
without moving money.

## 5. The credential and its scope

**An ADR before the routes (template §4 step 2): ADR-011c, "WooCommerce connect".** The callback
below is a sessionless server-to-server POST that carries a secret, outside ADR-011's
`/v1/connectors/oauth/{provider}/…` table and with no provider signature; a pasted key is refused;
and an org gets one account per store, not per provider. That is a new API pattern, so C10 writes
ADR-011c (C4 gate) with this section as its decision, and no route is coded before it is accepted.

**Proving the key cannot write.** WooCommerce keys are Read, Write or Read/Write, and no read-only
endpoint tells a key's permission (to check). The `key_permissions` of the callback body is a claim
in an unauthenticated POST: whoever holds the state could send a Read/Write key with
`key_permissions: "read"`. So the claim proves nothing, and **D-w1** chose (b); (a) was the alternative:

- **(b) decided: one refused-write probe at connect.** Before the key is stored, Levyrail sends
  `DELETE /wp-json/wc/v3/products/0` with it. A read key is refused by WooCommerce's authentication
  **before routing** with `401` and code `woocommerce_rest_authentication_error`. The proof is a
  **pair**, because the same `401` is also what a key that does not authenticate at all gets: (i)
  the key check `GET …/products?per_page=1&_fields=id` answered `200` on the same pinned address, in
  the same return call, immediately before; and (ii) the `DELETE` answers exactly `401` with that
  code. Only that pair stores the key. Any other answer (a `404`/`400` for product 0, which means
  the key can write; a `403`; another code; a body that is not JSON; a timeout) stores nothing
  (`key_can_write` or `key_check_failed`). The code is matched, never the message, because
  WooCommerce messages are translated. A key the probe shows can write is deleted from the flow
  **at once, in the same call** (not left for the sweep), the probe is never repeated on it, no part
  of it appears in a log line, and the dashboard tells the person to delete the key in WooCommerce.
  "To check on a live store" is a precondition of the connect-route PR: it carries a recorded run
  against a real store in which a read key gets that `401` and a write key gets the
  `404` / invalid-id answer. Id
  `0` is never a product, so even a write key changes nothing. This is a non-`GET` call, which
  template §2 item 1 forbids without an ADR and a port change: ADR-011c records it as the **only**
  non-`GET` call, at connect only, never in the worker's read port, and a test fails if the port
  can send anything but `GET`.
- **(a) the §2 item 1 exception**, with all five conditions (method and path allowlist, CI test,
  `core`, `docs/audit/scope.md`, the dashboard sentence before connect). It stores a key that may
  write.

**Connect, step by step** (C2 writes the routes; ADR-011c; two phases, bound to the browser as ADR-011 §2.1 and
§2.5):

1. **Start** (`POST /v1/connectors/woocommerce/start`, session with CSRF, owner or admin of the org;
   per-user limit). The body is the store URL; Levyrail normalises it to the host of §1, refuses a
   host over 200 characters, an IP literal, Levyrail's own hosts, and a host that resolves to a
   private or reserved address (`packages/bounded-http` pinning), then reads
   `GET https://<store>/wp-json/` (bounded, no redirect, size cap): it must list `wc/v3`
   (`rest_unavailable` otherwise). An org that already has a live account for that host is refused
   (`409`; the person revokes it first). Levyrail then stores a flow row: a single-use state (32
   random bytes, base64url, 43 characters, stored hashed; to check that it survives WooCommerce's
   sanitising of `user_id`), the org, the user, the session id, the host and a 10-minute expiry. It
   sets the binding cookie `__Host-levyrail_oauth` = the state (as ADR-011 §2.1) and answers the
   authorize URL `https://<store>/wc-auth/v1/authorize` with `app_name=Levyrail`, `scope=read`,
   `user_id=<state>`, `return_url` (the dashboard's return route) and `callback_url`
   (`https://<api host>/v1/connectors/woocommerce/callback`).
2. **Callback** (`POST /v1/connectors/woocommerce/callback`; no session: it is the store's server).
   Per-IP limit, body cap 4 KiB, JSON with exactly `key_id`, `user_id`, `consumer_key`,
   `consumer_secret`, `key_permissions` (docs: the field names, and `user_id` as sent, a string),
   a key of the form `ck_` + 40
   hex and a secret `cs_` + 40 hex. The state is consumed atomically (one
   `UPDATE … WHERE consumed_at IS NULL AND expires_at > now() RETURNING`); unknown, used or expired
   → `400`, nothing stored. **No outbound call happens before that.** `key_permissions` other than
   `read` → nothing stored. The key is sealed (F1 §5a.2) into the flow row as **pending**; the route
   answers `200` at once, so a single-worker PHP store is not left waiting on a call back to itself.
   The org, user and host come from the flow row, never from the body (hard rule 2).
3. **Return** (`GET /v1/connectors/woocommerce/return`, the person's browser). It compares the
   binding cookie with the flow's state in constant time **before** any database read, then clears
   the cookie. In one call, as ADR-011 §2.5: the session of the flow is live, the org is not
   locked, the user is still an owner or admin of it, the flow has a pending key and is not
   expired. Then, bounded to 5 seconds each and pinned to the flow's host only: the key check
   `GET https://<store>/wp-json/wc/v3/products?per_page=1&_fields=id` must answer `200`
   (`key_check_failed` otherwise), and the D-w1 probe must prove the key cannot write. Only then is
   the `connector_accounts` row stored (`provider = 'woocommerce'`, `host` = the store) and the
   pending key deleted from the flow; any failure deletes the pending key **at once, in the same call**, and burns the flow. A
   person who pressed "Deny" (`success=0`) returns here too, and the flow is burnt. The return
   route does not trust any other query parameter WooCommerce appends.
4. Pending keys older than 10 minutes are deleted by a sweep. When connect fails after the store
   made the key, the store keeps the key (to check); the dashboard and the runbook tell the person
   to delete it under WooCommerce → Settings → Advanced → REST API.
5. The key is sent only in an HTTP Basic header over HTTPS, never in a query string (WooCommerce
   allows that when a server strips `Authorization`; it would put the secret in access logs): such
   a store fails the key check, and the runbook says so. `consumer_key` and `consumer_secret` never
   appear in a log, an answer, an event or evidence.

**Every later read** (the return route's checks and every worker read) re-resolves and pins the
host through `packages/bounded-http` with an allowlist of exactly the account's host and refuses a
private or reserved address and Levyrail's own hosts; a host that later resolves to a private
address gives `unknown` / `read_failed` and the key is not sent.

**Scope.** A read key reads products and orders; there is no finer scope, so `scope_missing` does
not apply, and there is no refresh token (template §2 item 8 does not apply). **Revoke:**
disconnecting marks the account revoked and deletes its secret; a read for a revoked account sends
nothing and is `unknown` / `no_credential`. The runbook tells the person to also delete the key in
WooCommerce (Levyrail cannot: it never writes).

## 6. What the receipt says

Provider `woocommerce`, check `connector_read`, the evidence of §4. No new receipt **field**. The
contract change (template §4 step 4) is the provider value, the two type → provider rows and the
one new code `clock_skew`; a new code changes what a receipt can say, so it goes into ADR-011c's
consequences, agreed before the contract PR. **D-w3:** the receipt view states, for
`create_product`, the closed line "The product's description, price and images were not checked:
only its name, status and store. Its date is the store's own and can be changed there." and, for
`refund_order`, "WooCommerce recorded a gateway refund;
Levyrail did not confirm the payout." Both follow from the type, so nothing is stored (as F1c
D-c3).

## 7. Sandbox and policy

- A sandbox key proposing either type gets `422 sandbox_type_unsupported` (ADR-014, spec §4.16).
- Default policy (ADR-008): both types `REQUIRE_APPROVAL`. A refund moves the customer's money,
  and `create_product` with `status: publish` puts a product live in a client's store.

## 8. Decisions (approved 18/12/2026, levyrail-ops #4, 7826295765)

- **D-w1: how Levyrail knows the key cannot write (§5).** Approved as proposed: (b), the one
  refused-write probe at connect, written into ADR-011c. Pasted keys are refused.
- **D-w2: does a manual refund (`refunded_payment` false) verify?** Approved as proposed: no, it is
  `mismatch` / `status`. An agency that refunds by bank transfer gets `self_reported` and the reason.
- **D-w3: the two receipt lines of §6.** Approved as proposed.
- **D-w4: both types in the debut?** Approved as proposed; `refund_order` first, then `create_product`.

## 9. Tests (written first)

Pure, over a fake WooCommerce server that records every request (`test/support/fake-woocommerce.ts`,
the #1311 kit when merged), in `packages/connectors-verified` and `packages/money`:

1. Each check of §4 alone: a pass, and each failing case with its exact code and `mismatch` or
   `unknown`.
2. Reads only: the read port's recorded requests are all `GET`, only to the account's host, each
   with `_fields`, and every refund read with `dp=6`.
3. No content: a canary in `name`, `slug`, `reason`, and in the description, refund reason, e-mail
   and billing address the fake would return without `_fields`, is absent from the serialised
   evidence.
4. No credential: the key and secret are absent from the evidence, logs and every error, and never
   in a URL the fake records.
5. Prepare refuses an unknown field, a missing one, and each malformed field (`store` with a
   scheme, port, path, IP literal, upper case or over 200 characters; a slug with `--` or a
   trailing `-`; a bad name, status, order id, currency, reason or account; an amount that is zero,
   over int64 or not a whole minor unit) with its code.
6. Two tenants, two stores: a product id verified for org A's store does not count as reused for
   org B's store with the same id; a `store` of another account is refused at prepare and nothing
   is sent; an org with two stores reads each action's own store only.
7. Time (the window of §4): an object more than 2 seconds before the token, after the correction by
   `Date − sent_at` and with the read's latency added back → `object_older_than_token`; one within
   ±2 seconds → `same_second_as_token`; one later passes. A slow read (for example `Date` written
   3 seconds after `sent_at`) of an object made just before the token on the store's clock does not
   pass (the correction from the arrival would let it); a slow read (latency 4 seconds) of a refund
   made 1 second after the token is `same_second_as_token`, never `object_older_than_token`. A store whose `Date` runs 3 seconds ahead and whose object is 1 second before
   the token on its own clock is **not** a pass (the correction shows it older); a
   `date_created_gmt` with an offset or none → `malformed`; the local `date_created` is ignored even
   when it would pass; a `Date` header 6 seconds off, missing or unreadable → `clock_skew`; a
   corrected object time later than `fetched_at + 2 s` → `clock_skew`.
8. Money: `"10.00"`, `"10"` and `"10.000000"` are 10 000 000 micros; `"10.0000001"`, `"1e1"`,
   `"-10.00"`, `" 10"` and a 26-character string are `malformed`; a fake that rounds to the store's
   0 decimals when `dp` is missing shows the read sends `dp=6` (a refund of 10.49 never passes an
   approved 10.00); another currency → `currency`.
9. Matching: a reported refund of another order → `reported_not_in_payment`; no id and two refunds
   after the token with the approved amount → `ambiguous`; a gateway refund and a manual refund of
   the same amount → `ambiguous`; two candidates whose times the clock cannot order (a tie, or one
   inside the window) → `ambiguous`; a wrong currency → `currency` even when no candidate matches
   (currency is judged first); a refund id of `"012"`, `"abc"` or 21 digits → `malformed`, never
   part of a key; `X-WP-TotalPages: 2` → `list_truncated`;
   `refunded_payment: false` → `status`; two drafts with one slug → `ambiguous`; the same product id
   with another `date_created_gmt` → `object_reused`.
10. Bad answers: malformed body, oversized body, time-out, 5xx each give `unknown` with their code;
    a `403` from a firewall (HTML or another JSON code) → `read_failed`; a `401` with
    `woocommerce_rest_authentication_error` → `no_credential`; retries stay within their bound.
11. Revoked: a revoked account sends no read and is `no_credential`; an account revoked while a
    read is pending stores nothing for it.

Connect routes (`apps/api`, PGlite, two orgs, two stores):

12. `start` needs a session with CSRF and takes the org from it; a body naming another org is
    ignored; a host that resolves to a private address, an `http:` URL, an IP literal, Levyrail's
    own host and a redirecting `/wp-json/` are refused, and nothing else is sent to them.
13. Callback: an unknown, used or expired state stores nothing and makes no outbound call;
    `key_permissions` `write` or `read_write` stores nothing; a body over 4 KiB is refused; two
    concurrent callbacks with one state store one pending key; a replayed callback stores nothing.
14. Return: no cookie, another cookie, a revoked session, a user removed from the org, a locked org,
    or an expired flow → nothing live and the pending key deleted; a key whose D-w1 probe answers
    `404` (it can write) → nothing stored (`key_can_write`); the key check and the probe go to the
    flow's host only, never a host from the callback body; a flow of org A cannot make an account
    for org B.
15. The read port: a host that resolves to a private address at read time sends nothing and the key
    never leaves; the port cannot send any method but `GET` (the probe lives in the connect route
    only).

Worker, on PostgreSQL (C1): the read stores evidence for org A only, and org B's action naming the
same store host and product id is judged on its own.

## 10. Runbook for the maintainer

`docs/runbook/woocommerce.md`, in English, numbered step by step, in the PR of template §4 step 11: a **public HTTPS**
test store (a staging site or a tunnel to a local WordPress; a local `http://` or private-address
store cannot connect, §5), turning pretty permalinks on, the connect button and the WooCommerce
screen it opens ("Approve"), a test product and a test refund with a test gateway, what the receipt
then says, deleting a key left behind by a failed connect, and revoking. Screens not seen by the
author are marked so.

## 11. Audit row

For `docs/lev-001/test-matrix.md`, "Wave 2 connectors" (who places it: asked on levyrail-ops #1):

| Area        | Test evidence or interface                                                                                    | Remaining coverage                                                       | Audit risk                                                                       |
| ----------- | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | -------------------------------------------------------------------------------- |
| WooCommerce | `docs/connectors/woocommerce.md`; `packages/connectors-verified/test/woocommerce-*.test.ts`; C1's worker test | Live-store check of the "to check" items; the D-w1 probe on a real store | High: self-hosted host (SSRF, clock, plugins); key permission proven at connect. |
