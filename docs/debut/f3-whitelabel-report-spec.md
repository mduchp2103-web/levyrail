# Debut feature 3: white-label report

Status: **founder decisions recorded (§8, 5 Dec 2026; items 5 and 6: 18 Dec 2026).** Owner: C2
(web, the settings screen, the printable page); the client version's wave-2 changes (§2 items 6
and 7) are C8's. The read behind it is C1's (database) and its route and contract are
C3's. No code before this spec is agreed and not before the staging check of 7 Dec (founder,
#278 7425398621), hard rule 8.

## 1. What this is (decided, §8 item 1)

A person who runs agents for **their own client** (an agency, a freelancer) wants to hand that
client a page that says what the agents did in a month, **under the agency's name, not
Levyrail's** (on the free plan one small footer line names Levyrail, §2 item 6): how many actions, how many a person approved or refused, what ended well, what is
still unknown, and what it cost. The client is not a Levyrail user and has no login.

It is a **report**, not a receipt and not an invoice. It never says "compliant", "audited",
"verified" for something Levyrail did not check, and it keeps the three evidence words of the
receipt (self-reported, observed, verified) exactly as the receipt shows them.

## 2. Content (version 1)

For one org and one calendar month (UTC, chosen from a list of the last 12):

1. **Header:** the agency's display name, optional logo, a title line, the period, the date
   generated.
2. **Totals** (per currency where money is shown): actions proposed; approved by a person; refused
   by a person or by policy; ended `SUCCEEDED`, `FAILED`, `UNKNOWN` (as the ledger says, never
   merged); of those that succeeded, how many have evidence level `verified`, `observed`,
   `self_reported`.
