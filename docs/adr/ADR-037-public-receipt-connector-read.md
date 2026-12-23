# ADR-037 — A public receipt for an action verified by a connector read

- Status: **Proposed** on 23/12/2026; needs maintainer approval. §7 lists the points that need a
  maintainer decision. The public field list (§3) goes back to the maintainer for approval by
  24/12 12:00 (levyrail-ops #4, 7998198149).
- Date: 2026-12-23
- Ticket: 28/12 list, the connector proof page (levyrail-ops #4, 7998198149) · hard rules 2, 6, 8
  and 10
- Amends, once accepted: ADR-005 §2.11 (the clarification of 10/12: "an action verified only by
  `connector_read` evidence is `not_publishable` until a later ADR says otherwise") and api-spec
  §6.6 (eligibility, and the projection of a connector action). ADR-032 §9 point 5 (a public page
  for a verification) stays open: §5 says why.
- Owner of what follows:
  - **C3:** this ADR, the spec, the contract and `PublicReceiptV1`;
  - **C1:** the migration that replaces `receipt_publishable` (0097 is merged and never edited);
  - **C2:** the route, where its answer changes;
  - **C5/C8:** the page and its sentence;
  - **C10:** the attack cases of §6.
- Gates: C9 for this ADR; C4 for the migration, the contract and the route (core).

## 1. Context

The first real `VERIFIED` action (a `notion.update_page`, levyrail-ops #4, 7998105041) was refused
with `409 not_publishable`. That is the rule as written: `receipt_publishable` (0097) needs at
least one passed check with `address_class = 'public'`, and a `connector_read` row has no address.
So no connector action (Notion, Slack, Discord, Teams, Gmail, Shopify, WooCommerce, Webflow,
Search Console…) can have a proof page, a QR code or a client link. Only a WordPress post and an
`http_check` can.

**Why 0097 left it out.** Two reasons, both in ADR-005 §2.11:

1. **A public address can be checked by anyone.** A reader of a WordPress receipt can open the
   public URL and see the post. The public check is evidence the reader can repeat without trusting
   Levyrail.
2. **Nothing to show.** The generic projection shows the target's public host and each passing
   public check. A connector read has no address to show, so the page would have been empty.

A `connector_read` cannot be repeated by a reader: it uses the owner's private, read-only access.
So publishing it needs a different protection, not a weaker version of the same one.

## 2. Decision: eligibility

An action is publishable when **every** gate of ADR-005 §2.11 still holds:

- execution `SUCCEEDED`;
- verification `VERIFIED` with `evidence_level = verified`;
- not a sandbox action;
- the org's content not erased;
- every check the latest verification cites passed, and is a check of this action;
- no `dev_allowed` row;
- a `cms_post` still needs a passing `rest_readback` and a passing `public_url`.

The one change is in the "at least one" gate. Today it needs at least one passed check with
`address_class = 'public'`. It now needs **one of**:

- **(a)** at least one passed check with `address_class = 'public'` (unchanged); or
- **(b)** at least one passed `connector_read` check whose connector account is all of:
  - of the action's own org (it is the action's `connector_account_id`, rule 2);
  - not revoked or deleted **now**;
  - not revoked or deleted **at the time of the read**.

Each condition is read again at every public read, as today. Revoking or deleting the connector
account, or withdrawing the publication, ends the page at once with the generic `404`.

**What replaces the public-address protection.** The reader cannot repeat the check, so the page
rests on what the reader can check without trusting Levyrail's word, and says what it cannot:

- **The signature.** The receipt is signed (ADR-018), and anyone can check it offline with the
  published keys (`/.well-known/levyrail-receipt-keys.json`). Where §3 cannot show it, §4 says what
  happens.
- **The anchor.** Where the day's tree is anchored (ADR-023), the signature's place in it shows the
  receipt existed at that time and was not changed after.
- **The read is independent of the agent (rule 6).** Levyrail reads with the owner's own read-only
  credential. It never reads with the agent's key, and never takes the agent's word or an HTTP 200
  from the executor.
- **The page states the limit in one fixed sentence:** "Checked by Levyrail at the source with the
  owner's read-only access. You cannot repeat this check yourself; the signature shows Levyrail
  made it."

Only the owner or an `admin` of the org may publish, as today (ADR-017 §2.2). Nothing else changes:
the append-only `receipt_publications`, a new `public_id` after a withdrawal, the same generic `404`
for every refusal, and `Cache-Control: no-store`.

## 3. Decision: what a connector receipt's public page shows

The page is built by copying an allowlist, never by deleting from the private receipt (ADR-005
§2.11). For an action whose public checks are `connector_read` only, the allowlist is closed:

| Shown                           | Value                                                                                  |
| ------------------------------- | -------------------------------------------------------------------------------------- |
| `schema`                        | `levyrail.public_receipt.v1`, unchanged                                                |
| `action_id`                     | The action's UUID: random, as today                                                    |
| `type`                          | The action type, e.g. `notion.update_page`                                             |
| `provider`                      | The provider's name from the type's registry entry, e.g. `notion` (new optional field) |
| `verification`                  | `status: VERIFIED`, `evidence_level: verified`, and `checks[]` as below                |
| `verification.checks[]`         | `{ "check": "connector_read", "result": "pass", "checked_at" }` for each passed read   |
| `execution.closed_at`           | When the action finished (new optional field, generic)                                 |
| `snapshot.hash`                 | 64 hex, as today                                                                       |
| `signatures`, `unsigned_reason` | As §6.6d, under §4's rule                                                              |
| `anchors`                       | As §6.6e                                                                               |

**Never shown**, whatever the owner chooses in this ADR:

- object ids and page ids;
- the connector account and its label;
- property names and values, titles and bodies;
- amounts and currencies;
- people: names, e-mail addresses, user ids;
- `target.url`;
- tenant, user, agent and key ids, payload, cost, policy and credentials (as today).

A field the owner may choose to show later is its own opt-in, off by default, and needs its own
ADR line. None is proposed here.

**`snapshot.hash` and guessing.** The hash covers the whole snapshot: the object id, every value
and the schema. It tells a reader nothing unless they already hold every one of those, and then it
only confirms them. It is shown today for every public receipt and is inside the signed payload,
so hiding it would hide the signature. This is the same weighing as ADR-032 §3.6. The difference
is that a single short id is not enough to recover the snapshot.

## 4. Decision: a host that names the owner

`target.host` is inside the signed payload (ADR-018 §2). Most connector adapters name the
provider's own API host (`api.notion.com`, `discord.com`, `graph.microsoft.com`,
`gmail.googleapis.com`, `api.webflow.com`, `searchconsole.googleapis.com`). Those hosts say nothing
about the owner, and §3 shows them only as `provider`.

Two connectors name the owner's own host: the Shopify types (`shopify.refund_order`,
`shopify.publish_product`, `shopify.unpublish_product`, `shopify.publish_article`,
`shopify.unpublish_article`) name the shop (`<shop>.myshopify.com`), and
`woocommerce.refund_order` names the store. Showing their
signature would show that host, because it is inside the signed bytes. This ADR proposes:

- **A receipt whose `target.host` is not one of the closed list of provider hosts** (a table in the
  spec, tested like `public-host.json`) is publishable, but its page shows **no** `signatures`.
- **`unsigned_reason`** is `host_private`, and the page says: "The signature is not shown because it
  names the shop's address."
- **The receipt stays signed in the private view.** The owner can show it to a client directly.
- **A later ADR** may add an opt-in "show the shop's address" that brings the signature back.

§7 point 2 asks whether that is acceptable, or whether such receipts should wait for that ADR.

## 5. ADR-032 verifications

Not in this ADR. A verification's signed payload holds `object_sha256`, a plain sha256 of the
object id, and a short id can be recovered from it by trying ids (ADR-032 §3.6). Its page would
also need its own publications table, because `receipt_publications` points at `actions` (C1,
7998250153). A verification stays private until ADR-032 §9 point 5 is decided. The proposal for
that decision is a payload where the object's hash is keyed, as `expected_sha256` already is.

## 6. Tests

C1's migration and C2's route are red before and green after on each:

1. **The first case:** a `notion.update_page` with one passed `connector_read` of its org's live
   account is publishable, and its page shows exactly the fields of §3, in two orgs and two sites.
2. **Another org:** a check row whose account belongs to another org makes the action not
   publishable, and the page is the generic `404`.
3. **A failed or unknown read:** one failed or `unknown` `connector_read` among passed ones makes
   the action not publishable.
4. **Revoked:** an account revoked after the publication turns the page into the generic `404` at
   the next read. An account revoked before the read never made it eligible.
5. **Erased:** an erased org's page is the generic `404`.
6. **Leakage:** for each connector type, a canary object id, page id, account label, property name
   and value, amount, currency, person's name and e-mail address never appear in the page's bytes.
7. **The shop's host:** a `shopify.refund_order` page has no `signatures`, `unsigned_reason` is
   `host_private`, and the shop's host is not in the page's bytes. A `notion.update_page` page
   carries its signatures.
8. **Unchanged:** a WordPress receipt's page is byte for byte as before, and a sandbox action is
   still `409 sandbox_receipt_not_public`.

## 7. Points for a maintainer decision

1. **The public field list of §3** (requested by 24/12 12:00).
2. **The shop's host (§4):** publish without the signature (proposed), or keep these receipts
   private until an opt-in ADR.
3. **The page's sentence of §2**, word for word.
