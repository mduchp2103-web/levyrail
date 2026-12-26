// REAL POSTGRES: the exact text of the private receipt's JSON for one fixed action, in two tenants. The
// receipt is a file of the evidence pack and is hashed there (ADR-034 §4.2), so its members, their order
// and their values must not change by accident, for example when the builder moves. Only what each run
// makes anew is replaced: an id by `#n`, a hash by `~n`, both numbered by
// first use, and a time by `@`: two of them may fall in one millisecond.
import { withOrgSnapshot } from "@levyrail/db";
import { afterAll, beforeAll, expect, it } from "vitest";
import { delegatedTenant } from "../../../packages/db/test/delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { createApp } from "../src/index.js";
import { buildReceipt } from "../src/receipt-json.js";
import { PEPPER } from "./actions-harness.js";
import { verifiedAction } from "./verified-action.js";

const ISS = "https://api.receipt-bytes.example";
const KID = "lr-202612-02d449a3";

// prettier-ignore
const UNSIGNED = [
  '"schema":"levyrail.receipt.v1","receipt_id":"rcpt_#1","action_id":"#1",',
  '"workflow_id":null,"type":"http.request","execution_mode":"delegated",',
  '"sandbox":false,"evidence_level":"verified","target":{"kind":"generic"},',
  '"snapshot":{"schema":"levyrail.action.v1","hash":"~1","content":{"org_id":"#2","schema":"levyrail.action.v1","target":{"url":"https://api.example.com/v1/orders","host":"api.example.com"},"payload":{"url":"https://api.example.com/v1/orders","method":"POST","summary":"Create order 1234","verification":{"url":"https://shop.example.com/orders/1234","check":"http_check","expect":{"status":200}}},"agent_id":"#3","estimate":{"basis":"customer_estimate","state":"known","currency":"USD","amount_micros":"1000"},"client_id":"#2","expires_at":"@","action_type":"http.request","execution_mode":"delegated","payload_schema":"levyrail.http_request.v1"},',
  '"erased_at":null},"policy":{"version":null,"decision":"REQUIRE_APPROVAL",',
  '"matched_rules":[],"document_hash":null,"reason":"no_policy"},',
  '"authorization":{"status":"AUTHORIZED","expires_at":"@","approval":{"decision":"approve","snapshot_hash":"~1","approver":{"user_id":"#4","display_name":"Approver"},"decided_at":"@"}},',
  '"execution":{"status":"SUCCEEDED","closed_at":"@","reconciliation_pending":false,',
  '"manual_check_required":false,"attempts":[],"report":{"outcome":"succeeded","late":false,"external_action_id":null,"reported_at":"@"},',
  '"token":{"issued_at":"@","expires_at":"@","state":"redeemed"}},',
  '"verification":{"status":"VERIFIED","planned_checks":["http_check"],',
  '"results":[{"result_id":"#5","check":"http_check","result":"pass","checked_at":"@","evidence":{"fetched_at":"@","url":"https://shop.example.com/orders/1234","final_url":"https://shop.example.com/orders/1234","redirects":[],"http_status":200,"address_class":"public","body_bytes":10,"body_sha256":"~2","expected":{"status":200,"body_contains":false,"body_sha256":false},"checks":{"status":true,"body_contains":null,"body_sha256":null},"error":null}}]},',
  '"cost":{"currency":"USD","lines":[{"kind":"action","operation_id":"#6","cost_status":"PENDING","amount":{"state":"pending","reserved_micros":"1000"},"estimated":{"state":"known","amount_micros":"1000","basis":"customer_estimate"},"reserved":{"state":"known","amount_micros":"1000","basis":"customer_estimate"},"metered":{"state":"pending"},"reconciled":{"state":"not_applicable","note":"no_billing_source"}}],',
  '"total":{"state":"pending","known_micros":"0"}},"vat":null,"events":[{"seq":1,"axis":"authorization","from":"PENDING","to":"AUTHORIZED","actor":{"kind":"user","id":"#4"},"source":"approval","reason":null,"occurred_at":"@"},',
  '{"seq":2,"axis":"execution","from":"NOT_STARTED","to":"DISPATCHING","actor":{"kind":"system","id":null},"source":"token","reason":null,"occurred_at":"@"},',
  '{"seq":3,"axis":"execution","from":"DISPATCHING","to":"SUCCEEDED","actor":{"kind":"system","id":null},"source":"report","reason":null,"occurred_at":"@"},',
  '{"seq":4,"axis":"verification","from":"NOT_CHECKED","to":"VERIFIED","actor":{"kind":"system","id":null},"source":"verifier","reason":null,"occurred_at":"@"}]',
].join("");
// prettier-ignore
const SIGNING = [
  ',"signatures":[{"receipt_version":1,"kid":"lr-202612-02d449a3","jws":"eyJhbGciOiJFZERTQSIsImtpZCI6ImxyLTIwMjYxMi0wMmQ0NDlhMyIsInR5cCI6ImxldnlyYWlsLXJlY2VpcHQrandzIn0.eyJ0YXJnZXQiOnsiaG9zdCI6ImFwaS5leGFtcGxlLmNvbSJ9fQ.IiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIg","signed_at":"@"}],',
  '"unsigned_reason":"not_signed_yet"',
].join("");

const fixed = (s: string): string => {
  const seen = [new Map<string, string>(), new Map<string, string>()];
  const n = (i: number, mark: string) => (x: string) => {
    const m = seen[i] ?? new Map<string, string>();
    const v = m.get(x) ?? `${mark}${String(m.size + 1)}`;
    m.set(x, v);
    return v;
  };
  return s
    .replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, n(0, "#"))
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g, "@")
    .replace(/\b[0-9a-f]{64}\b/g, n(1, "~"));
};

describePg("the receipt's JSON, byte for byte (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: ReturnType<typeof createApp>;
  beforeAll(async () => {
    pgx = await freshPostgres();
    await pgx.adminPool.query("select add_receipt_signing_key($1, $2, $3)", [
      KID,
      Buffer.alloc(32, 0x11),
      ISS,
    ]);
    app = createApp({ db: pgx.app, apiKey: { pepper: PEPPER }, receiptIssuer: ISS });
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("is the pinned text, in each tenant, with and without an issuer", async () => {
    for (const label of ["Rb one", "Rb two"]) {
      const t = await delegatedTenant(pgx, "Rb", 1_000_000n, { personOwner: true });
      const id = await verifiedAction(pgx, app, t, KID);
      const read = (issuer: string | null) =>
        withOrgSnapshot(pgx.app, t.org, (tx) => buildReceipt(tx, t.org, id, "USD", issuer));
      expect(fixed(JSON.stringify(await read(null))), label).toBe(`{${UNSIGNED}}`);
      expect(fixed(JSON.stringify(await read(ISS))), label).toBe(`{${UNSIGNED}${SIGNING}}`);
    }
  });
});
