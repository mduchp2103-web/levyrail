# ADR-034 step 7: visuals for confirmations, the client's link page and summary.pdf

Owner: C12. For C5 (the receipt page) and C8 (the link page and the pack). Draft until C3's
contracts (step 1) and C2's routes (step 5) are in. Words are placeholders for C9, except the two
sentences fixed by ADR-034 §3.3 and §4.3, which are used word for word.

Mockup: `docs/design/demo/adr-034.html` (`?view=card`, `?view=link`, `?view=pdf`), built from
`apps/web/src/design/tokens.css` and `apps/web/src/ui/ui.css` only. Screenshots:
`docs/design/screenshots/adr-034/` at 390 and 1280, and the PDF page at A4.

## 1. The receipt page: a "Confirmations" card

**Place:** after the Verification card, before Events. One card, two rows (Agency, Client). It uses
`Card`, `Badge` and `Button` with no new component.

**Row:** the party name, then the state (badge, time, one muted line of at most 70ch), then the
action on the right. At 640px or less the row stacks and the button is full width.

| State                      | Badge (tone)                                                                               | Line                                     | Action                                                   |
| -------------------------- | ------------------------------------------------------------------------------------------ | ---------------------------------------- | -------------------------------------------------------- |
| Receipt not confirmable    | none                                                                                       | "Only a verified, signed receipt …"      | none (§3.2: `409 not_confirmable` is never offered)      |
| Agency, none               | Not confirmed (neutral)                                                                    |                                          | **Confirm as the agency** (secondary, `user-check`)      |
| Agency, confirmed          | Confirmed by the agency (success)                                                          | the time                                 | Withdraw (ghost, `x`), only for a person who may confirm |
| Client, no checked address | No address (neutral)                                                                       | link to client settings for an `admin`   | none                                                     |
| Client, none               | Not requested (neutral)                                                                    | "The link goes to the address …"         | **Send a confirmation link** (secondary, `mail`)         |
| Client, link open          | Link sent (info)                                                                           | sent at, valid until, one link at a time | none: one open request per receipt                       |
| Client, confirmed          | Confirmed (success)                                                                        | the §3.3 sentence, then the time         | none: the agency cannot withdraw the client's statement  |
| Withdrawn                  | the party's state goes back to "Not confirmed"; the history line under it keeps both times |                                          |                                                          |

**Rules:**

- **Latest state per confirmation** (§3.3): the badge shows the latest; earlier rows are one muted
  history line under it, never a second badge.
- **No primary button in this card.** The receipt page keeps its one primary; both actions are
  secondary.
- **Withdraw asks first** with the existing confirm dialog ("Withdraw your confirmation? The
  signed one already shared stays valid on its own; the page and new packs show it as withdrawn.").
- **Words never** say "signed by", "approved", or anything legal (rule 10). "Confirmed" only.
- **No layout shift:** while the confirmations load, the card shows a `Skeleton` of two rows.
- **Footer:** the evidence pack link (`download` icon), shown to `viewer` and above.

## 2. The client's link page, `/confirm#<token>`

**One column, 34rem, one primary.** The Levyrail mark (the favicon, same origin), the title "Confirm
a receipt", one line naming the agency's display name, then one card with the §3.2 allowlist only:
type, the verdict badge, the signature status, and the checks table (check, result, checked at;
times right-aligned). Then **Confirm as the client** (primary, `check`, full width on a phone), and
under it one muted line saying what confirming is and is not.

- **Nothing else:** no payload, cost, ids, address or navigation (§3.2). No font, image or script
  from another origin.
- **After the click:** the button's slot is replaced by a success line in a card of the same
  height range. Nothing else moves.
- **Any unusable link** (foreign, used, expired, voided, a newer version): one neutral message, the
  same for every case (§3.2 point 4). No error tone, so it does not read as an attack.
- **Opening never confirms:** the view loads with the button; only the press sends the confirm.
- **Busy:** the button uses `loading` (spinner, keeps its width) and a `role="status"` line.

## 3. `summary.pdf`

**A4, one column, black on white**, system fonts, no colour needed to read it.

1. The §4.3 first line, word for word, in a ruled box.
2. Title (type), then verdict, signer and version on one line. The QR (public receipts only) at the
   top right, 88px, with its URL printed under it in the real file.
3. "Receipt": the receipt page's main lines as label and value. Amounts right-aligned with their
   currency. In the **public** pack, only the public allowlist (no cost, no client name).
4. "Confirmations": the latest state of each, with the earlier history in the same cell.
5. "Files in this pack": each file name and its sha256 in mono, broken anywhere so it never
   overflows.
6. Footer: page x of y, generated at (UTC).

## Checks for the PRs that build these

Screenshots at 390 and 1280 (the link page also at 320). Every control at least 44px high and
labelled with a 16px icon. No sideways scroll and no layout shift. Contrast as in the tokens test.
Forced colours: the badges keep their words. Reduced motion: nothing moves.
