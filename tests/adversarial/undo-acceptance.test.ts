import { describe, it } from "vitest";

// ADR-020 §§2, 3.5 and 3.6 already have runnable coverage on the implemented undo route:
// apps/api/test/undo-route.pg.test.ts and apps/api/test/undo-route-delegated.pg.test.ts.
// tests/contract/undo-contract.test.ts covers the request body. packages/db/test/undo-original.pg.test.ts
// covers the live-undo constraint, including an unconfirmed verification, and the approval policy.
// packages/db/test/undo-dispatch.pg.test.ts covers read-only reconciliation after an unknown outcome.
describe("undo integration still pending (ADR-020)", () => {
  it.todo(
    "ADR-020 §§2.1 and 2.6 leaves both organizations' action, budget and receipt unchanged after a refused cross-organization undo when the shared snapshot fixture is available",
  );
  it.todo(
    "ADR-020 §7 D-u3 records a human proposer's self-approval in the action view when the approval and action view fixture is shared",
  );
  it.todo(
    "ADR-020 §§2.3 and 2.5 refuses a second undo after unconfirmed verification without dispatching another reversal when the API and worker lifecycle fixture is shared",
  );
  it.todo(
    "ADR-020 §§2.7 and 3.6 signs undo receipts as levyrail.signed_receipt.v2 with undoes, without undone_by, when the v2 signer ships",
  );
  it.todo(
    "ADR-020 §2.7 preserves the schema and canonical bytes of v1 receipts when the v2 signer ships",
  );
  it.todo(
    "ADR-020 §3.6 verifies signed v1 and v2 receipts offline in TypeScript and Python when both SDKs support v2",
  );
  it.todo(
    "ADR-020 §3.6 returns the specified unsupported-schema verdict from a v1-only verifier when a signed v2 fixture is published",
  );
});
