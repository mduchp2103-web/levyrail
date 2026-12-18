# WooCommerce verifier: live checks on a test store (ADR-011c)

For the maintainer. Done once, before the connect routes are merged (ADR-011c §6 item 7; spec
`docs/connectors/woocommerce.md` §5 and §10). Several facts of the spec are marked "to check"
because they were read from WooCommerce's documentation and not seen on a store. This runbook
turns each into one small answer you paste on the tracker.

Rules for every step: **never paste a key, a secret, a token or the host name of your store.** The
keys of section 2 go into a file on your own computer and are deleted in section 6. Screens that the
author of this page has not seen are marked _(not seen)_: if one differs, say so on the tracker.

Needs: a **public HTTPS** WordPress site with WooCommerce, used only for testing (a staging site, or
a tunnel to a local one). A local `http://` store or one on a private address cannot connect (spec
§5). Pretty permalinks must be on; if they are not, `/wp-json/` does not answer and the connect
fails with `rest_unavailable`.

## 1. Prepare the store

1. **Settings** → **Permalinks** → choose **Post name** → **Save** _(not seen)_.
2. Open `https://<your store>/wp-json/` in a browser. It must be JSON and list `wc/v3` under
   `namespaces`. If it is not JSON, stop: this is the `rest_unavailable` case.
3. Make one **test product** (any name) and one **test order** that you pay with a gateway that
   supports refunds **and is in test (sandbox) mode** (for example Stripe or WooPayments in test
   mode). Cash on delivery has no refund through the gateway, so the gateway case cannot be seen
   with it. A refund through a gateway that is not in test mode moves real money and cannot be
   undone. Mark the order **Completed**. Note the order's **id**, the number in the address bar
   (`post=` or `id=`), which can differ from the order number a plugin shows.
4. In the order, make a refund of a small amount **through the gateway** (the refund button that
   names the gateway) and a second one **manually**. Note both amounts. If your test gateway has no
   refund support, write that on the tracker: it changes what can be checked.

## 2. Make the test keys and users

First make two more users (**Users** → **Add New**) _(not seen)_: one with the role **Shop manager**
and one with the role **Customer**. Then make **five keys** in **WooCommerce** → **Settings** →
**Advanced** → **REST API** → **Add key** _(not seen)_, one after the other:

1. Description `levyrail read check`, user: yours, permissions **Read**.
2. Description `levyrail write check`, user: yours, permissions **Read/Write**.
3. Description `levyrail revoked check`, user: yours, permissions **Read/Write**; kept only for
   step 3.7 (it is revoked there).
4. Description `levyrail manager check`, user: the Shop manager, permissions **Read/Write**; used in
   step 3.5.
5. Description `levyrail customer check`, user: the Customer, permissions **Read/Write**; used in
   step 3.8.

Each key shows a **Consumer key** (`ck_…`) and **Consumer secret** (`cs_…`) once. Put each pair in a
file only you can read, as a `curl` config (`chmod 600`), for example `read.curl`:

```
user = "ck_xxxxxxxx:cs_xxxxxxxx"
```

and the same for `write.curl`, `revoked.curl`, `manager.curl` and `customer.curl`. Every command
below reads a key with `-K <file>`, so no key lands in your shell history. `<store>` is your host,
typed by you.

## 3. The answers the receipt depends on

Run each; paste only what is asked.

The headers that `-D -` prints can contain your host name (for example `Link:`): paste only the
lines named here.

1. **`dp` is honoured** (spec §2, §3). With the read key, three times:
   `curl -sS -K read.curl -D - "https://<store>/wp-json/wc/v3/orders/<order>/refunds?dp=6&_fields=id,amount,refunded_payment,date_created_gmt"`
   then the same with `dp=0`, then the same **without** `dp`.
   Paste: for each refund, the field names, `amount` exactly as shown for each of the three runs,
   `refunded_payment`, the `HTTP/…` status line, and the `date_created_gmt` shape (is there a `Z`
   or an offset?). If `dp=6` does not give six decimals, say so. If the store's own price decimals
   apply (spec §2), the three runs show it.
2. **The `Date` header.** From the first run (`-D -` prints the headers): paste the `Date` line and
   `X-WP-TotalPages`. Also paste your computer's `date -u` taken at the same moment, so the offset
   is visible.
3. **A missing order.**
   `curl -sS -K read.curl -w '\n%{http_code}\n' "https://<store>/wp-json/wc/v3/orders/999999999/refunds"`
   Paste the HTTP status and the JSON `code` only (the spec expects `404` and
   `woocommerce_rest_shop_order_invalid_id`).
