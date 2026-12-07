# C2 handoff, 7 Dec 2026

Scripts used for the staging verification (no secrets inside; they read local `state.json`, which is NOT committed: it held session cookies and agent keys, and is gone with the old machine; make a fresh one by signing in again).
- `scripts/shim/shim.mjs`: local forwarder 127.0.0.1:18080 (API host requests get the E2E secret from the sandbox proxy; the rest go to the dashboard origin). Start: `NODE_USE_ENV_PROXY=1 NODE_EXTRA_CA_CERTS=/root/.ccr/ca-bundle.crt NO_PROXY=127.0.0.1,localhost node shim.mjs`.
- `scripts/manual/*.mjs`: the §2–§4 manual journey steps of `docs/progress/2026-12-07-staging-evidence.md`.
- `drafts/`: PR #879 body, the #878 issue body, `app-ts.patch` (the app.ts hunk of #873, already merged).
