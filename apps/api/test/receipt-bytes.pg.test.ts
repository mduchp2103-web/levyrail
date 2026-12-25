// REAL POSTGRES: the exact text of the private receipt's JSON for one fixed action, in two tenants. The
// receipt is a file of the evidence pack and is hashed there (ADR-034 §4.2), so its members, their order
// and their values must not change by accident, for example when the builder moves. Only what each run
// makes anew is replaced: an id by `#n`, a hash by `~n`, both numbered by
// first use, and a time by `@`: two of them may fall in one millisecond.
import { randomUUID } from "node:crypto";
import {
  actionEvents,
  actions,
  createApiKey,
  issueExecutionToken,
  jobs,
  verificationResults,
  withOrg,
  withOrgSnapshot,
} from "@levyrail/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { T0, hex } from "../../../packages/db/test/action-fixtures.js";
import {
  type DelegatedTenant,
  delegatedTenant,
  reportDelegated,
} from "../../../packages/db/test/delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { createApp } from "../src/index.js";
import { buildReceipt } from "../src/receipt-json.js";
import { PEPPER, call } from "./actions-harness.js";

const ISS = "https://api.receipt-bytes.example";
const URL_ = "https://shop.example.com/orders/1234";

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
    .replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, "@")
    .replace(/\b[0-9a-f]{64}\b/g, n(1, "~"));
};

describePg("the receipt's JSON, byte for byte (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: ReturnType<typeof createApp>;
  beforeAll(async () => {
    pgx = await freshPostgres();
    await pgx.adminPool.query("select add_receipt_signing_key($1, $2, $3)", [
      "lr-202612-02d449a3",
      Buffer.alloc(32, 0x11),
      ISS,
    ]);
    app = createApp({ db: pgx.app, apiKey: { pepper: PEPPER }, receiptIssuer: ISS });
  });
  afterAll(async () => {
    await pgx.close();
  });

  const made = async (t: DelegatedTenant): Promise<string> => {
    const agent = await createApiKey(pgx.admin, t.org, ["actions:write", "actions:read"], {
      pepper: PEPPER,
      agentId: t.agent,
    });
    const human = await createApiKey(pgx.admin, t.org, ["approvals:decide", "actions:read"], {
      pepper: PEPPER,
      userId: t.user,
    });
    const body = {
      type: "http.request",
      payload: {
        method: "POST",
        url: "https://api.example.com/v1/orders",
        summary: "Create order 1234",
        verification: { check: "http_check", url: URL_, expect: { status: 200 } },
      },
      estimate: { amount_micros: "1000", currency: "USD" },
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    };
    const proposed = await call(app, "POST", "/v1/actions", agent.key, body, `k-${t.org}`);
    expect(proposed.status).toBe(201);
    const p = (await proposed.json()) as { action_id: string; snapshot_hash: string };
    const decided = await call(app, "POST", `/v1/approvals/${p.action_id}/decision`, human.key, {
      decision: "approve",
      snapshot_hash: p.snapshot_hash,
    });
    expect([200, 201]).toContain(decided.status);
    const s = { org: t.org, key: agent.id, action: p.action_id, op: "", tokenId: randomUUID(), tokenHash: hex(`token:${p.action_id}`) }; // prettier-ignore
    await withOrg(pgx.app, t.org, (tx) =>
      issueExecutionToken(tx, {
        actionId: s.action,
        tokenId: s.tokenId,
        apiKeyId: agent.id,
        kid: "k1",
        tokenHash: s.tokenHash,
        expiresAt: new Date(Math.floor(Date.now() / 1000) * 1000 + 300_000),
        idempotencyKey: `issue:${s.action}`,
      }),
    );
    await reportDelegated(pgx.app, s, "succeeded");
    await withOrg(pgx.admin, t.org, async (tx) => {
      const id = randomUUID();
      const [job] = await tx
        .insert(jobs)
        .values({ orgId: t.org, kind: "verify", actionId: s.action, runAfter: T0 })
        .returning();
      await tx.insert(verificationResults).values({
        id,
        orgId: t.org,
        actionId: s.action,
        jobId: job?.id ?? "",
        check: "http_check",
        result: "pass",
        addressClass: "public",
        evidence: {
          fetched_at: T0.toISOString(),
          url: URL_,
          final_url: URL_,
          redirects: [],
          http_status: 200,
          body_bytes: 10,
          body_sha256: "ab".repeat(32),
          expected: { status: 200 },
          checks: { status: true, body_contains: null, body_sha256: null },
          error: null,
        },
        checkedAt: T0,
      });
      const [a] = await tx.select().from(actions).where(eq(actions.id, s.action));
      await tx.insert(actionEvents).values({
        orgId: t.org,
        actionId: s.action,
        axis: "verification",
        fromStatus: a?.verificationStatus ?? "",
        toStatus: "VERIFIED",
        actorKind: "system",
        source: "verifier",
        data: { results: [id] },
        occurredAt: T0,
      });
      await tx.execute(sql`select finish_job(${job?.id ?? ""}::uuid, 'cancelled', null)`);
    });
    // Setup only, with the triggers off: a stored signature of fixed bytes.
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(sql`insert into receipt_signatures (id, org_id, action_id, receipt_version, kid, payload,
          payload_sha256, signature, basis_event_seq, basis_report_count, signed_at)
        values (gen_random_uuid(), ${t.org}::uuid, ${s.action}::uuid, 1, 'lr-202612-02d449a3',
          convert_to('{"target":{"host":"api.example.com"}}', 'UTF8'), sha256('{"target":{"host":"api.example.com"}}'),
          decode(repeat('22', 64), 'hex'), 1, 0, ${T0.toISOString()}::timestamptz)`);
    });
    return s.action;
  };

  it("is the pinned text, in each tenant, with and without an issuer", async () => {
    for (const label of ["Rb one", "Rb two"]) {
      const t = await delegatedTenant(pgx, "Rb", 1_000_000n);
      const id = await made(t);
      const read = (issuer: string | null) =>
        withOrgSnapshot(pgx.app, t.org, (tx) => buildReceipt(tx, t.org, id, "USD", issuer));
      expect(fixed(JSON.stringify(await read(null))), label).toBe(`{${UNSIGNED}}`);
      expect(fixed(JSON.stringify(await read(ISS))), label).toBe(`{${UNSIGNED}${SIGNING}}`);
    }
  });
});
