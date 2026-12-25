# ADR-037 — A public receipt for an action verified by a connector read

- Status: **Accepted** on 23/12/2026 by the maintainer (levyrail-ops #4, 8000621683): §3, §4 and
  the sentences of §2 as proposed; §7 point 4 changed to "live at the read" (§2). Proposed the same
  day (7998198149).
- Amended by ADR-032 §3.6a (25/12/2026): the count and withdrawal of §2 include public verification pages on the account.
- Date: 2026-12-23
- Ticket: 28/12 list, the connector proof page (levyrail-ops #4, 7998198149) · hard rules 2, 6, 8
  and 10
- Amends, once accepted: ADR-018 §7, receipt-standard §5.1 and api-spec §6.6d (a new `unsigned_reason`, `host_private`,
  §4), ADR-005 §2.11 (the clarification of 10/12: "an action verified only by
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
So no connector action (Notion, Slack, Discord, Teams, Shopify, WooCommerce, Webflow,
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
- **(b)** at least one passed `connector_read` check whose **reading account** is all of:
  - an account of the action's own org (rule 2);
  - live **at the time of the read**: `created_at <= checked_at`, and not revoked before it
    (accounts are never deleted, only revoked).

**The reading account.** Today no row records which account made a read: the worker picks the live
account of the org for the provider (and the host, for Shopify, WooCommerce, Search Console,
Discord and Teams) at read time (`connectorSecretFor`, `apps/worker/src/verify/connector-read.ts`).
The live indexes `connector_accounts_live_unique` and `connector_accounts_live_site_unique` allow
at most one such account at a time. So:

- **From now on (C1):** a new nullable column, `verification_results.connector_account_id`, is set
  by the worker on every `connector_read` row it writes. It is a same-org reference, with a trigger
  check as every parent reference has (rule 2) and a two-tenant test. This is the one schema change
  of this ADR.
- **A row written before the column** is matched by derivation: the one account of the action's
  org with that provider (and host) live at `checked_at`. No such account, or more than one, makes
  the row not count (fail closed).
- **A read with no account** (`bluesky.publish_post` reads a public API) never counts under (b).

Each condition is read again at every public read, as today. Withdrawing the publication ends the
page at once with the generic `404`; so does the org's erasure.

**A later revoke or reconnect does not end the page** (maintainer, 8000621683). The page states
what was true at the time of the read, and the reading account was the org's and live then. When
the owner or an `admin` revokes a connector account, the dashboard asks whether to withdraw, as
well, the public links that rest on it: **off by default**, with their number shown. The withdrawal
is the same append-only withdrawal as today, by the same roles, and touches only that org's
publications (C4, 8000736934). A reconnect creates a new account and changes nothing for pages
resting on the old one.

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
  made it." A page without its signature (§4) says instead: "Checked by Levyrail at the source with
  the owner's read-only access. You cannot repeat this check yourself. The signature is held
  privately by the owner." A receipt that is not signed (signing is not on, or not done yet) shows no
  signature clause at all: "Checked by Levyrail at the source with the owner's read-only access.
  You cannot repeat this check yourself." (C8, 8001262127). The page never claims a signature it
  does not have.

Only the owner or an `admin` of the org may publish, as today (ADR-017 §2.2). Nothing else changes:
the append-only `receipt_publications`, a new `public_id` after a withdrawal, the same generic `404`
for every refusal, and `Cache-Control: no-store`.

## 3. Decision: what a connector receipt's public page shows

The page is built by copying an allowlist, never by deleting from the private receipt (ADR-005
§2.11). For an action whose public checks are `connector_read` only, the allowlist is closed:

| Shown                           | Value                                                                                                                                                                                  |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schema`                        | `levyrail.public_receipt.v1`, unchanged                                                                                                                                                |
| `action_id`                     | The action's UUID: random, as today                                                                                                                                                    |
| `type`                          | The action type, e.g. `notion.update_page`                                                                                                                                             |
| `target.host`                   | Only when it is on the closed provider-host list (§4); equal to the signed value                                                                                                       |
| `provider`                      | Derived from `type` (its prefix, `notion.update_page` → `notion`), never from the account; adds nothing (new optional field)                                                           |
| `verification`                  | `status: VERIFIED`, `evidence_level: verified`, and `checks[]` as below                                                                                                                |
| `verification.checks[]`         | `{ "check": "connector_read", "result": "pass", "checked_at" }` for each passed read                                                                                                   |
| `execution`                     | `status: SUCCEEDED` and `closed_at`, when the action finished; no attempts. The SDKs compare both with the signed payload whenever `execution` is shown, so the status is not left out |
| `snapshot.hash`                 | 64 hex, as today                                                                                                                                                                       |
| `signatures`, `unsigned_reason` | As §6.6d, under §4's rule                                                                                                                                                              |
| `anchors`                       | As §6.6e                                                                                                                                                                               |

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
provider's own API host (`api.notion.com`, `slack.com`, `discord.com`, `graph.microsoft.com`,
`api.webflow.com`, `searchconsole.googleapis.com`, `api.stripe.com`, `api.mailchimp.com`). Those
hosts say nothing about the owner, and §3 shows them as `target.host` and `provider`. They must be
shown: the SDKs compare the page's `target.host` with the signed one (`packages/sdk-ts/src/receipt/compare.ts`,
`sameHost`), so a page that left it out would read as `payload_mismatch`, as if tampered. The spec's closed list is
written from the adapters, not from this sentence. (`gmail.send_message` has no verification plan,
so it is never `VERIFIED` and never public.)

Two connectors name the owner's own host (a closed provider-host list fails safe on any other): the Shopify types (`shopify.refund_order`,
`shopify.publish_product`, `shopify.unpublish_product`, `shopify.publish_article`,
`shopify.unpublish_article`) name the shop (`<shop>.myshopify.com`), and
`woocommerce.refund_order` and `woocommerce.create_product` name the store. Showing their
signature would show that host, because it is inside the signed bytes. This ADR proposes:

- **A receipt whose `target.host` is not one of the closed list of provider hosts** (a table in the
  spec, tested like `public-host.json`) is publishable, but its page shows **no** `signatures`.
- **`unsigned_reason`** is `host_private`, and the page says: "The signature is not shown because it
  names the shop's address." `host_private` is a new value of the closed `PublicUnsignedReason`
  (§6.6d and `packages/contracts/src/api/auth.ts`, a contract change gated by C4), meaning "signed,
  not shown", unlike the existing values, which say the content shown is newer than what is signed.
  It **always** comes with `signatures: []`, so no verifier ever takes that older-version path. The
  SDKs' public-receipt check answers it as `unsigned`, never `valid`; a shared vector says so. The
  spec PR updates `docs/receipt-standard.md` §5.1 and the SDKs' table of reasons in the same change.
- **`anchors`** are absent too: an anchor's leaf holds the signature (§6.6e).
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
   The published page, fetched as JSON, is `valid` with the TypeScript and Python verifiers against
   the live key set.
2. **Another org:** a check row whose account belongs to another org makes the action not
   publishable, and the page is the generic `404`.
3. **A failed or unknown read:** one failed or `unknown` `connector_read` among passed ones makes
   the action not publishable.
4. **Revoked:** an account revoked after the read leaves the page as it was. An account revoked
   before the read, or created after it, never made it eligible. Revoking with "withdraw the public
   links" withdraws exactly the pages resting on that account, of that org only (two orgs), and
   only for the owner or an `admin`; revoking without it withdraws none.
5. **Erased:** an erased org's page is the generic `404`.
6. **Leakage:** for each connector type, a canary object id, page id, account label, property name
   and value, amount, currency, person's name and e-mail address never appear in the page's bytes,
   **nor in the decoded payload of any `signatures[].jws`** (base64url hides a plain search).
7. **The shop's host:** a `shopify.refund_order` and a `woocommerce.create_product` page have no
   `signatures` and no `anchors`, `unsigned_reason` is `host_private`, and the shop's host is in
   neither the page's bytes nor any decoded payload. A `notion.update_page` page carries its
   signatures, whose decoded `target.host` is `api.notion.com`.
8. **The reading account:** a row with `connector_account_id` of another org is refused by the
   trigger; a row without it counts only when exactly one account of that provider (and host, for
   the per-site providers) was live at `checked_at`, with a case of two live shops in one org (C4,
   8001207618); revoke then reconnect leaves the old page as it was; a Teams or Discord account
   bound to another tenant is a different account.
9. **Unchanged:** a WordPress receipt's page is byte for byte as before, and a sandbox action is
   still `409 sandbox_receipt_not_public`.

## 7. Maintainer decisions (8000621683)

1. **The public field list of §3:** approved as written, `target.host` on the closed provider list
   included.
2. **The shop's host (§4):** approved: publishable without the signature, `host_private`.
3. **The page's sentences of §2:** approved.
4. **Revoke:** the reading account is the org's and live at the time of the read; a later revoke or
   reconnect does not end the page. Revoking asks whether to withdraw the links that rest on the
   account, off by default (§2).