4. **A variation is not returned by a slug search.** If the test store has a variable product with
   variations:
   `curl -sS -K read.curl -w '\n%{http_code}\n' "https://<store>/wp-json/wc/v3/products?slug=<a variation's slug>&status=any&_fields=id,slug,type"`
   Paste the status and whether the list is empty. If the store has no variable product, say so.
5. **The name a store keeps.** WordPress changes some names only for a user who lacks the
   `unfiltered_html` right (a Shop manager; an Administrator on a single site normally has it), so
   run this twice, once with `write.curl` and once with `manager.curl`, and say which user role and
   whether the site is a multisite. Create a **draft** product named exactly
   `  Salt & Pepper <b>x</b>  ` (two spaces at each end):
   `curl -sS -K <file> -X POST -H "Content-Type: application/json" -d '{"name":"  Salt & Pepper <b>x</b>  ","type":"simple","status":"draft"}' "https://<store>/wp-json/wc/v3/products?_fields=id,name,slug,status"`
   Paste the `name` as returned, for each run. Afterwards move both products to the trash and then
   delete them permanently (**Products** → **Trash** → **Delete permanently**). (Spec §4 item 4:
   whether WordPress trims, encodes `&` or strips tags decides whether the name rule can be lifted.)
6. **A refund read through another order.** Make a second test order B (paid and completed as in
   steps 1.3 and 1.4) and refund it by a small amount; note the refund's id `R` (the refund list of
   order B shows it). With the read key, read it through the **first** order A:
   `curl -sS -K read.curl -w '\n%{http_code}\n' "https://<store>/wp-json/wc/v3/orders/<A>/refunds/<R>?_fields=id,parent_id,amount"`
   Paste: the HTTP status, the JSON `code` if it is an error, and, if it is `200`, whether
   `parent_id` is A or B. If the store answers `200` with B's refund, the worker read must compare
   `parent_id` (issue #1700).
7. **A deleted key.** In **REST API**, **Revoke** the key `levyrail revoked check` _(not seen)_ and
   run `curl -sS -K revoked.curl -w '\n%{http_code}\n' "https://<store>/wp-json/wc/v3/orders/<A>/refunds"`.
   Paste the HTTP status and the JSON `code` (the spec expects
   `woocommerce_rest_authentication_error`).
8. **A key whose user may not read.** The same command with `customer.curl`. Paste the status and
   the JSON `code` (the spec expects `403` and `woocommerce_rest_cannot_view`, spec §4).

## 4. The refused-write probe (D-w1)

The connect route proves that a key cannot write by sending one `DELETE` to a product that never
exists, id `0`. Check what each key gets:

0. Read key, **first**, the proof's other half: `curl -sS -K read.curl -w '\n%{http_code}\n' "https://<store>/wp-json/wc/v3/products?per_page=1&_fields=id"`
   Paste the status only; it must be `200`. If it is `401`, the server drops the `Authorization`
   header and this store cannot connect (spec §5); say so and stop.
1. Read key: `curl -sS -K read.curl -X DELETE -w '\n%{http_code}\n' "https://<store>/wp-json/wc/v3/products/0"`
   Paste: the status and the JSON `code` only. The spec expects `401` and
   `woocommerce_rest_authentication_error`.
2. Write key (`write.curl`): the same command. Paste the status and
   the `code`. The spec expects a `404` or `400` with an invalid-id code, and **nothing is
   deleted** (id `0` never exists).

If the read key does not get `401` with that code, the proof of ADR-011c §2 item 5 is wrong: stop
and say so on the tracker.

## 5. After the answers

The answers are recorded in §7 below by a docs PR. The connect routes (C2) and the worker read
(C1) need them: the codes of 3.3, 3.7, 3.8 and 4, the `dp` behaviour of 3.1, the `Date` line of
3.2, the variation answer of 3.4, the name of 3.5 and the refund-through-another-order answer of
3.6. Until then every WooCommerce receipt says what the agent reported.

## 6. Clean up

Delete every key that is left in **REST API** _(not seen)_, delete the `*.curl` files, delete the
two extra users, and delete the test products and the test orders if the store is not a
throw-away.

## 7. Recorded answers

_Not yet recorded._

## 8. When the connect routes exist (for a later edit of this page)

Connecting a store, the screen WooCommerce opens ("Approve this application") and what the
dashboard then shows, deleting a key that a failed connect left behind, and revoking an account are
written here by the PR of the connect routes, with the screens it saw. Two "to check" items of the
spec can be answered only through the connect route and are recorded then: whether the state
survives WooCommerce's sanitising of `user_id` (spec §5, step 1) and whether the store keeps the
key when the connect fails (step 4). No read-only endpoint tells a key's permission (spec §5), so
that is not checked here.
