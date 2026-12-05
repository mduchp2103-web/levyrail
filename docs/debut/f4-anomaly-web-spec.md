# LEV-019 (debut feature 4): the web screen for anomaly alerts

Status: **proposal, for review.** Owner: C2 (the screen). The rules, the tables and the worker
are C1's and are agreed in `docs/debut/f4-anomaly-kill-switch-spec.md` (founder decisions D1 to D3
in its §8). The two read routes and the settings route are C3's. No code before this spec is
agreed, before the routes exist in `docs/api-spec-v1.md`, and not before the staging check of
7 Dec (founder, #278 7425398621), hard rule 8.

## 1. What the person sees

One new section, **Alerts**, on the page "Usage and kill switch" (`UsageAndSwitch.tsx`), because
that page is where a person already turns a switch on or off.

**Alert list** (newest first, at most 100 rows, then a visible "older alerts exist" line):

- the rule in plain words: `spend_rate` "Spending fast", `failure_burst` "Many failures",
  `overage` "An operation cost more than its hold"; a rule this page does not know is printed as
  sent, never hidden;
- the subject: the API key (the same label the API keys page shows) or the budget (its currency);
- the counts, as the alert stored them: "observed 6, threshold 5 in 15 minutes"; for
  `spend_rate` the money comes from the stored micro-units through `money.ts`
  (`observed_micros`, `limit_micros`, never a JS number), shown with its currency;
- the window (UTC) and the time the alert was recorded;
- the outcome, in one of two sentences only: **"Levyrail turned a kill switch on for <scope>."**
  (the alert names a switch) or **"Only an alert: nothing was stopped."** (it names none). The
  first links to the switch control on the same page, where **only a person** turns it off.

**Settings** (per rule: on/off, threshold, "stop automatically" yes/no), showing the defaults
of the agreed spec (§2 and D1: `failure_burst` stops one key by default, `spend_rate` only alerts)
when the org has no row. Saved by a person only (session, human, scope `kill_switch:write`), the
same principal as the switch.

## 2. Words that must not appear

- With no alerts the page says **"No alerts in the list."** It never says "all clear", "safe",
  "normal" or "no anomalies": a rule that is switched off, or a window that was not scanned,
  also gives no alert.
- An alert is a count over rows Levyrail holds; the page never calls it "AI", "detected
  behaviour" or a "risk score", and never claims the cause. It does not show a reason text of
  the customer (the alert holds none).
- A switch Levyrail turned on is described as turned on **by Levyrail, by the rule**, not by a
  person; the current switch status shows that source (§4, open point 1).

## 3. Behaviour

- Loading, empty, error (never shown as empty) and a late answer for an older request that does
  not replace a newer one, as the other screens.
- Threshold input: an integer only, as the rule demands: a percentage 1 to 100 for `spend_rate`,
  a count 1 to 1000 for the others. `0`, `1.5`, `1e2`, `+5`, an empty value and a value out of
  range keep "Save" disabled and say why; nothing is parsed with `parseFloat` or `Number`. The
  form sends only what the person changed; "Save" is disabled until something changed.
- A failed or `503` save keeps the form as typed and says that **nothing was changed** only when
  the answer says so (the same wording rule as the kill switch).
- Turning a switch off is the existing control, unchanged; this feature adds no way to turn one
  off or on from the alert list.
- Timestamps are shown in UTC, labelled as such.

## 4. Open points for other owners

1. **C3 (and C1):** the status of a switch (`GET /v1/kill-switch`) needs a field that says who
   set it (`person` or `system`) and, for `system`, the rule (the fixed `anomaly:<rule>` text the
   spec stores). Without it the page cannot tell the two apart.
2. **C3:** routes, to be added to `docs/api-spec-v1.md` and the contract first:
   `GET /v1/anomaly/alerts` (scope `actions:read`, newest first, a cap of 100 and a `more`
   flag; it does not wait for the paging of §4.8), `GET /v1/anomaly/settings` (same scope) and
   `PUT /v1/anomaly/settings` (a session, human, `kill_switch:write`, CSRF; idempotent by state,
   like the kill switch). They return what `listAnomalyAlerts(tx)` and `readAnomalySettings(tx)`
   (C1) return; money as strings of micro-units.
3. **C1:** the two read functions named in the agreed spec §9, with the `more` flag.

## 5. Tests (written first; Vitest and Testing Library, as the other screens)

Two tenants, two keys each, through the fake API the other screens use:

1. A's list shows A's alerts only; B's alerts and key labels never render; the key label comes
   from A's own key list.
2. `spend_rate` shows exact money from micro-units (a value above 2^53 stays exact) and its
   currency; `failure_burst` shows counts; `overage` shows no switch sentence.
3. An alert that names a switch says "Levyrail turned a kill switch on"; one that names none says
   "Only an alert"; the two sentences never swap.
4. No alerts: "No alerts in the list", never "all clear"; an error is an error, not the empty text.
5. An unknown rule is printed as sent; a null or missing field does not crash the page.
6. Settings: defaults when there is no row; the threshold table of §3 (`0`, `1.5`, `1e2`, `+5`,
   empty, `101` for a percentage, `1001` for a count: Save disabled; `1`, `100`, `1000` accepted
   where in range); Save is disabled until something changed; a `503` keeps the form and does
   not claim "nothing changed" unless the answer says it; a late answer for an older load does
   not overwrite a newer one.
7. A key without a person (an agent key's answer `wrong_principal_kind`) shows the refusal and
   keeps the form; no request to turn a switch off is ever sent by this section.

## 6. Delivery

One PR after the routes and the C1 reads merge and after the staging check: the section, the
client types from `pnpm generate`, the tests above, a short screen note in `docs/lev-019/`. The
start cut-off of 10 Jan 2027 (#278 7434341810) applies; C1's migration and the worker come first.
