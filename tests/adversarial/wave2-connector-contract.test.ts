import { describe, it } from "vitest";

// Shared requirements from docs/connectors/TEMPLATE.md §2 and §5 (#1312).
// Each provider's published interface supplies its exact paths and error enums.
const providers = [
  ["WooCommerce", false],
  ["Ghost", false],
  ["Google Sheets", false],
  ["Google Docs", false],
  ["Google Drive drive.file", true],
  ["Airtable", false],
  ["HubSpot", false],
  ["Mailchimp", true],
  ["QuickBooks", true],
] as const;

describe.each(providers)("%s connector (#1311, #1312)", (_provider, writableGrant) => {
  it.todo("#1312 enforces the two-tenant and two-provider-account boundary");
  it.todo("#1312 records verification only from an independent read-only request");
  it.todo("#1312 reports each closed spec result and error code");
  it.todo(
    "#1312 keeps credentials and private content out of logs, errors, receipts and responses",
  );
  it.todo("#1312 fails closed when refresh expires or is revoked");
  it.todo("#1312 caps retries after a provider 429 or other transient failure");
  it.todo("#1312 stops queued work when the connection is revoked");

  if (writableGrant) {
    it.todo("#1312 rejects POST, PUT, PATCH and DELETE before any provider request is sent");
    it.todo("#1312 confines reads to the fixed method and path allowlist");
    it.todo("#1312 prevents pagination, redirects and base URL changes from leaving the allowlist");
  }
});

describe.each(["Teams", "Discord"])("%s approval channel (#278, F2)", () => {
  it.todo("#278 binds the approval to its tenant, channel, message and authenticated person");
});

// KSeF is explicitly deferred to its own ADR by TEMPLATE.md §1.
