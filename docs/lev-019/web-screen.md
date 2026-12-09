# LEV-019 web screen: Alerts on "Usage and kill switch"

Spec: `docs/debut/f4-anomaly-web-spec.md`. Code: `apps/web/src/AnomalyAlerts.tsx`, `apps/web/src/anomaly.ts`;
tests: `apps/web/test/anomaly-alerts.test.tsx`.

- The section sits under the kill switch on `/usage` and reads `GET /v1/anomaly/alerts` and
  `GET /v1/anomaly/settings`; it saves the whole object with `PUT /v1/anomaly/settings`.
- Who turned a switch on (`set_by`, `rule`) is shown next to the workspace switch and each key's
  switch; with no `set_by` nothing is said.
- **One deviation from spec §3:** a `503 service_unavailable` after a save is shown as "No clear
  answer arrived", not "Settings not changed". The API's time budget (`apps/api/src/app.ts`) answers
  the same status and code while the save may still commit, so the code does not prove that nothing
  changed (hard rule 5). The page can say "not changed" for the lock wait once the API gives it a
  code of its own (proposal on #278).
- After every save the settings are read again; the form keeps what was typed, and the message says
  whether the values shown are the server's or could not be read again.
