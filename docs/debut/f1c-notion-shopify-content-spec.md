# Debut feature 1c: verified content writes in Notion and Shopify (create a page; publish a product or an article)

- Status: **Accepted** for the pure adapters (founder, 9/12 11:33 Warsaw, #278 7548160521: D-c1 yes,
  D-c2 yes in the debut, D-c3 agreed). The Shopify scope change of §5 still needs the F1 §5b
  amendment agreed by C1 before C1's code (hard rule 8).
- Owner: C3 (adapters in `packages/connectors-verified`, contract, docs). C1: the worker's port
  union and the reads of §4 (`apps/worker`), and the scope change of §5 if D-c1 is yes.
- Builds on F1 (`f1-connectors-spec.md` §2–§4a, §5b) and F1b (`f1b-google-webflow-connectors-spec.md`
  §2–§3, the Webflow `not_published` rule). Same flow, same receipt, same read port.

## 1. What this is

F1 verifies a refund and a Notion page edit. Agencies also let agents **write content**: a new
Notion page from a brief, a Shopify product or a blog article made live. Today Levyrail can approve
those only as `http.request`, which ends `self_reported`. This adds three `delegated` types whose
result Levyrail checks by an independent read with the org's own read-only credential, like F1:

| Type                      | Payload (closed, canonical JSON)                                                                                                                           | Estimate | The read that verifies it                                                                       |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | ----------------------------------------------------------------------------------------------- |
| `notion.create_page`      | `parent` (`{ "page_id" }` or `{ "database_id" }`, UUID), `title` (1–2000 chars), `properties` (optional; the rules of F1 §4a.4, title excluded), `account` | `0`      | `GET /v1/pages/{reported id}`: parent, title, properties, created after the token               |
| `shopify.publish_product` | `shop`, `handle` (1–255, `[a-z0-9-]`), `title` (1–255), `account`                                                                                          | `0`      | `GET /admin/api/<v>/products.json?handle=…`: one product, that title, `active` and published    |
| `shopify.publish_article` | `shop`, `blog_id` (digits), `handle` (as above), `title` (1–255), `account`                                                                                | `0`      | `GET /admin/api/<v>/blogs/{blog_id}/articles.json?handle=…`: one article, that title, published |

- `account` is optional: the org's only live account of that provider if absent (F1 §2). `shop`
  must be the account's shop (F1 §5).
- The page or article **body** is not in the payload and is not checked: it is the customer's
  content, and a hash of rich text would not survive the provider's own formatting. The receipt
  says so (§6). The title is checked because it is what the agent was approved to publish.
- Text fields: no control character but a line break in a Notion title; Shopify titles one line.
  Two spellings of a handle are refused, not folded: the handle is lower case as given.
- The agent writes with **its own** provider token (delegated, F1 §1). Levyrail never writes.

## 2. Estimate and money

Nothing is spent (F1 §2a): the estimate is `0` in the org's budget currency, and no usage row is
written. Hard rule 7 is untouched.

## 3. The flow

