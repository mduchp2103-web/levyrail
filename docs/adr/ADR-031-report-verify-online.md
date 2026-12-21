# ADR-031 — "Verify online" on the client report

- Status: **Accepted** on 21/12/2026 (levyrail-ops #4, 7912495352); the maintainer chose §2.5
  (a). Debut, F3.
- Date: 2026-12-18
- Ticket: F3 (white-label report) · hard rules 2, 6, 8 and 16
- Follows:
  - the decision of 18/12/2026 (levyrail-ops #4, 7843798518 item 2): a "Verify online" link and
    QR on the client report before the debut, merged by 28/12;
  - `docs/debut/f3-whitelabel-report-spec.md` (the report; §5: printed or saved as PDF);
  - api-spec §4.12 (`GET /v1/report`) and §6.6 (publication and the public receipt; ADR-005
    §2.11).
- Changes: one field per row of `GET /v1/report`, `public_id`; the **client version** of the report
  (`/report/client`, `ClientReport.tsx`) shows a link and a QR on those rows. The dashboard's own
  report (`/report`) is unchanged. No new route, no new table, no change to the public receipt or
  to who may publish.
- Owners, each PR `core` except the page:
  - C3: this ADR, the spec text and the contract (`ReportRow.public_id`, packages/contracts);
  - C1: the read (`packages/db/src/actions/monthly-report.ts`) and the eligibility it reuses (§2.2);
  - C2: the route and its API tests;
  - C8: the page and the QR, with a dependency that C4 gates (§2.4).
- Agreed before writing (levyrail-ops #4): plan C3 7844352119; C8 7844447469 (the page); C4
  7844780938 (the QR encoder).

## 1. Context

The client report is a page an agency prints, or saves as PDF, for its own client, who has no
Levyrail login (F3 §1, §5). A row of it says that an action happened and how it was checked, but
the client has only the agency's word for it. A public receipt (§6.6) is the independent proof: it
opens without a login, shows only an allowlist, and is re-checked at every read. Before this ADR,
the report could not point at one (F3 §2: "Not in version 1: … a public link").

## 2. Decision

### 2.1 Which rows get a link

A row gets a link only if its action **is public at the report's snapshot**: a person published it
with `POST /v1/actions/{id}/publication` (§6.6), and it is still eligible by the rule that
`GET /public/receipts/{public_id}` applies (§6.6, "Eligible"). The report **never publishes**:
publishing stays a person's choice, made per action, as ADR-005 §2.11 decided. Every other row
(never published, withdrawn, not eligible, or erased content) has no link and no QR, and shows
nothing in their place: no "not public" text, so every row keeps its height. A sandbox action is
not in the report at all (§4.12).

### 2.2 `GET /v1/report`

Each element of `rows` gains `public_id`: the action's public id (pattern
`^[A-Za-z0-9_-]{21}[AQgw]$`, `PublicId` of §6.6) when §2.1 holds, otherwise `null`. It is read in
the report's one snapshot. The rule must be the public read's own, not a copy: C1 reads it through
the same eligibility as `public_receipt_action` (migration 0097), and says on the read's PR whether
that needs a shared SQL function (a migration) so that the two cannot drift. The field is
additive. `GET /v1/report/export` (CSV, ADR-027 §2.7) is unchanged.

**Who sees a public id (a decision of this ADR).** The report is a `viewer` read (§4.12; ADR-017
§2.2). Today no `GET` returns a public id: a person learns it only from
`POST /v1/actions/{id}/publication`, which needs `admin`. With this ADR, every person of the org,
`viewer` included, reads the public ids of the month's public actions. This is accepted. A public
id opens only the public receipt, an allowlisted subset of what that person can already read on
the action page, and it is meant to be given to anyone. Publishing and withdrawing stay `admin`.
The ADR-017 table is unchanged, because the report was already a `viewer` read.

### 2.3 Where a client without a session opens it

- **The report itself stays offline**: printed, or saved as PDF (F3 §5). This version has no
  public link to the report, so there is no new public route, nothing to withdraw, and no second
  kind of public page.
- **Each link and QR opens the public receipt page**, `<app origin>/r/<public_id>`: the same URL
  as "Copy link" on the action page, read without a login. The URL itself carries the public id
  only, with no org, client, month, agent or action id (the receipt it opens shows its `action_id`,
  as every public receipt does).
- That page reads `GET /public/receipts/{public_id}` **live**. A receipt withdrawn, or no longer
  eligible, after the report was printed opens as the generic "not found". The report says so in
  one fixed line, once, above the table: "Links open each receipt as it is now; a receipt
  withdrawn later no longer opens."

### 2.4 The page (C8) and the QR

- A linked row shows a QR in its own narrow column (about 18 mm square in print) with a visible
  "Verify online" link under it; both carry exactly the same URL, on screen and in print (the
  print stylesheet keeps the QR). Many linked rows make the printed table longer, never wider: at
  the report's cap of 500 rows, at most 500 QRs.
- The QR is drawn as SVG in the browser by a **dependency**, not an encoder written here (C4,
  7844780938): a small QR encoder with no runtime dependencies, pinned to an exact version, that
  makes no network call. Its lockfile change follows the merge windows, and C4 gates that PR.
- The QR's only input is the URL `<app origin>/r/<public_id>`, built from the page's own origin and
  a `public_id` that matches the 22-character base64url pattern of §6.6. Any other value gets no
  link and no QR. Nothing else (no image, no font) is fetched from another origin (F3 §5).

### 2.5 Paid plans and white-label: (a), decided 21/12/2026

On a paid plan the report names no one: F3 §2 item 6 says "no Levyrail name or logo anywhere on
the page", and the merged test `apps/web/test/client-report.test.tsx:163` checks that no
`levyrail` appears in the page's HTML, attributes included. A link or QR to
`https://app.levyrail.com/r/<id>` carries the domain in its `href` and in the QR. The page it opens
is Levyrail's ("Verified by Levyrail"), which is the point: the proof is independent of the
agency. Two ways:

- **(a) Same on every plan (chosen).** F3 §2 item 6 gains one exception: the link's `href` and
  the QR may carry the app origin; the visible text never names Levyrail ("Verify online"). The
  test at `:163` then excludes the `href` and the QR's data from its check. That is a merged-test
  edit, so it needs a rule 9 OK.
- **(b) Free plan only.** Paid plans show no link and no QR, so they stay fully white-label, and
  the test is unchanged. A paid client then cannot verify from the report.

The maintainer chose **(a)** on 21/12/2026 (levyrail-ops #4, 7912495352): the link and the QR
are on every plan, and the visible text never names Levyrail. That message is also the rule 9 OK
for the edit of `apps/web/test/client-report.test.tsx:163`, which may leave the `href` and the QR
data out of its check. A verify domain of the agency's own is not in this version.

## 3. Consequences

- A client can check any published row without an account, and sees exactly what a public
  receipt shows, never more (no cost, payload, tenant or agent).
- A printed report can go stale: a link of a receipt withdrawn later stops working. The fixed
  line of §2.3 says so; the report is never re-signed or reissued.
- Most rows have no link until people publish their verified actions. The page does not nudge the
  client; publishing from the dashboard is unchanged.

## 4. Tests (written first)

- Contract (C3, tests/contract): `ReportRow.public_id` matches `^[A-Za-z0-9_-]{21}[AQgw]$` or is
  `null`; the field is required on every row.
- API (C2, real PostgreSQL, two orgs and two sites): a published, eligible action has its id on
  its row; never published, withdrawn, republished (the new id only), no longer eligible and
  erased content give `null`; a `viewer` session reads the ids; org B's published action never appears in org A's report; the
  id equals the one `GET /public/receipts/{public_id}` answers `200` for, in the same state.
- Web (C8, two workspaces): a row with an id shows the link and a QR that decodes back to exactly
  `<origin>/r/<id>`; a row with `null`, or with an id that does not match the pattern, shows
  neither and no other text; the fixed line of §2.3 is present once, above the table; the QR is
  shown on every plan (§2.5 (a)), and the visible text never names Levyrail; the print stylesheet
  keeps the QR; the page makes no request to another origin.
