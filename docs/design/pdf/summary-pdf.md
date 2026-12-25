# `summary.pdf`: the template

Owner: C12. For whoever builds the evidence pack's PDF (ADR-034 §4.3, step 3 or 4). This file fixes
the layout in points, so it does not depend on the library that draws it. The reference rendering
is `docs/design/pdf/summary.html` (`?pack=private` or `?pack=public`). It prints to A4 from a
browser and was used for the screenshots in `docs/design/screenshots/summary-pdf/`. Words: C9 (ops
8048539806), except the two ADR sentences, which are word for word.

## 1. Page

- **A4 portrait**, 595 × 842 pt. Margins: 48 pt on every side, plus 24 pt for the footer at the
  bottom. The text column is 499 pt wide.
- **Black on white only.** No colour, tint or image carries meaning, so the page reads the same
  printed in grey or faxed. Rules are 0.75 pt black; table row lines are 0.5 pt at 60% grey.
- **Fonts are embedded and subset, never fetched.** One sans and one mono, both under an open
  licence, as files in the repository. Agency, client and site names can be in any script, so the
  PDF's 14 standard fonts (Latin only) are not enough. The sans covers Latin, Greek and Cyrillic.
  Any character the font lacks is drawn as U+FFFD, and the name stays in `receipt.json`.
- **Sizes** (pt, line height in brackets):

  | Use                     | Size     | Weight  |
  | ----------------------- | -------- | ------- |
  | The §4.3 first line     | 10 (14)  | bold    |
  | Title (action type)     | 18 (22)  | bold    |
  | Section heading         | 11 (14)  | bold    |
  | Body, labels and values | 9.5 (13) | regular |
  | Table head              | 8 (11)   | bold    |
  | sha256 and ids          | 7.5 (10) | mono    |
  | Footer                  | 7.5 (10) | regular |

- **Spacing:** 20 pt before a section heading, 6 pt after it. 4 pt between label rows.

## 2. Order (page 1, then it flows)

1. **The first line**, word for word, in a box with a 0.75 pt rule and 8 pt padding:
   "This summary is a copy. The proof is in the signed files of this pack."
2. **Title:** the action type as the receipt page names it ("WordPress post published").
   - **One line under it:** the verdict word in a 0.75 pt box, then "Signed by Levyrail · key
     `<kid>`" and "Version `<n>`".
   - **The verdict is a word, never a colour:** VERIFIED, SELF-REPORTED, MISMATCH or UNKNOWN, as
     the receipt says. A receipt that is not VERIFIED is never styled to look like one.
   - **Public pack:** the QR at the top right, 88 × 88 pt, with its URL under it in 7.5 pt mono. The
     title column narrows to leave room for it. A private pack has no QR.
3. **Receipt:** two columns, the label (150 pt) and the value. Lines, in the receipt page's order:
   - Receipt id (mono);
   - Client (private pack only);
   - Site;
   - Approved (time; the role, never a person's name);
   - Executed;
   - Verified;
   - Cost: the reconciled amount and its currency, in tabular figures. (A lone value is not
     right-aligned; amounts in a table column are.)
     - A cost not yet reconciled reads "Pending", never `0`.
     - The amount comes from the receipt as a string, never through a float.
     - The public pack has no cost line.
4. **Checks:** a table of check, result and checked at, with the times right-aligned.
5. **Confirmations:** one row per party, the latest state, then the history in the same cell in
   9 pt. The sentences of ADR-034 §3.3 and #2209 are word for word. A party with none reads "None".
6. **Files in this pack:** path, size and sha256.
   - The path wraps; the sha256 is one line of 64 characters in mono.
   - A withheld `snapshot/` file reads "Withheld from this pack" in the hash column.
   - **Not listed:** `manifest.json`, `manifest.jws` and `summary.pdf`. The manifest lists the
     summary, so neither can hold the other's hash. One line under the table says so.
7. **What this summary does not show,** as ADR-023 §4.3 and ADR-034 §4.4: that the receipt is
   true, that the action happened at that time, or that no receipt was left out. Words: C9.

Re-check history (§2.6) is left out until re-checks ship after the debut (maintainer 8048068809). It
then goes between 5 and 6 as its own section, private pack only.

## 3. Page breaks

- **Running footer on every page:** "Receipt `<id>` · Page x of y · State as of `<time>`" (§4).
- **Table rows:** never split. The table head repeats on the next page.
- **Headings:** a section heading never ends a page; it moves with its first two rows.
- **The first line** (§2 item 1) is on page 1 only.

## 4. Determinism: no build time in the file

ADR-034 §4.2 says the same rows give the same files. The PDF is one of those files, and the manifest
holds its sha256. A clock time in the PDF would change its hash on every build and break that.
So:

- **The footer's time** is the newest `confirmed_at`, `signed_at` or verification time among the
  rows the pack covers. It reads "State as of `<time>`" and replaces "Generated `<time>`" in
  #2203.
- **PDF metadata:**
  - `CreationDate` and `ModDate` are that same time;
  - the document `/ID` is derived from the manifest's file list, not random;
  - Producer is a fixed string;
  - the XMP has no build time.
- **Font subsets** are built in a fixed order, so the same text gives the same bytes.

## 5. Accessibility

- **Tagged PDF:**
  - headings are `H1`/`H2`;
  - tables have `TH`;
  - reading order is the order of §2.
- **Metadata:** the document language is `en`. The title is "Receipt `<id>`: summary".
- **Text, not pictures:** every text is real text, so it is selectable. Copying a sha256 gives
  the 64 characters with no spaces or line breaks.
