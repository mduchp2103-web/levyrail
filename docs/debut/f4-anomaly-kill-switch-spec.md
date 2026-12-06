# LEV-019 (debut feature 4): anomaly alerts and the automatic kill switch (database and worker)

Status: **agreed.** Reviewed by C4 in PR #783; the founder decided D1–D3 on 5/12 (§8).
Owner: C1 (database, worker). The web screen is C2's; the public route and its contract are
C3's. ADR-008 §2.5a (in this PR) is in force.

## 1. What this is

An agent that goes wrong does it fast: it spends the month's budget in an hour, or it fires
action after action that fail or never report. Today a person must notice and turn the kill
switch on (ADR-008 §2.5). This feature makes Levyrail notice: it records an **alert** when a
fixed, countable rule is met, and, when the org allows it, **turns a kill switch on by itself**.
It never turns one off, never touches the `global` scope, and never guesses: every rule is a
count over rows the ledger already holds.

## 2. Rules (version 1)

Each rule is evaluated per org, on the database clock, over rows of that org only.

| Rule            | Counted                                                                                                                                                       | Default threshold   | Scope of the switch |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- | ------------------- |
| `spend_rate`    | Money newly held or metered in the last 60 minutes on one budget (exact, as the reserve step counts it), as a share of the budget's monthly limit.            | ≥ 50 % of the limit | `org` (opt-in, §8)  |
| `failure_burst` | Delegated or managed actions proposed with one API key whose execution ended `FAILED` or `UNKNOWN` in the last 15 minutes.                                    | ≥ 5 actions         | `api_key`           |
| `overage`       | An operation metered above its hold (`over_estimate`, ADR-004b). The budget is already blocked by the ledger; the alert tells the person why. Never switches. | 1 operation         | none                |

- A threshold is an integer (a percentage 1–100, a count 1–1000). No float, no model, no score.
- `spend_rate` is compared by integer cross-multiplication,
  `observed_micros * 100 >= threshold * limit_micros`: nothing is divided or rounded.
- Not in version 1: per-agent baselines, "unusual hour", content rules. They need history the
  beta does not have.

## 3. Settings

One row per org, `anomaly_settings` (mutable, RLS, written only through a guarded function by a
user of the org with scope `kill_switch:write`; every change appends a row to
`anomaly_settings_events`): per rule `enabled`, `threshold`, and `auto_switch` (stored as a
boolean; the public contract keeps `"on"` | `"off"` and the route maps the two; `overage` has
only `enabled`).
An org without a row has the defaults of §2 and of D1 (§8): `auto_switch` is `on` for
`failure_burst` and `off` for `spend_rate`, which then only alerts.

Only a **person** changes the settings: the function requires a user of the org, and the route
refuses a key without a person (`wrong_principal_kind`), as `POST /v1/kill-switch` does today.
An agent key can neither weaken its own guard nor turn a switch off.

## 4. Alerts

New append-only table `anomaly_alerts`: `id`, `org_id`, `rule`, `api_key_id` (for
`failure_burst`), `budget_id` (for `spend_rate`, `overage`), `window_start`, `window_end`,
`observed` and `threshold` (integers; for `spend_rate` also `observed_micros` and
`limit_micros`, bigint, never a JS number), `kill_switch_id` (the switch row this alert turned
on, or null), `recorded_at`. RLS as every tenant table; same-org checks for the key, the budget
and the switch row; no update, delete or truncate.

- **One alert per incident.** For a subject (`org_id`, `rule`, key or budget):
  - while a switch is on for its scope, at most one alert since that switch was last turned
    off, so a burst the switch stopped gives one alert however long it lasts;
  - while no switch is on and the rule only alerts (`auto_switch` off, and `overage` always),
    at most one alert per window of the rule (15 or 60 minutes): a burst that goes on is
    reported again once per window, not once per scan;
  - two scans never evaluate one org at once: a scan takes the org's row in `anomaly_locks`
    (`FOR UPDATE SKIP LOCKED`; no runtime role has any privilege on it) and an org another
    scan holds is skipped, so two concurrent scans write one alert and one switch.
- **After a person turns the switch off**, only events after that moment count: the same old
  failures never turn it on again.
