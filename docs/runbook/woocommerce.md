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

## 8. Connecting a store, and what to do when it does not finish

The connect routes (spec §5, ADR-011c §2) exist behind the switch `LEVYRAIL_WOOCOMMERCE_CONNECT`,
which is `off` by default: the three routes answer 404 until it is `on`. It is turned on by hand
(Render, **Save only**, then **Deploy a specific commit**) after §3 and §4 are recorded in §7, for the
first live connect below, and stays on only if that connect behaves as written and is recorded. The
dashboard's Connectors page, with its sentence for a connect that ends in `oauth_failed` ("If you
were connecting a WooCommerce store, a key named Levyrail may be left in it: revoke it under
WooCommerce → Settings → Advanced → REST API."), is on `main`, so it is in any commit built after it.
Screens that the author of this page has not seen are marked _(not seen)_.

**What a person does.** The dashboard's connectors page (**Connectors** in the menu) asks for the store's address and calls `POST /v1/connectors/woocommerce/start`. Levyrail first checks that the store answers on `https`, that
`/wp-json/` lists `wc/v3` (otherwise the answer is `rest_unavailable`: turn on pretty permalinks and
check that WooCommerce is active) and that the store is not one of Levyrail's own hosts or a private
address. The browser then opens the store's own page **Approve this application** _(not seen)_, which
names the application "Levyrail", the access "Read" and the user it creates the key for. The person
presses **Approve**. WooCommerce's server then posts the key to Levyrail's callback, and the browser
comes back to the connections page (`/connections?connected=woocommerce` or `/connections?error=<code>`),
which shows the store as connected or one sentence for what went wrong. Only a person who is an **owner or admin** of the org can start; the key is the person's
approval, never a pasted value.

**The first live connect (about 20 minutes, after §3 and §4 are recorded in §7).** You need a store
with WooCommerce on `https`, pretty permalinks on, and a user who may create REST keys. You sign in
to the dashboard as an owner or admin of the org (anyone else is told "Only an owner or an admin can
connect a store.").

1. **Render → `levyrail-api` → Environment:** set `LEVYRAIL_WOOCOMMERCE_CONNECT` to `on`
   (**Save only**), then **Manual Deploy → Deploy a specific commit**: the commit now deployed or a
   later one that has the Connectors page, never an older one. Wait until `/ready` answers `ready`,
   then read the start-up log: a line starting "woocommerce connect off" means the routes are not
   usable. "…sign-in is off" gives 404 and "…no connector key" gives 503 on start; the dashboard says
   "Connecting a store is not available yet." for both. The API needs sign-in and
   `LEVYRAIL_CONNECTOR_SECRET_KEY`.
2. **Dashboard → Connectors:** type the store's address (`https://shop.example.com`), press
   **Connect store**.
3. **On the store**, the page **Approve this application** opens. Check that it names "Levyrail" and
   the access "Read". **If it shows any other access, do not approve: stop** (a key that can write is
   refused, and the store would keep it). Otherwise press **Approve**. Note what the page says (its
   wording and buttons), with the store user's name and the real host replaced by placeholders: it
   names the user the key is created for.
4. You come back to **Connectors** with "Connected: WooCommerce." and a **Live** row with the store's
   host. If you see "Back from the connection page. The list below shows what is connected." instead,
   check that the list has a **Live** row with the store's host; if it has not, treat it as a failed
   connect. If you see another sentence, that is the answer: follow its advice and the "key that stays
   in the store" steps below.
5. Record the answers of "To check on the first live connect" in §7 through a docs pull request (§5),
   with placeholders and never a key. Item 2 (does the store keep the key when a connect fails) stays
   open until a connect fails; to see it on purpose, start a connect, wait more than ten minutes on
   the store's page, then press **Approve** and look at WooCommerce → Settings → Advanced → REST API.
6. Press **Revoke** on the row (**Confirm: revoke <label>**) and connect again, to see both ways work.
   A revoke on the dashboard deletes only Levyrail's sealed copy: **also revoke that key in the store**
   (the two clicks of "The key that stays in the store"), or the store keeps one orphaned "Levyrail"
   key per connect. Leave the switch `on` only if every step behaved as written; otherwise set it back
   to `off` the same way, and revoke the live account on the dashboard and its key in the store.

**What Levyrail does with the key.** The callback holds the key sealed as a pending secret. It is good for
ten minutes (after that the return finds nothing, and what the return finds expired is burnt). At the return Levyrail takes it once, checks it with one read
(`GET /wp-json/wc/v3/products?per_page=1&_fields=id` must be `200`), then proves that it cannot
write with one `DELETE …/products/0` (§4: it must be `401` with `woocommerce_rest_authentication_error`;
`404`, `400` or any `2xx` means the key can write and it is refused). Only then is the account stored,
sealed for its own id. A failed check ends with `?error=key_can_write` or `?error=key_check_failed`
and **no account**.

**The key that stays in the store.** Levyrail deletes its own sealed copy at every failure, but the
store keeps the key it created, because the store's server created it before Levyrail could check it.
So when a connect ends in any error, or the person never comes back (the sealed pending copy cannot be used after ten minutes and is deleted by the next connect start or the hourly
housekeeping, so it may stay in the database for up to about an hour; spec §9 case 14), a key named "Levyrail" may be left:

1. In the store's admin: **WooCommerce → Settings → Advanced → REST API** _(not seen)_.
2. Find the key whose description starts with "Levyrail" and whose last access is empty or recent.
3. Press **Revoke** (or **Delete**) and confirm.

The same two clicks revoke a connected store's key at its source, after the person has pressed
**Revoke** on the dashboard's connector row (which stops Levyrail from using it).

**Notes.**

- A store whose `/wp-json/` answer begins with a UTF-8 byte order mark is refused as
  `rest_unavailable` (the answer is not valid JSON). The fix is on the store (a plugin or a file that
  prints the mark before the answer).
- Both calls of a connect go to one address that Levyrail resolved once; a store behind a redirect to
  another host is refused (no redirect is followed).
- The callback reaches Levyrail through the dashboard's origin (`/v1/connectors/woocommerce/callback`),
  as the other connect buttons' callbacks do. If the first live connect shows no key arriving, check
  that the origin forwards `POST` with its body to the API.

**To check on the first live connect** (they can be answered only through the route; record each in §7):

1. The state survives WooCommerce's handling of `user_id`: the callback finds the flow. (If the store
   changes the value, the return shows `oauth_failed` and no key arrives.)
2. Whether the store keeps the key when the connect fails, as the paragraph above assumes.
3. That `/wp-json/?_fields=namespaces` is honoured by the store. If it is not, the store's full index
   answer must fit the size cap of the check; otherwise the connect says `rest_unavailable`.
4. The wording and the buttons of the **Approve this application** page, which replace the _(not seen)_
   above.
