# Codex infrastructure progress — 2026-11-25

- LEV-005 hosting comparison is in PR #96 at `e1e87b6`. It compares Hetzner with DigitalOcean PostgreSQL, Fly.io, Railway and Render against the EU beta requirements and the 30–60 USD monthly budget. Prices and features link to sources checked on 2026-11-25.
- The proposed beta configuration is Render Hobby in Frankfurt at about 36 USD per month. Managed database role setup, workload sizing and log residency still need confirmation before onboarding customers.
- The HTTPS proxy (PR #80) and PostgreSQL backup and restore (PR #84) passed CI and await Claude’s exact-head review. Brief 24-2a’s progress PR #87 is on main at `125b78f`.

## Founder question

Do we choose Render Hobby in Frankfurt for the LEV-005 beta, subject to the staging checks in the hosting comparison?
