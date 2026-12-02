// Issue #458: the API pools send their own idle-in-transaction limit when they connect, and a
// value sent at connect time replaces the role's default. So the most the API sends must be the
// limit the release job gives the runtime login roles (issue #435): one number in two packages
// that cannot import each other, compared here. Two-tenant data: N/A (configuration only).
import { expect, it } from "vitest";
import { IDLE_IN_TRANSACTION_MAX_MS } from "../../apps/api/src/main.js";
import { RUNTIME_LIMITS } from "../../apps/migrate/src/config.js";

it("the API's cap on idle-in-transaction is the runtime roles' own limit", () => {
  expect(`${String(IDLE_IN_TRANSACTION_MAX_MS / 1000)}s`).toBe(
    RUNTIME_LIMITS.idle_in_transaction_session_timeout,
  );
});
