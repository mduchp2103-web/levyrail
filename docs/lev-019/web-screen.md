# LEV-019 web screen: Alerts on "Usage and kill switch"

Spec: `docs/debut/f4-anomaly-web-spec.md`. Code: `apps/web/src/AnomalyAlerts.tsx`, `apps/web/src/anomaly.ts`;
tests: `apps/web/test/anomaly-alerts.test.tsx`.

- The section sits under the kill switch on `/usage` and reads `GET /v1/anomaly/alerts` and
  `GET /v1/anomaly/settings`; it saves the whole object with `PUT /v1/anomaly/settings`.
- Who turned a switch on (`set_by`, `rule`) is shown next to the workspace switch and each key's
  switch; with no `set_by` nothing is said.
- A `503 service_unavailable` after a save is shown as "No clear answer arrived", not "Settings
  not changed" (spec §3, as amended after C3's answer on #278 7537195342). The API's time budget (`apps/api/src/app.ts`) answers
  the same status and code while the save may still commit, so the code does not prove that nothing
  changed (hard rule 5). The read after the save shows what is stored.
- After every save the settings are read again; the form keeps what was typed, and the message says
  whether the values shown are the server's or could not be read again.
