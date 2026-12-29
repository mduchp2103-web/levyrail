# Two-step sign-in for customers: the screens (draft)

Pictures for ADR-041 (draft, #2853), coordinator's item 4. They are made from the dashboard's own CSS (`theme` and `main`) by `scripts/mock.cjs`. The words are drafts for the words gate. The ADR is not accepted: nothing here is built or merged before it is.

| Screen                                          | Pictures                                                   |
| ----------------------------------------------- | ---------------------------------------------------------- |
| The code step at sign-in                        | `step-light-390`, `step-dark-1280`                         |
| A wrong code; too many tries                    | `stepErr-light-390`, `stepLimit-dark-390`                  |
| The recovery-code mode                          | `stepRc-light-390`                                         |
| Security, off                                   | `off-light-390`                                            |
| Turning it on: scan, then confirm               | `setup-light-390`, `setup-light-1280`, `setupErr-dark-390` |
| Required by the account, at sign-in             | `required-dark-390`                                        |
| The recovery codes, shown once                  | `codes-light-390`, `codesUnticked-dark-390`                |
| Security, on; on and required with 2 codes left | `on-light-1280`, `onReq-dark-390`                          |

## Rules for the build

1. **The code step has two modes, not one field.** The API takes an app code and a recovery code in the same field (ADR-041 §2.5). A phone's numeric keypad (`inputmode="numeric"`) cannot type letters, though, so "Use a recovery code instead" switches the label and the field:
   - **App mode:** `inputmode="numeric"`, `autocomplete="one-time-code"`, 6 digits.
   - **Recovery mode:** `inputmode="text"`, `autocapitalize="characters"`, `autocomplete="off"`, `spellcheck="false"`.

   Both modes post to the same route with the same ticket. The switch keeps focus in the field.

2. **The QR is drawn in the page**, from `qrModules()` in `ReceiptQr.tsx` (`qrcode-generator`, already a dependency).
   - It sits on a white box with a 4-module quiet zone **in both themes**: a dark-on-dark code does not scan.
   - At 208 px, the code in these pictures decodes back to the exact `otpauth://` address (checked with `jsQR`, the dependency the receipt PDF's own check already uses).
   - Its `aria-label` says what it is. The key below it is the text alternative: 32 base 32 characters, in groups of four, with **Copy key**.
3. **Recovery codes:** ten, `A–Z2–7` in groups of four, in a two-column list in monospace.
   - **Copy all** and **Download as text** sit with the list.
   - **Done is always enabled.** Pressing it before the box is ticked shows an alert and focuses the box. A disabled button gives no reason.
   - The page shows them once; leaving it means a new set (ADR-041 §2.3).
4. **Errors use one alert under the field**, with the field `aria-invalid`.
   - `invalid_second_step` (the same for a wrong code, an expired ticket and a used step) gets one sentence that covers all of them.
   - `429` names the time it ends, in UTC, and says a recovery code works now (§2.4, points 7 and 9).
   - The 5-minute life of the step is said under the form, not counted down.
5. **When the account requires it**, the settings card does not show a disabled **Turn off**. It shows a note that names the account and says why.
   - **New recovery codes** becomes the primary button when 3 or fewer are left.
6. **Every button and link is at least 44 px tall.** axe (WCAG 2.1 AA) is clean on all 14 pictures. None scrolls sideways at 390 or 1280.

## Not decided here

- The words (the words gate).
- The text of the "How to get back in" page: the operator reset is the maintainer's runbook (ADR-041 §2.5).
- Where **Security** sits in the navigation (the app's owner).
