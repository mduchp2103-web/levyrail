# Debut feature 1c: verified content writes in Notion and Shopify (create a page; publish a product or an article)

- Status: **Draft**, for agreement (hard rule 8). No code before the founder's decisions of §7.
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
reason `mismatch`); no usable answer is `unknown`, never a pass and never a fail.

1. **Found, once.** Notion: the agent reported a page id (none: `unknown` / `no_reported_id`); a
   `404` (deleted, or not shared with Levyrail's integration) is `unknown` / `item_not_found`.
   Shopify: the read by handle returns exactly one object; none is `unknown` / `item_not_found`,
   two are `unknown` / `ambiguous`.
2. **Belongs to the payload.** Notion: the page's parent is the payload's (`wrong_parent`). Shopify
   article: its `blog_id` is the payload's (`wrong_parent`); the handle is the payload's.
3. **Made or changed for this action.** Notion: `created_time` (rounded to the minute by Notion) is
   at or after the token's minute, as F1 §4a.4 (`object_older_than_token`); an edit does not count:
   this type creates. Shopify: `updated_at` after the token **by the second**; the same second is
   `unknown` / `same_second_as_token`, as F1 §4a.1.
4. **What was approved.** The title equals the payload's exactly (`title`); Notion properties as F1
   §4a.4 (`properties`); not archived or in the trash (`status`).
5. **Live.** Shopify product: `status` is `active` (else `mismatch` / `status`) and `published_at`
   is set; a null `published_at` is `unknown` / `not_published` (it may be published a moment
   later, as Webflow in F1b). Article: `published_at` set, else `unknown` / `not_published`.
6. **Used once.** The evidence key is `(org_id, provider, object_id)` with
   `object_id = "<id>@<created_time or updated_at>"` (F1 §4a.5): one write verifies one action;
   another action naming it is `mismatch` / `object_reused`.
7. **A broken answer.** A field missing or of the wrong type, a time that is not RFC 3339, an id of
   the wrong form: `unknown` / `malformed`. The port's own failures (time-out, 429, 5xx, `401`,
   cut answer) keep their codes (F1 §4).

The evidence holds the provider, the object id, its time, its status and a count of the fields
checked: **never** a title, a property value or a handle (customer content, F1 §4a.5).

## 5. The credential and its scope

- Notion: the same read-only internal integration as F1 (`GET /v1/users/me`, the "read content"
  tick). The person must share the parent page or database with it; otherwise every read is
  `item_not_found`, and the dashboard says so beside the type.
- Shopify: F1 stores a custom-app token with **only `read_orders`** and refuses any other scope
  (F1 §5b). These types need `read_products` and `read_content`. **D-c1** decides. Proposed:
  allow any subset of `read_orders`, `read_products`, `read_content` (still no `write_` scope, still
  refused otherwise), and a type whose scope the account lacks ends `unknown` / `scope_missing` at
  the read, never a pass. That changes F1 §5b's check (C1's code) and the account's shown scopes.

## 6. What the receipt says

Provider `notion` or `shopify`, check `connector_read`, the evidence of §4, and the line "The body of
the page or article was not checked: only its title, place and state." (closed text, in the receipt
JSON's `notes`). No new receipt field: the four F1b optional fields stay Search Console's.

## 7. Founder decisions (open)

- **D-c1.** Widen a Shopify account to `read_products` and `read_content` as §5? (No means Shopify
  content stays `http.request`.)
- **D-c2.** Are these three types in the debut, or after? (The adapters are pure and can wait
  behind the type list; the worker wiring is C1's.)
- **D-c3.** The body unchecked (§1): acceptable, stated in the receipt, or should the page body be
  hashed as plain text (more reads, a fragile match)? Proposed: unchecked.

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
   `shop` of another account is refused at prepare.
