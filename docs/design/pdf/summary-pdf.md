# `summary.pdf`: the template

Owner: C12. For whoever builds the evidence pack's PDF (ADR-034 §4.3, step 3 or 4). This file fixes
the layout in points, so it does not depend on the library that draws it. The library must write a
tagged PDF (§5) and embed font subsets.

The reference rendering is `docs/design/pdf/summary.html` (`?pack=private` or `?pack=public`). It
prints to A4 from a browser with system fonts, so its line breaks are indicative only. The A4 pages
are in `docs/design/screenshots/summary-pdf/`. Words: C9 (levyrail-ops #4, 8048539806). The ADR
sentences are word for word.

**Scope:** action receipts, and verification receipts (ADR-032) with the variant of §2a. Both
use the same frame (§1, §3 to §5).

## 1. Page and type

- **A4 portrait**, 595 × 842 pt. Margins: 48 pt top and sides, 72 pt bottom. The footer sits on the
  bottom margin's first 24 pt. The text column is 499 pt wide.
- **Black on white only.** No colour, tint or image carries meaning, so the page reads the same
  printed in grey. Rules are 0.75 pt black. Table row lines are 0.5 pt `#999999`.
- **Fonts are embedded and subset, never fetched:** one sans and one mono, under an open licence,
  as files in the repository. The sans covers Latin, Greek and Cyrillic. A character the font lacks
  is drawn as U+FFFD; the value itself stays in `receipt.json`.

| Use                          | Size, line (pt) | Weight  |
| ---------------------------- | --------------- | ------- |
| The first line (§2.1)        | 10, 14          | bold    |
| Title                        | 18, 22          | bold    |
| Section heading              | 11, 14          | bold    |
| Body, labels, values         | 9.5, 13         | regular |
| History line in a cell       | 9, 12           | regular |
| Table head                   | 8, 11           | bold    |
| sha256, ids, kid, file paths | 7.5, 10         | mono    |
| Footer, notes                | 7.5–8, 10–11    | regular |

**Spacing:** 20 pt before a section heading, 6 pt after it. Label rows are 4 pt apart. Table cells
have 4 pt above and below and 6 pt on the right; the hash column has 12 pt on the left.

**Formats:**

- **Times:** `24 Dec 2026, 21:40 UTC`, always UTC and always with the year.
- **Sizes:** bytes, with a thin space between thousands (`4 812`).
- **Amounts:** the receipt's decimal string and its currency (`0.042118 USD`). They are never
  parsed into a float and never rounded (hard rule 1).

## 2. Content and order

Every line comes from the receipt answer the pack holds.

- **Private pack:** the fields the owner's receipt page shows (`ActionReceiptV1`).
- **Public pack:** only the fields of `PublicReceiptV1`.

An absent field means no row, never an empty or invented one. The labels, the type title and the
check words come from the same maps the receipt page uses (`apps/web`), so the PDF never says more
or less than the page.

1. **The first line**, in a box (0.75 pt rule, 8 pt padding), page 1 only: "This summary is a copy.
   The proof is in the signed files of this pack."
2. **Title:** the action type as the receipt page shows it. Under it, one line:
   - **The status in a 0.75 pt box:** `VERIFIED`, `FAILED`, `UNKNOWN` or `NOT_CHECKED`. It is a word,
     never a colour. Apply the page's guard (`verificationLabel`, hard rule 6): a receipt that says
     `VERIFIED` without passing evidence for every check reads `UNKNOWN`.
   - **Signature:** "Signed by Levyrail · key `<kid>`". With no signature: "Not signed", and no
     kid.
   - "Version `<n>`".
3. **QR, at the top right, when the receipt is public at build time**, in the private pack and the
   public pack alike (ADR-031; ADR-034 §4.3 as amended in #2202).
   - **Size and code:** 88 × 88 pt, error correction M, a 4-module quiet zone.
   - **URL:** `<app origin>/r/<public_id>`, with the origin from configuration. The URL is printed
     under the code in 7.5 pt mono.
   - **Rebuilds:** publishing, withdrawing or republishing rebuilds both packs' lists.
4. **Receipt:** label (150 pt) and value, in the page's order, for the fields present.
   - **Rows:**
     - receipt id (mono);
     - target (site and post or link, as the page shows them);
     - snapshot hash (mono);
     - evidence level;
     - approved (time and role, never a person's name);
     - executed;
     - "Verified" with its time only when the status is `VERIFIED`, otherwise "Checked";
     - cost (private only).
   - **No client name.** The receipt page has none, and ADR-034 §4.3 allows nothing beyond it.
   - **Cost is labelled by its basis:**
     - "Cost, reconciled"; "Cost, metered (not reconciled)";
     - "Pending" for any pending total, never `0` (hard rule 7);
     - "Not applicable" where the receipt says so.
5. **Checks:** check, result, checked at.
   - **Widths:** 1fr, 80 pt and 120 pt; times right-aligned.
   - **Public pack:** only the passing checks of the public answer.
6. **Confirmations:** every confirmation, grouped by party, each with its own state.
   - **Widths:** 80 pt for the party, then the rest.
   - **Each line:** the state, the time, and "version `<n>`". If that is not the receipt's current
     version, it says "(an earlier version)" (hard rule 4).
   - **Words, word for word (ADR-034 §3.3 as amended by #2209):**
     - "Confirmed by the agency";
     - "Confirmed through a link sent to the address the agency registered for the client";
     - "Withdrawn by the agency";
     - "Withdrawn through a link sent to the address the agency registered for the client";
     - with `address_changed_since_confirmation`, also: "The agency changed that address after the
       confirmation."
   - **A party with none** reads "None".
   - **`host_private`:** a confirmation without signatures shows its party, time and state only.
7. **Files in this pack:** path, size and sha256, in `manifest.json`'s order (byte-wise by path).
   - **Widths:** path 1fr and wrapping anywhere; size 52 pt, right-aligned; sha256 312 pt, one line
     of 64 characters.
   - A withheld `snapshot/` file reads "–" and "Withheld from this pack".
   - **Note under the table:** "manifest.json lists this summary and manifest.jws signs that list,
     so this summary cannot hold their hashes. It does not list itself."
8. **What this summary does not show** (ADR-023 §4.3, ADR-034 §4.4), as a list:
   - that the receipt is true;
   - that the action happened at that time;
   - that no receipt was left out;
   - that nothing changed after the time in the footer.

   Then one line, assembled from what the pack holds (C9 8052499552): "The proof is in the signed
   files of this pack, checked with an open verifier: `<parts>`." The parts are joined with commas
   and "and", and only the parts present are named:

   | The pack has                               | Part                                                 |
   | ------------------------------------------ | ---------------------------------------------------- |
   | `receipt.jws`                              | "Levyrail's signature on the receipt"                |
   | `confirmations/`                           | "the signed confirmations"                           |
   | `manifest.jws`                             | "the signed list of files"                           |
   | `anchors/<period>.root` with its inclusion | "the receipt's place in a daily fingerprint on Base" |
   | `anchors/<period>.tst`                     | "an EU time stamp on that fingerprint"               |

   With no `manifest.jws` (pending), the line ends with "The list of files is not signed yet."

**Re-check history** (§2.6) is left out until re-checks ship after the debut (maintainer
8048068809). It then goes between 6 and 7, in the private pack only.

## 2a. A verification receipt

The same order as §2, with these changes. The lines follow `/v` (`VerificationPage.tsx`), so the
PDF and the page say the same thing.

- **Title:** "Verification", as `/v`'s h1. The type is a row.
- **Status box:** the verdict code: VERIFIED, MISMATCH, NOT_FOUND, PENDING or UNVERIFIABLE; "NO
  VERDICT" while the check is still reading. Guard (hard rule 6): VERIFIED whose last read of
  every check is not a pass on stored evidence prints UNVERIFIABLE.
- **Signature line:** "Signed by Levyrail · key `<kid>`", with no version (a verification has one);
  "Not signed yet" while it waits; the withheld line when withheld.
- **Rows, in `/v`'s order:** Receipt (mono), Type (mono), Verdict ("`<label>`. `<line>`", exactly as
  `/v`), Code (mono; not on VERIFIED), Provider, Object (mono; " (found by a search)" when it was),
  Start time ("`<t>` (given by the caller)"), Tier, Asked, Decided (when decided), Same as (mono),
  Re-check of (mono), Checked by.
- **Checks:** one row per read, newest last. When the guard fires, a read without stored evidence
  reads "No stored evidence", never a pass.
- **Confirmations:** as §2, with no "(an earlier version)", because there is one version.
- **What this summary does not show:** these four lines (C9):
  1. "That the object is right: the check compares only what it lists, as it was read."
  2. "That the object is still this way: it shows what was read by the decided time."
  3. "Who or what made the change, or when: the start time is given by the caller."
  4. "That this is the only check, or the latest: read the live page for the current state."
- **QR:** none today, because ADR-034 §4.2 gives a verification no public pack. If one comes,
  the address is `<app origin>/rv/<public_id>`.

## 3. Page breaks

- **Footer on every page:** "Receipt `<id>` · State as of `<time>` · Page x of y" (§4). It is a
  tagged artifact.
- **Rows:** table rows never split, and a table's head repeats on the next page.
- **Headings:** a heading never ends a page; it moves with its first two rows.
- **Long values, so a row always fits on a page:**
  - a value is cut after 2 000 characters or 40 lines, whichever comes first, and ends with "…";
  - the title is cut after 4 lines;
  - `receipt.json` holds every value whole.
- **Long lists:** after 500 file rows, one line reads "And N more files: manifest.json lists them
  all.". An empty table reads "None".

## 4. Determinism: the same rows give the same PDF

The manifest holds this PDF's sha256, and ADR-034 §4.2 says the same rows give the same files. So
the PDF holds no build time and no random bytes:

- **"State as of":** the newest of the receipt's own times. That means its verification time, its
  checks' `checked_at`, its confirmations' `confirmed_at`, and the `signed_at` of the receipt's and
  the confirmations' signatures.
  - **Never `manifest.jws`:** signing the list would change the summary, then the list.
  - This replaces "Generated `<time>`" in #2203.
- **Metadata:**
  - `CreationDate` and `ModDate` are that same time.
  - `/ID` is the sha256 of the JCS of the manifest's file list with the `summary.pdf` entry
    removed, plus `receipt_id` and `audience`. (#2202, binding)
  - The Producer is a fixed string, and the XMP has no build time or random id.
- **Bytes:** fonts are subset in a fixed order, with fixed compression settings, and the number and
  date formats of §1 are fixed.
- **Bound by ADR-034 §4.3 as amended (#2202 at 2d38c947):** the worker stores the PDF's bytes with the list it signs, and the
  pack serves those bytes. A change of renderer, library or font between the worker's signing and a
  request would otherwise make the served PDF differ from the signed hash.

## 5. Accessibility

- **Tagged PDF:**
  - headings are `H1` and `H2`;
  - tables have `TH` with a column scope;
  - section 8 is `L` and `LI`;
  - the QR is a `Figure` whose alt text is its URL;
  - the footer is an artifact;
  - the reading order is the order of §2.
- **Metadata:** the language is `en`, and the title is "Receipt `<id>`: summary".
- **Text, not pictures:** all text is selectable. Copying a sha256 gives its 64 characters with no
  space or break.