The existing routes: propose → policy → approval → execution token → the agent writes → the agent
reports (`POST /v1/actions/{id}/result`, with the created object's id for Notion) → the worker reads
→ receipt. No new route.

## 4. What a read must prove (hard rule 6)

`VERIFIED` only if all of these hold. A failing check is `mismatch` (the end is `self_reported`,
reason `mismatch`); no usable answer is `unknown`, never a pass and never a fail. The provider APIs
are pinned (Notion-Version and the Shopify Admin REST version, the same as F1); the REST Admin API
is legacy for new public apps but serves custom-app tokens (to check before launch).

1. **Found.** Notion: the agent reported a page id (none: `unknown` / `reported_missing`, the F1b
   code); a `404` (deleted, or not shared with Levyrail's integration) is `unknown` /
   `item_not_found`. Shopify: the read by handle returns one object; none is `unknown` /
   `item_not_found`. A handle is unique per shop (and per blog), so two objects can only be a broken
   answer: `unknown` / `malformed`.
2. **Belongs to the payload and the account.** `shop` and `account` are checked at prepare against
   the org's own account (hard rule 2): another org's or another account's shop is refused, and the
   read goes only to the account's own shop. Notion: the page's parent is the payload's
   (`wrong_parent`; to check: a page in a database may name its parent as a `data_source_id` from
   Notion-Version 2025-09-03). Shopify article: its `blog_id` is the payload's (`wrong_parent`);
   a `blog_id` of another shop's blog finds nothing in this shop (`item_not_found`).
3. **Made for this action.**
   - Notion: `created_time` at or after the token's minute (Notion rounds it to the minute; F1
     §4a.4 keeps the same stated one-minute window). An edit does not count: this type creates.
   - Shopify: **`published_at` after the token, by the second** (F1 §4a.1; the same second is
     `unknown` / `same_second_as_token`). `updated_at` is never part of the proof: a person editing
     an object that was already live would move it. An object live before the token is `mismatch` /
     `object_older_than_token`, even with the right title: publishing it again is not proven.
4. **What was approved.** The title equals the payload's exactly, compared as the provider returns
   it (to check: whether either provider trims or normalises a title; if so the comparison uses the
   same rule) (`title`). Notion: the title is the property whose type is `title` (named `title`
   under a page, any name under a database); other properties as F1 §4a.4 (`properties`); not
   `archived` and not `in_trash` (both read; `status`).
5. **Live.** Shopify product: `status` is `active` (else `mismatch` / `status`). `published_at` must
   be set and not later than the read; null or in the future (scheduled) is `unknown` /
   `not_published`, as Webflow in F1b. Article: the same rule on its `published_at`. "Live" means
   published, as the provider records it; it is not a claim about a sales channel or a search
   engine (to check: which publication the product's `published_at` follows).
6. **Used once.** The evidence key is `(org_id, provider, object_id)` (F1 §4a.3) with a value that
   never moves after the write: Notion `<page id>@<created_time>`, Shopify `<id>@<published_at>`.
   Another action naming the same write is `mismatch` / `object_reused`.
   A Shopify object that is not published has no stable key yet, so its `unknown` /
   `not_published` evidence names no `object_id` (null); Notion always names the page.
7. **A broken answer.** A field missing or of the wrong type, a time that is not RFC 3339, an id of
   the wrong form: `unknown` / `malformed`. The port's own failures (time-out, 429, 5xx, `401`,
   cut answer) keep their codes (F1 §4).
   A token time that cannot be read is `unknown` / `invalid_plan`, never a pass (hard rule 6).

`item_not_found`, `not_published`, `reported_missing` and `scope_missing` join the closed codes of
the receipt evidence; the contract, OpenAPI and both SDKs change in the same PR (as F1b §3).

The evidence holds the provider, the object id, its time, its status and a count of the fields
checked: **never** a title, a property value or a handle (customer content, F1 §4a.5).

**Known limits, stated:** (a) Notion: a page that a person created under the same parent in the
same minute, with the same title, and whose id the agent reports, passes; Notion does not say who
created a page through which integration in a form the read can trust. (b) Shopify: a person who
publishes the object by hand after the token, with the approved title, passes in the same way.
Both are the "self-reported id" limit of F1. These types carry no `matched_by` on the evidence: Notion rests on the reported page id, Shopify on the approved `handle`.

## 5. The credential and its scope

- Notion: the same read-only internal integration as F1 (`GET /v1/users/me`, the "read content"
  tick). The person must share the parent page or database with it; otherwise every read is
  `item_not_found`, and the dashboard says so beside the type.
- Shopify: F1 stores a custom-app token with **only `read_orders`** and refuses any other scope
  (F1 §5b). These types need `read_products` and `read_content`. **D-c1: yes.** Decided:
  allow any subset of `read_orders`, `read_products`, `read_content` (still no `write_` scope, still
  refused otherwise), and a type whose scope the account lacks ends `unknown` / `scope_missing` at
  the read, never a pass. That changes F1 §5b's check (C1's code) and what an account means, so it
  needs an F1 amendment (or an ADR) agreed by C1 before code (hard rule 8). To check: that
  `access_scopes.json` names them `read_products` and `read_content`, and that `read_content`
  covers blogs and articles.

## 6. What the receipt says

Provider `notion` or `shopify`, check `connector_read`, and the evidence of §4. No new receipt
field: the four F1b optional fields stay Search Console's. **D-c3:** the receipt view states, for
these three types, the closed line "The body of the page or article was not checked: only its title,
place and state." The line follows from the action type, so nothing is stored for it (the receipt
has no free-text field); showing it is the receipt view's work (C2, `apps/web`).

## 7. Founder decisions (decided 9/12)

- **D-c1: yes.** Widen a Shopify account to `read_products` and `read_content` as §5 (still no
  `write_` scope); a type whose scope the account lacks ends `unknown` / `scope_missing`.
- **D-c2: yes, in the debut.** Are these three types in the debut, or after? (The adapters are pure and can wait
  behind the type list; the worker wiring and the port reads are C1's work, on C1's time.)
- **D-c3: agreed.** The body stays unchecked (§1), stated on the receipt (§6).

## 8. Tests (written first)

Pure, over fakes of the Notion and Shopify servers (`test/support/fake-notion.ts`,
`fake-shopify.ts`), in `packages/connectors-verified`:

1. Each check of §4 alone: a pass, and each failing case giving its exact code and `mismatch` or
   `unknown`.
2. No method of an adapter calls a write: the fake records every request, and only `GET` appears.
3. The evidence holds no title, property value or handle (a canary string in each is absent from
   the serialised evidence).
4. Prepare refuses: an unknown field, a missing one, a bad UUID, handle, shop, `blog_id`, title or
   property (`invalid_payload` codes as F1).
5. Two tenants, two sites: an object id verified for org A does not count as reused for org B; a
   `shop` of another account is refused at prepare, and nothing is sent; org B's `blog_id` read
   with org A's account finds nothing.
6. Shopify: a product live before the token, with the approved handle and title, then edited by a
   person after the token, is not `VERIFIED` (`object_older_than_token`). A scheduled
   `published_at` in the future is `unknown` / `not_published`.
7. Notion: a page under a database whose title property is named `Name` passes; a page in the trash
   is `status`.
