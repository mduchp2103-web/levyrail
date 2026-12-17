import { describe, it } from "vitest";

// The DB batch and attempt suites cover membership, late receipts and one live attempt.
// Enable the remaining ADR-023 (#1364) cases as the verifier, worker and API ship.
describe("receipt anchor proofs (ADR-023)", () => {
  it.todo("#1364 verifies the shared TS and Python vectors offline for every supported verdict");
  it.todo("#1364 rejects a proof whose receipt leaf or sibling order was changed");
  it.todo("#1364 rejects shorter and longer inclusion paths and an out-of-range leaf index");
  it.todo("#1364 keeps leaf and internal-node hashing in distinct domains");
  it.todo("#1364 distinguishes not yet anchored from an invalid proof and a confirmed anchor");
  it.todo(
    "#1364 compares the same database root with independently finalized Base and Solana records",
  );
  it.todo("#1364 keeps an uncertain chain unconfirmed and bounds provider retries");
  it.todo(
    "#1364 resumes an interrupted worker without missing leaves or sending a duplicate transaction",
  );
  it.todo("#1364 limits chain records to permitted root metadata");
  it.todo(
    "#1364 keeps wallet signing material out of logs, errors, readiness and receipt responses",
  );
  it.todo(
    "#1364 returns only the action's own proofs, with sibling hashes and no neighboring receipt data",
  );
  it.todo(
    "#1364 returns key_revoked_anchored_before only for an independently checked anchor before untrusted_from, and key_revoked between untrusted_from and revoked_at",
  );
});
