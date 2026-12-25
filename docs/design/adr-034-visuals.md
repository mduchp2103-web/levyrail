# ADR-034 step 7: visuals for confirmations, the client's link page and summary.pdf

Owner: C12. For C5 (the receipt page) and C8 (the link page and the pack). Draft until C3's
contracts (step 1) and C2's routes (step 5) are in. **Words:** C9's list on the ops tracker
(levyrail-ops #4, 8048539806) is the source for every string, including the messages for `409`,
`429` and `403`; the mockup shows the `429` one in state B. The ADR-034 §3.3 and §4.3 sentences are word for word, and the
§3.3 sentence wraps rather than being shortened.

Mockup: `docs/design/demo/adr-034.html` (`?view=card`, `?view=link`, `?view=pdf`), built from
`apps/web/src/design/tokens.css` and `apps/web/src/ui/ui.css`, plus a small local style block for
its own layout. The PDF view uses print colours, not the screen tokens. Screenshots:
`docs/design/screenshots/adr-034/` at 390 and 1280, and the PDF page at A4.

## 1. The receipt page: a "Confirmations" card

**Place:** after the Verification card, before Events. One card, two rows (Agency, Client). It uses
`Card`, `Badge` and `Button` with no new component.

**Row:** the party name, then the state (badge, time, one muted line of at most 70ch), then the
action on the right. At 640px or less the row stacks and the button is full width.

**Who sees the agency-side actions:** Confirm, Withdraw and Send a confirmation link are shown only
to a person who may use them: `approver` or above in the client org **and** a row in the account
org (§3.2). Anyone else sees the states and lines with no button.

| State                               | Badge (tone)                                                                                          | Line                                                  | Action                                                                                                   |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------- | ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Receipt not confirmable             | none                                                                                                  | "Only a verified, signed receipt …"                   | none (§3.2: `409 not_confirmable` is never offered)                                                      |
| Not confirmable, with confirmations | each row keeps its badge and lines                                                                    | "Only a verified, signed receipt …"                   | Withdraw (agency); **Send a confirmation link** while the client's confirmation is active; never Confirm |
| Agency, none                        | Not confirmed (neutral)                                                                               | what confirming is (C9)                               | **Confirm as the agency** (secondary, `user-check`)                                                      |
| Agency, confirmed                   | Confirmed by the agency (success)                                                                     | "at <time>"                                           | Withdraw (ghost, `x`)                                                                                    |
| Client, no checked address          | No address (neutral)                                                                                  | `admin`: a link to client settings                    | none                                                                                                     |
| Client, none                        | Not requested (neutral)                                                                               | "The link goes to the address …"                      | **Send a confirmation link** (secondary, `mail`)                                                         |
| Client, link open                   | Link sent (info)                                                                                      | sent at, valid until, one link at a time              | none: one open request per receipt                                                                       |
| Client, confirmed                   | Confirmed (success)                                                                                   | the §3.3 sentence, then the time                      | **Send a confirmation link** (the client may withdraw there)                                             |
| Client, confirmed, link open        | Confirmed (success)                                                                                   | the §3.3 sentence; "Link sent, valid until <time>"    | none: one open request per receipt                                                                       |
| Either, an earlier version          | Confirmed (an earlier version) (neutral)                                                              | "Confirmed version <n>. This page shows version <m>." | agency: Withdraw only; client: **Send a confirmation link**                                              |
| Withdrawn                           | the party's empty state again ("Not confirmed" or "Not requested"); the history line keeps both times |                                                       |                                                                                                          |
| Client, link expired                | Not requested (neutral); the history line says "Link expired <time>"                                  |                                                       | **Send a confirmation link**                                                                             |

**Rules:**

- **Latest state of each confirmation** (§3.3, as amended by #2209): each side has at most one
  active confirmation, in any version; the badge shows it, and withdrawn ones are muted history
  lines, newest first, never a second badge. A second agency confirm answers `409 already_confirmed`.
- **History words** are #2209's, word for word: "Withdrawn by the agency", "Withdrawn through a link
  sent to the address the agency registered for the client", and with
  `address_changed_since_confirmation` also "The address was changed after the confirmation." A
  history line reads, for example, "Withdrawn by the agency, <time> (confirmed <time>)".
- **Version (hard rule 4):** a confirmation of an earlier `receipt_version` says so in the badge
  words, "Confirmed (an earlier version)", as #2216 does, so it never differs from a current one by
  colour alone. Its badge is neutral, not success, because it does not confirm what the page shows.
  Its line: "Confirmed version <n>. This page shows version <m>." (C9, ops #4 8059592503). Because each side has one
  active confirmation, confirming the current version needs a withdrawal first: the agency row
  offers only Withdraw, with "To confirm this version, withdraw the earlier confirmation first." (C9,
  8059592503); the client row keeps **Send a confirmation link**, since the client withdraws through
  one link and confirms through the next (§3.2 step 5).
- **No primary button in this card.** The receipt page keeps its one primary; both actions are
  secondary.
- **Withdraw asks first** with the existing confirm dialog (C9's title, body, "Withdraw" and "Keep
  it"). "Withdraw" uses the danger variant there, and "Keep it" is the default focus.
- **After an action** the result is a polite status line in the card (C5 #2220), and the row's
  badge changes in place. Errors
  stay on the card as one line under the row, not as a toast.
- **Not confirmable** gates only what would confirm (§3.3 "Who may withdraw"). When the receipt is
  not confirmable and confirmations exist, the rows stay with their badges, Withdraw and **Send a
  confirmation link** (while the client's confirmation is active) stay, and only the confirm actions
  go.
- **Words never** say that a person signed, "approved", or anything legal (rule 10). "Confirmed"
  only. "Signed by Levyrail" is about Levyrail's own signature and stays.
- **No layout shift:** while the confirmations load, the card shows a `Skeleton` of two rows.
- **The evidence pack** is not in this card, and not in the mockup. Its button ("Download the
  evidence pack", secondary, `download` icon) sits in the receipt page's top actions row, next to
  the title, the same on `/v`, `/r` and the owner's action receipt (ops 8049865776). The settings
  link in state E is an inline link in the text colour, underlined, with a 44px target.
- **How a client withdraws** (C3, #2210): through a new link to the same link page. When the
  view's `client_confirmed_version` is set, the page offers **Withdraw the confirmation** in place of
  Confirm. So a confirmed client row keeps **Send a confirmation link** (secondary, `mail`), with
  the line "The client can withdraw through a new link." The agency itself never withdraws it.
- **Signature pending:** while a row's `signature_status` is `pending`, the meta line adds
  "Signature pending". The badge stays "Confirmed": the statement is recorded, only Levyrail's
  signature follows.

## 2. The client's link page, `/confirm#<token>`

**One column, 34rem, one primary.** The Levyrail mark (the favicon, same origin), the title "Confirm
a receipt", one line naming the agency's display name, then one card with the §3.2 allowlist only:
type, the verdict badge, the signature status, and the checks table (check, result, checked at;
times right-aligned with the year; on a phone the time stacks under its date). Then **Confirm as the client** (primary, `check`, full width on a phone), and
under it one muted line saying what confirming is and is not.

- **Nothing else:** no payload, cost, ids, address or navigation (§3.2). No font, image or script
  from another origin.
- **One reserved slot** holds the button and its line. After the click, the done card replaces
  both inside it (`min-height` reserved), so nothing below moves.
- **While the view loads:** a `Skeleton` of the card at its final size, with the button slot
  reserved.
- **Could not reach Levyrail, or `429`:** a separate neutral line with Try again. It never uses the
  unusable-link message, because the link may still work. Words: C9 (ops 8049388803), with "Your
  link may still work." (C9, 8059592503; the page cannot know that it does); on a `429` with
  `Retry-After` the last sentence is "Try again after <time>."
- **Any unusable link** (foreign, used, expired, voided, a newer version): one neutral message (C9 8052479679), the
  same for every case (§3.2 point 4). No error tone, so it does not read as an attack.
- **Already confirmed** (`client_confirmed_version` set): the same card, then **Withdraw the
  confirmation** as a secondary button (`x`), never danger-filled, so it is not the page's loudest
  thing. The lead reads "Version <n> of this receipt was confirmed through a link sent to the
  address the agency registered for the client." (C9, 8059592503): whoever opens the link may not be
  who confirmed, so it never says "you" (§3.3, "the page says no more"). Then a line that is always
  true: "To confirm a newer version, if there is one, withdraw this confirmation, then ask the agency for a new
  link." (C9, 8059592503: the view does not know whether one exists). The view has no current version (`ConfirmationViewV1` holds only
  `client_confirmed_version`), so the page never says whether the receipt changed. It asks once
  inline ("Withdraw your confirmation? The agency will see it as withdrawn.", "Withdraw" / "Keep
  it"); after `withdrawn: true`: "Withdrawn. The agency sees it on the receipt. You can close this
  page." Words: C9 (ops 8052043555).
- **Focus (the inline ask and the done card):** opening the ask moves focus to "Keep it"; Escape or
  Keep it closes the ask and returns focus to Withdraw the confirmation. After the answer, the
  result (withdrawn, or the done card after Confirm) is in a `role="status"` region that receives
  focus (`tabindex="-1"`). History lines use #2209's
  "Withdrawn by the agency" and "Withdrawn through a link sent to the address the agency registered
  for the client".
- **Opening never confirms:** the view loads with the button; only the press sends the confirm.
- **Busy:** the button uses `loading` (spinner, keeps its width) and a `role="status"` line.

## 3. `summary.pdf`

**The template is `docs/design/pdf/summary-pdf.md` (open PR #2216)**, which replaces the list that was
here. In short:

- **Page:** A4, black on white, embedded fonts.
- **First line:** the §4.3 sentence, word for word.
- **Lines:** from the pack's own receipt answer only. The public pack takes `PublicReceiptV1`, and
  neither pack has a client name.
- **Status and versions:** the four statuses (action receipts; a verification has its own, in #2216 §2a) with the page's
  VERIFIED guard, and every
  confirmation with its version.
- **Files:** listed in manifest order.
- **No build time:** the footer reads "State as of <time>".

The mockup's PDF view below is the first sketch; #2216's pages are the reference.

## Checks for the PRs that build these

Screenshots at 390 and 1280 (the link page also at 320). Every control at least 44px high and
labelled with a 16px icon. No sideways scroll and no layout shift. Contrast as in the tokens test.
Forced colours: the badges keep their words. Reduced motion: nothing moves.
