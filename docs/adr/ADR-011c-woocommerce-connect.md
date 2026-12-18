# ADR-011c — WooCommerce connect: a store-called key hand-off, one account per store, a refused-write probe

- Status: **Accepted** on 18/12/2026: the decisions D-w1 to D-w4 of §4 were approved as proposed
  (levyrail-ops #4, 7826295765). C4 gates this ADR, the worker read, the migration and the connect
  routes, as they concern a credential; C9 gates the docs, the receipt contract and the adapters.
- Date: 2026-12-17
- Ticket: connector set B, WooCommerce (`woocommerce.create_product`, `woocommerce.refund_order`).
  Spec: `docs/connectors/woocommerce.md` (its §5 is the detailed decision; this ADR records why).
- Amends: `docs/connectors/TEMPLATE.md` §2 item 1 (the one non-`GET` call, at connect only: D-w1
  (b)) and F1 `docs/debut/f1-connectors-spec.md` §5 (the per-host account rule extends to
  `woocommerce`). Adds, to the receipt, the provider `woocommerce` and the `error` code `clock_skew`.
- Read with: ADR-011 §2.1 to §2.5 (the binding cookie, state, the return checks), ADR-011b §2.5 (one
  account per site), F1 §2a, §4, §4a, §5, §5a, F1c.
- No route, no read and no adapter of this connector before this ADR is accepted (hard rule 8).

## 1. Context

WooCommerce is a WordPress plugin, so a store is a **self-hosted** site whose host is any customer
domain, whose clock is its own and whose plugins can change what its API returns. The facts below
were read from WooCommerce's REST API reference on 17/12/2026 (`woocommerce.github.io`):

- Access is by a **consumer key and secret**, sent as HTTP Basic credentials over HTTPS. A key has
  a permission level (`read`, `write`, `read_write`) and belongs to a WordPress user: if the user is
  deleted the key stops working. When a server drops the `Authorization` header, the docs allow the
  key in the query string.
- An application can have a key generated for it through the **application authentication
  endpoint** `/wc-auth/v1/authorize` with `app_name`, `scope`, `user_id` (the application's own
  value, returned untouched), `return_url` and `callback_url` (HTTPS advised). The store then
  **POSTs the key as JSON to the `callback_url`** (`key_id`, `user_id`, `consumer_key`,
  `consumer_secret`, `key_permissions`) from the store's server, and redirects the person's browser
  to `return_url` with `success` and `user_id`.
- A refund object holds `date_created_gmt`, `amount` (a decimal string) and the read-only
  `refunded_payment` ("if the payment was refunded via the API"); the decimal places returned follow
  the `dp` parameter.
- No endpoint is documented that tells a key's permission level.

## 2. Decision

1. **A store-called callback, not a pasted key.** The connect flow of the spec §5 uses
   `/wc-auth/v1/authorize` with `scope=read`. A key pasted by a person is refused: the person could
   paste a key that writes. Levyrail never asks for a key in a chat or a form.
2. **The callback is sessionless and carries a secret**, which is outside ADR-011's table of
   provider-signed callbacks. It is therefore defended by: a single-use state that Levyrail issued
   (32 random bytes, stored hashed, 10-minute expiry), consumed atomically **before** any outbound
   call; a 4 KiB body cap; a per-IP limit; a closed JSON shape; and **no tenant data taken from the
   body** (hard rule 2): the org, user and host come from the flow row the state names.
   **The state travels to the store and back as `user_id`**, so it sits in the store's authorize
   URL, the person's browser history and the store's access logs. This is accepted: it is
   single-use with a 10-minute expiry; a forged callback still needs a key that authenticates on
   that host (item 5 (i)); and the return is bound to the person's browser by the cookie. A race on
   the state can only burn the flow (a `400` to the real store); it cannot bind a key. The key
   is sealed (F1 §5a.2) into the flow row as **pending** and becomes an account only on the return
   route, bound to the person's browser by the cookie of ADR-011 §2.1 and to a live session, an
   unlocked org and an owner or admin.
3. **One account per store host**, as Search Console has one per site: `host` is the store's host
   name, `store` in the payload selects the account, and an org may connect many stores. The
   existing per-host rule (`PER_CUSTOMER_HOST`, `connector_secret_for`) extends to `woocommerce`.
   There is **no global uniqueness of a host across orgs**, unlike Discord guilds and Teams teams
   (ADR-029, ADR-030): the key is issued by the store itself, after an administrator of that store
   approved it in its own admin screen, so an org holds an account for a store only if someone
   with rights there handed it a key, and two orgs may each hold their own key for one store.
   Each reads only with its own key and sees only its own actions' evidence, so there is no
   binding to squat and no release rule.
4. **Every outbound call is pinned to the store's host** through `packages/bounded-http`: it
   resolves and pins the address, refuses a private or reserved address, Levyrail's own hosts and an
   IP literal, follows no redirect, caps the size, and sends the key only in a Basic header. A host
   that later resolves to a private address ends `unknown` / `read_failed` and the key is not sent.
5. **Proving the key cannot write (D-w1).** Decided: **(b) one refused-write probe at connect**:
   before the key is stored, `DELETE /wp-json/wc/v3/products/0`. A key without write permission is
   refused by WooCommerce's authentication before routing, with `401` and the code
   `woocommerce_rest_authentication_error`. **The proof is a pair**, because that same `401` is also
   what a key that does not authenticate at all gets: (i) the key check
   `GET /wp-json/wc/v3/products?per_page=1&_fields=id` answered `200` on the same pinned address,
   in the same return call, immediately before; and (ii) the `DELETE` answers exactly `401` with
   that code. Only that pair stores the key. Every other answer stores nothing: a `404`/`400`
   (the key can write, `key_can_write`), a `403`, another code, a body that is not JSON, a timeout
   (`key_check_failed`). The code is matched, never the message (WooCommerce messages are
   translated). A key shown to write is deleted from the flow at once, in the same call, never
   probed again, and no part of it is logged. Product id `0` never exists, so even a write key
   changes nothing. This is the **only** non-`GET` call; it lives in the connect route, never in
   the worker's read port, and a test fails if the port can send any other method. Alternative
   **(a)**: the template §2 item 1 exception with its five conditions, storing a key that may write.
6. **Time on a store.** The judge reads only `date_created_gmt`, as UTC. A read whose HTTP `Date`
   header is missing or more than 5 seconds from Levyrail's `sent_at` (when the request was sent)
   ends `unknown` / `clock_skew` (a new code). Otherwise the object time is **corrected by the
   measured offset** `e = Date − sent_at`, giving `t_c`, and compared with the token inside a
   **2-second window** (1 second of `Date` resolution plus the object's whole second). The store
   wrote `Date` between the send and the arrival, so the object's true time lies in
   `[t_c, t_c + rtt]` with `rtt = fetched_at − sent_at`. The whole interval older than the window
   is a mismatch, `t_c` later than the window passes, anything else is `unknown` /
   `same_second_as_token`. A slow read can therefore never make an object pass, and cannot make a
   genuine one a mismatch. This differs from the merged judges, which compare millisecond times
   from one clock. The residual for a store with a true `Date` is 2 seconds, not 5 (a stated limit,
   spec §4); an agent that acts within 2 seconds of its token gets `unknown`.
7. **Money in micros.** Refund amounts are read with `dp=6` and compared as micros with a strict
   parser in `packages/money`; no rounding anywhere (hard rule 1).

## 3. Alternatives rejected

- **A pasted key.** It trusts the person to choose `read`. Rejected (item 1).
- **Trusting `key_permissions` from the callback.** The callback is unauthenticated; whoever holds
  the state could send `read` with a write key. The claim proves nothing.
- **The WordPress Application Passwords route.** It would give Levyrail a user's password-equivalent
  that is not limited to read. Rejected as wider than a WooCommerce read key.
- **No probe.** It would store a key that may write on trust. Kept only as alternative (a) of D-w1.

## 4. Decisions of the maintainer

D-w1 to D-w4 of the spec §8, all **approved as proposed** on 18/12/2026 (levyrail-ops #4, 7826295765):

- **D-w1:** the key is shown not to write by (b), the one refused-write probe at connect (§2 point 5).
  Pasted keys are refused. The probe is the only non-`GET` call, at connect only.
- **D-w2:** a manual refund (`refunded_payment` false) does not verify: it is `mismatch` / `status`.
- **D-w3:** the receipt view carries the two closed lines of the spec §6.
- **D-w4:** both types ship in the debut, `refund_order` first, then `create_product`.

## 5. Consequences

- A store with no pretty permalinks, no HTTPS, or a security plugin that blocks `/wc-auth` or the
  probe cannot connect; the runbook says what to change. A local or private-address store cannot
  connect at all.
- Until the person deletes it in WooCommerce, a key that the probe showed can write exists on their
  store, and Levyrail asked for it; the dashboard says so and how to delete it.
- One probe at connect is a call that is not a `GET`. The risk it takes is bounded (product id `0`
  never exists) and its place is fixed (the connect route).
- A store can lie about its clock and about its API's answers; the receipt names the store so a
  reader knows whose server answered (spec §4, limit (c)).
- For `create_product` the creation time is the store's own and can be set by an administrator or by
  the agent's own write key, so an existing product can be re-dated: the receipt line says so and
  the type is not proof that a product was made for this action (spec §4, §6). A refund has no
  writable date.
- A person with admin rights can create the product or refund by hand with the approved values
  (spec §4, limits (a), (b)); the receipt says what was read, not who did it.
- `docs/audit/scope.md` lists the connector with risk **high**: a self-hosted host (SSRF, clock,
  plugins) and a key whose permission is proved at connect.

## 6. PR order, gates and owners

Gates follow the coordinator's routing (levyrail-ops #1, 7783121718).

1. Spec and this ADR (docs): C4 for the ADR; C9 may give a first pass.
2. The receipt contract: provider `woocommerce`, `clock_skew`, with the API
   projection, the web words and the generated clients that merged guard tests force: C9.
3. `packages/money`: the strict micros parser, with its own tests: C4 (money).
4. The adapters, judges, fake and tests (`packages/connectors-verified`, pure): C9. One PR per type
   (`refund_order` first), each with its own type row (`CONNECTOR_TYPE_PROVIDER`) and the two-line
   edit of `tests/contract/api-receipt-connector.test.ts` under the standing rule 9 OK.
5. The worker read with the allowlist and the host pinning: C4. It edits
   `apps/worker/src/verify/connector-read.ts` (C1's), so C1 confirms on levyrail-ops #1.
6. The `need-migration` issue for C1 (provider, per-host rule, the flow table), then the migration:
   C4.
7. The connect routes (C2's) and `docs/runbook/woocommerce.md`: C4. **A precondition of this PR:**
   a recorded run against a real store, in which a read key gets the `401` with
   `woocommerce_rest_authentication_error` and a write key gets the `404` / invalid-id answer
   (the "to check" of item 5).