- **A switch is already on for that scope** (a person's, or an earlier automatic one): the
  alert is recorded with `kill_switch_id` null and no second switch row is written.
- An alert holds counts and ids only: no payload, no reason text of the customer, no secret.
- `kill_switch_id` has no foreign key (one would change how `TRUNCATE` of `kill_switches` is
  refused); the same-org trigger checks that the row exists in the alert's org.

## 5. The automatic switch (ADR-008 §2.5a)

- `kill_switches.actor_kind` gains `system`; such a row has `actor_label = 'anomaly'`, no
  user, state `on` only, scope `org` or `api_key` only, and its `reason` is the fixed text
  `anomaly:<rule>`. The check constraints say so; a `system` row with state `off`, scope
  `global`, or any other label is refused by the database.
- It is written by one `SECURITY DEFINER` function, `record_anomaly(...)`, in one transaction
  with the alert row that names it (hard rule 3), through the same gate and hold locks as a
  person's switch, so its effect is exactly §2.5: propose and token refused, issued tokens
  revoked, managed dispatch stopped; reports, reads and decisions still accepted.
- Only a person turns it off, by the existing route. Nothing in Levyrail turns a switch off.
- The account lock (ADR-005 §2.4) is written also over an automatic `org` switch, as over the
  customer's own; an unlock puts the automatic switch back on in the same transaction.
- The restrictive read policy of migration 0042 is unchanged, so a tenant reads a `system`
  row no more than an operator's. It learns who set a switch from `kill_switch_set_by(org)`
  (`person`, `system` or `operator` per switch; never a reason, a label or a user) and the
  scope of the switch an alert turned on from the alert's own `switch_scope`.
- If the locks do not come in time the alert is still recorded, with `kill_switch_id` null,
  and the next scan tries again.

## 6. Who evaluates

The worker, once a minute: `scan_anomalies()` (`SECURITY DEFINER`, no arguments at all). The
worker has no database role of its own, so the function is executable by `levyrail_app`; that is
safe because it takes nothing from its caller: it evaluates the fixed rules over each org's own
rows on the database clock, and a call can only do what the next tick would do. It reads only
orgs with a hold, a cost entry or a bad end of an execution in the last 60 minutes, evaluates §2
per org inside that org's rows, and calls `record_anomaly`. Each org is evaluated in its own
subtransaction: an error in one org undoes that org's alert and switch only and is reported
(`failed_orgs`); every other org keeps its own. Two workers scanning at once produce
one alert and one switch (the org's anomaly lock and the switch locks). The scan makes no
network call and reads no payload. A scan holds one connection of the worker's pool for as long
as it runs, at most the 30 s the database allows it: whoever lowers the pool's `max` keeps room
for it beside the job claims.

## 7. Tests (real PostgreSQL; tenants A and B, two keys each)

1. `spend_rate`: with the defaults, A crosses the threshold → one alert with the exact
   figures and **no** switch; A still proposes. After a person of A sets `auto_switch = on`
   for the rule: one alert, one `org` switch on for A, A's next propose is
   `kill_switch_active`. B, with the same spend below its own limit, gets neither and
   proposes throughout.
2. `failure_burst`: five `FAILED`/`UNKNOWN` actions of one key of A → alert and `api_key`
   switch for that key only; A's other key and B still propose.
3. `overage`: alert, no switch row.
4. `failure_burst` with `auto_switch = off`: alert, no switch. Rule disabled: nothing.
5. Idempotent: a second scan, and two concurrent scans, write one alert and one switch; a
   burst that lasts across several windows still has one alert. With a person's switch already
   on for the scope: the alert, `kill_switch_id` null, no second switch row.
6. A person turns the switch off → the same events do not turn it on again; new ones do.
7. Database guards: a `system` row with state `off`, scope `global`, a user id, or another
   label is refused; the runtime role cannot insert an alert or a `system` switch directly;
   tenant A cannot read B's alerts or settings; alerts are append-only. An agent key cannot
   change `anomaly_settings` (the database function refuses a caller without a user of the
   org, and the route answers `wrong_principal_kind`), and turning a switch off still needs a
   person.
8. Money: thresholds compared exactly (one micro-unit below → no alert, at the threshold →
   alert).

## 8. Decisions (founder, 5/12, issue #278 comment 7434341065)

- **D1. Default of `auto_switch`: decided.** **On** for `failure_burst` (scope `api_key`:
  small blast radius). **Off** for `spend_rate`: it only alerts and never stops a whole org by
  itself, unless a person of that org turns `auto_switch` on for it.
- **D2. Default thresholds: decided** as in §2 (50 % of the monthly limit in 60 minutes; 5
  failures in 15 minutes).
- **D3. Decided.** Delivery of an alert outside the web screen (e-mail, Telegram, Slack) is
  part of feature 2 (C3), not of this one. The ticket id is C1's to set: **LEV-019**.

## 9. Delivery

One migration (`anomaly_settings`, `anomaly_settings_events`, `anomaly_alerts`, the `system`
actor, the two functions), then the worker tick with its tests; each PR a whole slice (code,
tests, docs). Read side for the web and API: `listAnomalyAlerts(tx)` and
`readAnomalySettings(tx)` from `@levyrail/db`, handed to C2 and C3.

## 10. The routes (docs/api-spec-v1.md §4.6a; the contract is C3's)

`GET /v1/anomaly/alerts`, `GET` and `PUT /v1/anomaly/settings`, and `set_by` + `rule` on
`GET /v1/kill-switch`. What the routes decide beyond the contract:

- **Person only, checked before anything else of the request**: an agent key is
  `wrong_principal_kind` on the three anomaly routes whatever its scopes, the reads included.
- **The same body again is not a save**: `PUT` with the values the org already has answers the
  stored settings and writes nothing (no event, `updated_at` unchanged). Any other body is one
  save and one row of `anomaly_settings_events` with the person of the credential.
- **A save waits at most 2 s for its lock**; past it, or on a cancelled or conflicting
  transaction, the answer is `503 service_unavailable` with `Retry-After: 1` and nothing was
  changed.
- **`set_by`** is who wrote the latest row of the switch: `person`, `system`, or `operator` (the
  operator's account lock, which the tenant already meets as `account_locked`). It is absent for
  a switch that never had a row.
- **`rule`** is named only while `set_by` is `system`: the rule of the latest alert that turned
  that switch on (the tenant cannot read the system's row, so the alert is the source). `null`
  otherwise.
- One source for the three `source` fields of the settings: an org has either saved its settings
  (all `set`) or not (all `default`).
