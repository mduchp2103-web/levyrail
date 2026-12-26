// A delegated `http.request` action that is really VERIFIED, for tests that read its whole receipt.
import { randomUUID } from "node:crypto";
import {
  actionEvents,
  actions,
  createApiKey,
  issueExecutionToken,
  jobs,
  verificationResults,
  withOrg,
} from "@levyrail/db";
import { eq, sql } from "drizzle-orm";
import { expect } from "vitest";
import { T0, hex } from "../../../packages/db/test/action-fixtures.js";
import {
  type DelegatedTenant,
  reportDelegated,
} from "../../../packages/db/test/delegated-fixtures.js";
import type { FreshPostgres } from "../../../packages/db/test/pg.js";
import type { createApp } from "../src/index.js";
import { PEPPER, call } from "./actions-harness.js";

const URL_ = "https://api.example.com/orders/1234";

/** Proposed and approved through the API, then reported and verified as the worker records it; signed
 * once by `kid` with fixed bytes (setup only, with the triggers off) unless it is null. */
export const verifiedAction = async (
  pgx: FreshPostgres,
  app: ReturnType<typeof createApp>,
  t: DelegatedTenant,
  kid: string | null,
): Promise<string> => {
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
      verification: {
        check: "http_check",
        url: URL_,
        expect: { status: 200, body_contains: "1234" },
      },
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
        expected: { status: 200, body_contains: true, body_sha256: false },
        checks: { status: true, body_contains: true, body_sha256: null },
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
  if (kid === null) return s.action;
  await pgx.admin.transaction(async (tx) => {
    await tx.execute(sql`set local session_replication_role = replica`);
    await tx.execute(sql`insert into receipt_signatures (id, org_id, action_id, receipt_version, kid, payload,
        payload_sha256, signature, basis_event_seq, basis_report_count, signed_at)
      values (gen_random_uuid(), ${t.org}::uuid, ${s.action}::uuid, 1, ${kid},
        convert_to('{"target":{"host":"api.example.com"}}', 'UTF8'), sha256('{"target":{"host":"api.example.com"}}'),
        decode(repeat('22', 64), 'hex'), 1, 0, ${T0.toISOString()}::timestamptz)`);
  });
  return s.action;
};
