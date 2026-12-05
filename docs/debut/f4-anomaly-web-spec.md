# LEV-019 (debut feature 4): the web screen for anomaly alerts

Status: **proposal, for review.** Owner: C2 (the screen). The rules, the tables and the worker
are C1's and are agreed in `docs/debut/f4-anomaly-kill-switch-spec.md` (founder decisions D1 to D3
in its §8). The routes and their contract are C3's. No code before this spec is agreed, before
the routes exist in `docs/api-spec-v1.md` and the contract, and not before the staging check of
7 Dec (founder, #278 7425398621), hard rule 8.

## 1. What the person sees

One new section, **Alerts**, on the page "Usage and kill switch" (`UsageAndSwitch.tsx`), because
that page is where a person already turns a switch on or off.

**Alert list** (newest first, at most 100 rows; when the answer says `more`, a visible "Older
alerts exist" line; when it does not, no such line):

- the rule in plain words: `spend_rate` "Spending fast", `failure_burst` "Many failures",
  `overage` "An operation cost more than its hold"; a rule this page does not know is printed as
  sent, never hidden;
- the subject, for `failure_burst` the key, written as the switch section of this page writes a
  key in its selector (`prefix (agent name or human[, revoked])`) when the key is in the page's
  key list; a key id not found there, or a key list that failed to load, prints the raw key id,
  never another label and never nothing; for `spend_rate` and `overage` the budget's **currency**
  as the alert answer carries it (§4, point 2); a missing or empty currency prints "currency not
  reported", never a guess;
- what was counted, as the alert stored it, **at the time it was recorded** (an alert is one row
  per burst, so its count is not a running count): "observed 6 at <recorded_at> UTC, threshold 5,
  window <window_start> to <window_end> UTC". The window is the stored one, never a hard-coded
  "15 minutes". For `spend_rate` the money is `observed_micros` and `limit_micros` through
  `money.ts` with the currency, and the threshold is written "N %" as stored; **the browser
  computes no percentage** (division belongs to `packages/money`, rule 1). A `*_micros` value
  that `formatMicros` rejects is printed as sent, never as 0; any other field that is null or
  missing prints "not reported";
- the outcome, **one sentence by case, and never "nothing was stopped"** (an alert with no switch
  of its own may sit on a scope that is stopped, or on a lock that did not come in time):
  - the alert names a switch it turned on: **"Levyrail turned a kill switch on for <scope>."**
    where the scope is the switch's scope as the answer carries it (§4, point 4); it points to the
    switch control of this page, where **only a person** turns it off;
  - `overage`: **"The budget is blocked by the ledger because an operation cost more than its
    hold. No switch was turned on."** (backend spec §2, the `overage` row);
  - any other alert with no switch: **"This alert did not turn a switch on. See the switch status
    above."** (the scope may already be stopped, or the switch was not written; the status above
    is the truth).

**Settings**, one row per rule: enabled, threshold, and "stop automatically" for the two rules
that can stop something. The server sends the **effective values** (defaults already applied, and
whether they are `default` or `set`, §4 point 3); the page holds no default of its own.

- `failure_burst`: "stop automatically" says it stops **one API key**.
- `spend_rate`: "stop automatically" says it stops **every key of this workspace**.
- `overage`: no "stop automatically" control; the row says it never stops anything.

Saved by a person only: a session or a human key with scope `kill_switch:write` (as `POST
/v1/kill-switch`, which checks that the credential has a user); the web screen runs on a session.

## 2. Words that must not appear

- With no alerts the page says **"No alerts in the list."** It never says "all clear", "safe",
  "normal" or "no anomalies", **also when a rule is switched off**: a rule that is off, or a
  window that was not scanned, also gives no alert. When a rule is off, the settings say so next
  to the list.
- An alert is a count over rows Levyrail holds; the page never calls it "AI", "detected
  behaviour" or a "risk score", and never claims the cause. It shows no reason text of the
  customer (the alert holds none).
- A switch Levyrail turned on is described as turned on **by Levyrail, by the rule**, not by a
  person, wherever the page shows that switch (§4, point 1). An unknown `set_by` value is printed
  as sent.

## 3. Behaviour

- Loading, empty, error (never shown as empty), and a late answer for an older request that does
  not replace a newer one, **for the alert list as well as the settings** (this page today
  guards only the switch read).
- **A settings read that failed shows an error, no values and no Save button; it never shows
  default values.** The page cannot tell "no row" from "could not read" without the server's
  `source`.
- Threshold input: text that must match `^[1-9][0-9]{0,3}$` and then be in range (a percentage 1
  to 100 for `spend_rate`, a count 1 to 1000 for the others); the value is sent as a JSON integer
  made from the matched digits, never through `parseFloat` or `Number` on the raw text. Not
  accepted (Save disabled, with the reason shown): empty, `0`, `05`, `+5`, `-1`, `5.0`, `1.5`,
  `1e2`, a value with a leading or trailing space, a fullwidth digit (`１`), `101` for a
  percentage and `1001` for a count.
- **The whole settings object (all rules) is sent on Save**, so one person's save never silently
  keeps a stale field of another's; Save is disabled until something differs from the stored
  values. If C1/C3 add a `version` with a `409` on a mismatch (§4, point 6), the page re-reads and
  says the settings changed meanwhile.
- **After every save, accepted or not, the page reads the settings again** and shows the stored
  values next to the form as typed. The save message follows the switch screen's rule exactly
  (`isDefiniteRefusal`): a 4xx answer says "Settings not changed (<code>)"; anything else (a
  timeout, a 5xx, no answer) says "No clear answer arrived, so the settings may or may not have
  changed. The values shown are what the server has now." A 503 of the settings route gets the
  "nothing was changed" wording only if the API spec names its code and says so.
- Turning a switch off is the existing control, unchanged; this feature adds no way to turn one
  off or on from the alert list.
- Timestamps are shown in UTC, labelled as such.

## 4. Open points for other owners (each is a change to a contract: api-spec first)

1. **C3 and C1 (api-spec §4.6, ADR-008 §2.5a):** the status of a switch (`GET /v1/kill-switch`)
   says **who set it**: `set_by` = `person` or `system`, and for `system` the rule (the fixed
   `anomaly:<rule>` text the spec stores). Without it the page cannot tell the two apart.
2. **C3:** the routes, in `docs/api-spec-v1.md` and the contract first:
   `GET /v1/anomaly/alerts` (newest first, a cap of 100, a `more` flag; it does not wait for the
   paging of §4.8), `GET /v1/anomaly/settings` and `PUT /v1/anomaly/settings` (a session or a
   human key, `kill_switch:write`, an agent key `403 wrong_principal_kind`, `X-CSRF-Token` when
   the credential is a session; idempotent by state). **Who may read** the two GETs is C3's
   decision and is written down: either a session or a human key only, or an agent key sees only
   the alerts of its own `api_key_id` (the rule of §4.8), never the org's. Each alert answer
   carries what the page cannot look up: the **currency** of its budget, and for an alert that
   turned a switch on the **scope** (and `api_key_id`) of that switch (the status of §4.6 has no
   switch ids). Money as strings of micro-units.
3. **C1 (with C3):** `listAnomalyAlerts(tx)` and `readAnomalySettings(tx)` of the agreed spec §9,
   with the `more` flag; `readAnomalySettings` returns the **effective** values with defaults
   applied on the server, and per rule a `source` of `default` or `set`.
4. **C1/C3:** the scope sentence of §1 comes from the switch the alert names, not from the rule.
5. **C1/C3:** a settings save that cannot take its lock answers a documented code (a `503` like
   `kill_switch_busy`) with the meaning "nothing was changed", or the page uses the generic
   wording of §3.
6. **C1/C3 (optional):** a settings `version` with `409` on a mismatch. Without it the page sends
   the whole object and the last save wins, which §3 states.

## 5. Tests (written first; Vitest and Testing Library, as the other screens)

Two tenants, two keys each, through the fake API of the other screens (`twoAccounts()` in
`apps/web/test/usage-switch.test.tsx`); `apps/web/src/fake-account.ts` gains the anomaly routes
per org, answering what the contract will.

1. A's list shows A's alerts only; B's alerts and key ids never render. A `failure_burst` key
   shows the selector label when the key is in A's list, the raw key id when it is not or when the
   key list failed.
2. `spend_rate` shows exact money from micro-units (a value above 2^53 stays exact), its
   currency and the stored threshold, and no percentage the browser computed; a currency missing
   or empty prints "currency not reported"; a `*_micros` value `formatMicros` rejects is printed
   as sent. `failure_burst` shows its counts and its stored window, not "15 minutes".
3. Outcome sentences: an alert that names a switch says "Levyrail turned a kill switch on for
   <scope>" with the scope the answer carries; `overage` says its own sentence; an alert with no
   switch, while a person's switch is on for that scope, says "did not turn a switch on" and
   never "nothing was stopped". No rendered text of the section contains "nothing was stopped".
4. No alerts: "No alerts in the list"; over the whole section, with every rule enabled and again
   with one disabled, none of "all clear", "safe", "normal", "no anomalies". An error is an
   error, not the empty text.
5. An unknown rule and an unknown `set_by` are printed as sent; a null or missing field prints
   "not reported" and does not crash; the "Older alerts exist" line appears when `more` is true
   and not when it is false.
6. A late alert-list answer for an older request does not replace a newer one (and the same for
   the settings).
7. Settings load: values as the server sent them, with `source`; a failed read shows an error,
   no values and no Save button, never the defaults. `overage` has no "stop automatically"
   control; the two others say what they stop (one key, every key of this workspace).
8. The threshold table of §3: each rejected value keeps Save disabled with a reason; `1`, `100`
   (percentage) and `1000` (count) are accepted and sent as JSON integers; Save stays disabled
   until a value differs from the stored one; the whole object is sent.
9. Save outcomes: a 4xx shows "Settings not changed (<code>)"; a timeout or a 500 shows "No clear
   answer…", never "not changed"; in both the settings are read again and the stored values show
   beside the form as typed. A refusal (`wrong_principal_kind`, `forbidden_scope`,
   `csrf_failed`) shows its code and keeps the form. No request to turn a switch off is ever sent
   by this section.

## 6. Delivery

One PR after the routes and the C1 reads merge and after the staging check: the section, the
client types from `pnpm generate`, the fake routes, the tests above, a short screen note in
`docs/lev-019/`. The start cut-off of 10 Jan 2027 (#278 7434341810) applies; C1's migration and the
worker come first.