3. **Cost:** for the month: metered, reconciled and still pending cost, per currency, and for
   the current month also the budget's limit, spent, held and available as `GET /v1/budget` gives
   them. (`readBudget` reads the current month only, so a **past** month's cost comes from the
   new report read, defined by C1 over the ledger, not from the Budget screen's read.) **Pending is never shown as 0** and an unknown cost is the word "pending".
   **Two columns of where a cost comes from** (founder 7/12, #278 7485017170 item 6): "checked"
   (the reconciled cost, read from a provider's bill) and "self-reported" (metered from the agent's
   result report, or from a person who settled an UNKNOWN at the hold: Levyrail did not check it),
   beside what Levyrail's gateway measured for a workflow's generation. **x402 payments** are listed
   apart, per network and asset, in the asset's units: version 1 checks no chain (F6 D3), so they
   are in the self-reported column until an on-chain check exists (after the debut). The numbers
   are the route's (api-spec §4.12): the page adds or subtracts nothing.
4. **Table of actions:** time, type, target host or site, agent name, decision, outcome, evidence
   level, cost, and on the client version a "Verify online" column (item 7). The note a person typed to settle an UNKNOWN is **not** printed (it may hold
   personal data); the word "settled by the customer, self-reported" is.
5. **Legend:** one fixed paragraph defining the three evidence words: _verified_ = Levyrail
   checked it with an independent read and stored the evidence; _observed_ = Levyrail saw it
   through a read-only check; _self-reported_ = the customer said so and Levyrail did not check.
   The printed paragraph says this without naming Levyrail ("the outcome was checked with an
   independent read…", "…and it was not checked"). Under the agency's name "verified" must not read as the agency's own audit.
6. **Footer:** the agency's own text (≤ 300 characters, plain text) and a fixed line:
   "Generated from the action records of this account. Not an invoice or a tax document."
   On a **paid plan** there is no Levyrail name or logo anywhere on the page, but the footer states
   the report is generated from system records, so no claim is made about who produced the records.
   On the **free plan** the footer ends with one more fixed line, "Generated with Levyrail", after
   the two above; it is the only place the name appears (not in the header, the logo or the tab
   title). The plan is the org's, as `GET /v1/usage` gives it (`plan`, api-spec §6.5). The page fails
   closed to white-label: a plan it cannot read, or any value other than `free`, shows no line
   (decision of 18 Dec 2026, §8 item 5). `free` is the only plan value today (api-spec §6.5), so
   until paid plans exist every report shows the line.

7. **Verify online, proposed** (ADR-031, needs maintainer approval; the decision of 18 Dec 2026,
   levyrail-ops #4 7843798518 item 2, is that there is a link and a QR): on the
   client version, a row whose action is public (a person published its receipt, and it is still
   eligible) shows a QR and a "Verify online" link to its public receipt page,
   `<app origin>/r/<public_id>`, which opens without a login. Other rows show neither. Which plans
   show it, and so whether item 6's "no Levyrail name … anywhere" admits the link's address, is
   ADR-031 §2.5 (needs maintainer decision; until then the free plan only). One fixed line, above the table: "Links open each
   receipt as it is now; a receipt withdrawn later no longer opens." The report never publishes
   anything, and the report itself has no public link.

Not in version 1: several clients in one report, custom colours beyond one accent, scheduled
e-mail, a signed PDF, a public link **to the report itself** (each published receipt has its own,
item 7).

## 3. Branding settings

One row per org: `display_name` (1–80 chars), `logo_url` (https only, ≤ 500 chars, shown in an
`<img>` that the page never fetches on the server), `accent_color` (`#rrggbb`), `footer_text`.
Free text goes through the same checks as other customer text (NFC, no controls except LF, no
bidi override or isolate, no tag characters; api-spec §4.7). Changing it needs a **session**, human,
scope `policies:write`, with CSRF, not an agent key; every change appends an event. Storage is a **migration**
(C1): C2 asks with a `need-migration` issue holding the exact columns once this spec is agreed.

## 4. Where the numbers come from

`GET /v1/actions` (§4.8, list) is **still `planned`**, so the report does not wait for it. Version 1
needs one new read, `GET /v1/report?month=YYYY-MM`, which returns §2.2, §2.3 and the rows of §2.4
already counted by the database in **one snapshot** (the `withOrgSnapshot` helper of
`packages/db/src/tenancy.ts`, which is what the REPEATABLE READ reads use), so the page never adds
numbers itself. A new route is an API change: it needs an amendment of `docs/api-spec-v1.md` and its
contract, by C3, before code (hard rule 8). **A number the page computes in JavaScript
is a bug** (hard rule 1: amounts are `bigint` strings, and counts come from the server). The
contract of the route is C3's; the read is C1's. Until it exists the screen is built on the fake.
The page also reads the org's `plan` from `GET /v1/usage` (api-spec §6.5), only to decide the free
plan's footer line (§2 item 6); a failed read is the white-label page.

## 5. Delivery

A web page `/reports` (month picker, the branding form, a preview) and a **print stylesheet**: the
person uses the browser's "Save as PDF" or "Print". Nothing is stored server-side besides the
branding row; the report is regenerated on each visit (no stale numbers, nothing to delete for
LEV-010). The page works at phone width, reads in light and dark, and has no script that loads
anything from another origin (the logo is the one `<img>`).

## 6. Tests (written first)

Web (jsdom, fake API with two orgs, two logos): the preview shows org A's name and numbers and
nothing of org B; "pending" for an unknown cost; the three evidence words stay distinct; the
word "verified" never appears for a self-reported success; the settle note is not printed; a
`logo_url` that is not https is refused before sending; the footer's text is escaped (a `<script>`
in it prints as text); changing the month while a response is late shows the new month only;
the "Verify online" cases of ADR-031 §4;
plan `free` shows "Generated with Levyrail" exactly once, last in the footer, and not in the header
or the tab title; a paid or unknown plan value, a failed `GET /v1/usage` or no plan read shows no
"Levyrail" anywhere on the page.
API/DB (C1, C3): a tenant reads its own month only; an agent key cannot write the branding;
the totals equal the receipts (a property test over a seeded ledger).

## 7. Open points for other owners

- C1: the `GET /v1/report` read and the branding table (one migration, RLS, two-tenant test).
- C3: contract and OpenAPI of the route; the list of §4.8 is a prerequisite only for a table that
  pages, not for this report (the report read returns its own rows, capped at 500 with a visible
  "more rows exist" line).

## 8. Founder decisions (#278 comment 7434341657, 5 Dec 2026, 08:42 Warsaw; item 5: 18 Dec 2026)

1. **Meaning: yes.** A page an agency shows its own client, with the agency's name.
2. **Branding: enough.** Name, logo, one colour and a footer text.
3. **Delivery: enough.** The browser's "Save as PDF" (print stylesheet), as §5 says. (E-mail and a
   share link stay out of version 1, §2.)
4. **One org per report: fine.**
5. **Branding by plan (levyrail-ops #4 7843798518 item 1, 18 Dec 2026).** The free plan shows a
   small "Generated with Levyrail" line in the footer; paid plans stay fully white-label (only the
   org's own name and logo). §2 item 6 says where the line goes and that the page fails closed to
   white-label. This changes the page only: no API, contract or receipt meaning changes.
6. **Verify online before the debut** (levyrail-ops #4 7843798518 item 2, 18 Dec 2026): §2 item 7;
   how it works is ADR-031, proposed until the maintainer accepts it. It adds `public_id` to the rows of `GET /v1/report`; the client version's page and
   QR are C8's.

Nothing else in §2 to §6 changes beyond items 5 and 6. Next steps, in order: C1 and C3 agree to §7 (read, branding
table, contract, api-spec amendment); then the tests of §6 first; code only after the staging
check of 7 Dec. Cut-off for starting: 10 Jan 2027 (#278 7434341810); later means after the
debut.
