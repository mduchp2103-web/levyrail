import { describe, it } from "vitest";

// ADR-020 §§2, 3.5, 3.6, 5 and 7. Activate route cases only on implemented OpenAPI.
describe("undo authorization and tenant scope", () => {
  it.todo("lets an agent propose an undo for its own reversible action");
  it.todo(
    "returns the same 404 for another agent's action in the same org, an action in a different org, and a nonexistent ID",
  );
  it.todo("prevents a cross-tenant undo from changing either tenant's action, budget, or receipt");
  it.todo("lets a session approver or human key undo a managed cms.unpublish_post target");
  it.todo(
    "refuses a session approver or human key undo on a delegated action with 409 not_undoable and agent_must_propose",
  );
});

describe("undo request and idempotency", () => {
  it.todo("accepts an empty object or a one-line summary of 1–500 characters");
  it.todo(
    "returns 400 for unknown fields, wrong types, blank or multiline summaries, and an overlong summary",
  );
  it.todo("requires Idempotency-Key and refuses the user: prefix for an agent key");
  it.todo("returns the same result for a repeat of the same key and body");
  it.todo("returns 409 idempotency_key_mismatch for the same key with a different body");
  it.todo("returns 409 undo_exists for two distinct keys against an original with a live undo");
});

describe("undo approval and execution", () => {
  it.todo("requires approval even under a matching ALLOW policy");
  it.todo("blocks undo under each of kill switch, exhausted budget, and policy DENY");
  it.todo("lets a human proposer self-approve and records that fact in the action view");
  it.todo(
    "keeps an executed undo live after FAILED or UNKNOWN verification, refuses a second undo, and never triggers another reversal",
  );
});

describe("undo receipt signing", () => {
  it.todo("signs undo receipts as levyrail.signed_receipt.v2 with undoes and without undone_by");
  it.todo("preserves the v1 schema and canonical bytes for every other receipt");
  it.todo("verifies signed v1 and v2 receipts offline in TypeScript and Python");
  it.todo("returns the specified unsupported-schema verdict when a v1-only verifier checks v2");
});
