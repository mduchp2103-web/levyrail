# Levyrail

Levyrail is an action control layer for AI agents that publish to WordPress. It ties a human approval to a specific draft and proposed text, then records execution, independent verification, and metered model usage in a receipt.

**Portfolio draft.** This describes the planned LEV-005 release. The local LEV-003 smoke passed on two WordPress sites. Each published once, independently verified and served its permalink. A draft edited after approval was invalidated with zero worker writes. The public demo and model-cost evidence are tracked in the [recording runbook](demo-runbook.md). [Smoke record](../lev-003/smoke-2026-11-26.md)

**Propose → approve → publish once → independently verify → receipt with cost**

An agent proposes an update to an assigned WordPress draft. An authorized client approver reviews the exact title, body, site, and post ID. The worker rechecks the approval and draft, records the attempt, and sends one publish request for that attempt. An ambiguous outcome is reconciled by reading the post, with no automatic publication retry. The receipt joins the decision, attempts, verifier evidence, and model cost through the workflow ID.

| Status axis   | What it tells you                                                                                                                                     |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Authorization | Whether the exact proposal is pending, approved, denied, rejected, expired, cancelled, or invalidated.                                                |
| Execution     | Whether publishing started and whether its outcome is known. A lost response can leave it `UNKNOWN`.                                                  |
| Verification  | Whether an independent check has run and what its evidence proves.                                                                                    |
| Cost          | Whether an operation has a reservation, pending usage, a metered cost, a reconciled cost, or a released reservation. Pending is displayed as pending. |

### What VERIFIED means

Two independent checks passed and both results were stored. An authenticated WordPress read finds the intended post published with the approved title and body, compared using Unicode NFC and LF line endings. A signed-out request to the permalink reaches a page with the expected post identity markers. These checks describe the post and URL at the recorded time. They do not establish future availability, full rendered-page equivalence, or an independent billing reconciliation. Positive evidence of a mismatch yields `FAILED`; an inconclusive check yields `UNKNOWN`.

### Why archive the tax code?

Levyrail started as a tax and settlement project and pivoted to agent action control. The planned LEV-005 move to `archive/` keeps the earlier work available for reference outside the active runtime and pnpm workspace. The action-control service reuses shared database and contract primitives.

### Run and test

Use Node.js 24 or newer, pnpm 10.28.0, and Docker Compose. From the root, prepare the local integration services:

```sh
cd infra
cp .env.example .env
# Fill in the local database passwords and CA paths per infra/README.md.
./setup-https.sh
docker compose up -d --wait
./seed-wordpress.sh 3
cd ..
```

The seed prints the location of a private directory with draft IDs and per-site credentials. See [the integration setup](../../infra/README.md) for HTTPS configuration, restricted runtime database access, and required images for the optional action-control profile.

Set `DATABASE_URL` to a local PostgreSQL 17 test database with a role that can create disposable databases for the real-PostgreSQL tests. Run the workspace checks from the repository root:

```sh
pnpm install --frozen-lockfile
pnpm lint
pnpm typecheck
pnpm test
```

### Demo and release evidence

- Demo URL: [DEMO_URL]
- Video: [VIDEO_URL]
- Release SHA: [RELEASE_SHA]
- Release CI: [CI_RUN_URL]
- [Architecture](architecture.md) · [Recording runbook](demo-runbook.md)

### What this is not

Levyrail does not hold customer funds. It makes no tax, invoice, or compliance claims.
