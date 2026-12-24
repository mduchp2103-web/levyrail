// REAL POSTGRES: the TypeScript side of verify only (ADR-032 §3.2–§3.5, migrations 0151–0154). Two
// tenants. The route side runs in the credential's org (`withOrg`) and maps each refusal to a typed
// error; the read never shows the payload, its hashes or the idempotency key, and another org's
// verification is not found. The worker side claims and records; a lost claim is 55P03. No error
// message carries a query parameter.
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type CreateVerificationInput,
  VerificationDbError,
  VerificationRefused,
  claimVerificationJobs,
  createVerification,
  recordVerificationRead,
  uuidv7,
  verificationOf,
  withOrg,
} from "../src/index.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";
import { H, H2, type Org, verificationWorld } from "./verification-fixtures.js";

describePg("verify only from TypeScript (0151–0154, real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: ReturnType<typeof verificationWorld>;
  beforeAll(async () => {
    pgx = await freshPostgres();
    w = verificationWorld(pgx, "Vt");
  });
  afterAll(async () => {
    await pgx.close();
  });

  const input = (o: Org, over: Partial<CreateVerificationInput> = {}): CreateVerificationInput => ({
    id: uuidv7(),
    orgId: o.org,
    agentId: o.agent,
    apiKeyId: o.keys[0],
    userId: null,
    type: "notion.create_page",
    provider: "notion",
    accountId: o.notion,
    objectId: "obj-1",
    since: new Date(Date.now() - 60_000),
    tier: "lite",
    wait: "sync",
    external: { source: "n8n" },
    idempotencyKey: `k-${randomUUID()}`,
    requestSha256: H,
    expectedSha256: H,
    payload: { title: "Launch notes secret-payload-text" },
    maxPerDay: 1_000_000,
    ...over,
  });
  const create = (session: Org, i: CreateVerificationInput) =>
    withOrg(pgx.app, session.org, (tx) => createVerification(tx, i));
  /** As the session's agent by default; `{ agentId: null }` is a person of the org. */
  const read = (
    session: Org,
    id: string,
    reader: { agentId: string | null } = { agentId: session.agent },
  ) => withOrg(pgx.app, session.org, (tx) => verificationOf(tx, id, reader));
  const refusal = (p: Promise<unknown>) =>
    p.then(
      () => "stored",
      (e: unknown) => (e instanceof VerificationRefused ? e.refusal : e),
    );

  it("create: the id, a replay answered with the first id, and each refusal typed", async () => {
    const [a, b] = await w.pair();
    const i = input(a);
    expect(await create(a, i)).toEqual({ verificationId: i.id, replayed: false });
    expect(await create(a, { ...i, id: uuidv7() })).toEqual({
      verificationId: i.id,
      replayed: true,
    });
    expect(await refusal(create(a, { ...i, id: uuidv7(), requestSha256: H2 }))).toBe("idempotency_key_mismatch"); // prettier-ignore
    const sandbox = await w.key(a, { agent: a.agent, sandbox: true });
    expect(await refusal(create(a, input(a, { apiKeyId: sandbox })))).toBe(
      "sandbox_not_verifiable",
    );
    const viewer = await w.person(a, "viewer");
    expect(await refusal(create(a, input(a, { agentId: null, apiKeyId: null, userId: viewer })))).toBe("insufficient_role"); // prettier-ignore
    expect(await refusal(create(a, input(a, { since: new Date(Date.now() + 86_400_000) })))).toBe("invalid_since"); // prettier-ignore
    // another org's account, or another org named in A's session: not found, one answer
    expect(await refusal(create(a, input(a, { accountId: b.notion })))).toBe("not_found");
    expect(await refusal(create(a, input(b)))).toBe("not_found");
    // a key that is not the agent's is a database error with its code, never a refusal
    const e = await create(a, input(a, { apiKeyId: b.keys[0] })).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(VerificationDbError);
    expect((e as VerificationDbError).code).toBe("42501");
    expect((e as Error).message).toBe("create_verification failed");
  });

  it("read: the caller's org only, no payload, hash or key; the checks and the verdict once recorded", async () => {
    const [a, b] = await w.pair();
    const i = input(a);
    await create(a, i);
    const v = await read(a, i.id);
    expect(v).toMatchObject({ id: i.id, agentId: a.agent, state: "reading", verdict: null, external: { source: "n8n" }, checks: [] }); // prettier-ignore
    const shown = JSON.stringify(v);
    for (const hidden of ["secret-payload-text", i.idempotencyKey, H])
      expect(shown).not.toContain(hidden);
    expect(await read(b, i.id)).toBeNull();
    expect(await read(a, randomUUID())).toBeNull();
    // the worker claims and records a pass
    const jobs = (await claimVerificationJobs(pgx.worker, 100, 60)).filter((j) => j.verificationId === i.id); // prettier-ignore
    expect(jobs).toHaveLength(1);
    const [job] = jobs;
    expect(job).toMatchObject({ orgId: a.org, provider: "notion", tier: "lite", payload: { title: "Launch notes secret-payload-text" } }); // prettier-ignore
    const checkedAt = new Date();
    const earlier = new Date(checkedAt.getTime() - 1_000);
    const recorded = await recordVerificationRead(pgx.worker, { jobId: job?.jobId ?? "", claimToken: job?.claimToken ?? "" }, {
      checks: [{ check: "title", result: "pass", code: null, evidence: { title_sha256: "x" }, checkedAt }, { check: "status", result: "pass", code: null, evidence: { status: "published" }, checkedAt: earlier }],
      verdict: "VERIFIED", code: null, failed: null, matchedBy: "reported", objectKey: null,
    }); // prettier-ignore
    expect(recorded).toEqual({ outcome: "done", duplicateOf: null });
    expect(await read(a, i.id)).toMatchObject({
      state: "done",
      verdict: "VERIFIED",
      code: null,
      matchedBy: "reported",
      // in the order they were recorded (each row's own clock), not by when they were read
      checks: [
        { check: "title", result: "pass", code: null, evidence: { title_sha256: "x" }, checkedAt },
        {
          check: "status",
          result: "pass",
          code: null,
          evidence: { status: "published" },
          checkedAt: earlier,
        },
      ],
    });
    expect((await read(a, i.id))?.decidedAt).toBeInstanceOf(Date);
    // the same claim again: gone (55P03), a fixed message
    const again = await recordVerificationRead(pgx.worker, { jobId: job?.jobId ?? "", claimToken: job?.claimToken ?? "" }, {
      checks: [], verdict: "VERIFIED", code: null, failed: null, matchedBy: "reported", objectKey: null,
    }).catch((x: unknown) => x); // prettier-ignore
    expect(again).toBeInstanceOf(VerificationDbError);
    expect([(again as VerificationDbError).code, (again as Error).message]).toEqual(["55P03", "record_verification_read failed"]); // prettier-ignore
  });

  it("an agent reads its own agent's only, a person the org's; a parent org's session reads no child's", async () => {
    const [a, b] = await w.pair();
    const i = input(a);
    await create(a, i);
    expect((await read(a, i.id))?.id).toBe(i.id);
    expect((await read(a, i.id, { agentId: null }))?.id).toBe(i.id);
    expect(await read(a, i.id, { agentId: b.agent })).toBeNull();
    const [other] = await queryRows<{ id: string }>(
      pgx.admin,
      sql`insert into action_agents (id, org_id, name) values (gen_random_uuid(), ${a.org}::uuid, 'Other') returning id`,
    );
    expect(await read(a, i.id, { agentId: other?.id ?? "" })).toBeNull();
    // B becomes A's parent (an agency): RLS shows B the child's rows, the read does not
    await queryRows(pgx.admin, sql`update organizations set parent_org_id = ${b.org}::uuid where id = ${a.org}::uuid`); // prettier-ignore
    expect(await read(b, i.id, { agentId: null })).toBeNull();
  });

  it("a read that is not a pass is stored as unknown; a database error keeps no row or parameter", async () => {
    const [a] = await w.pair();
    const i = input(a);
    await create(a, i);
    const job = (await claimVerificationJobs(pgx.worker, 100, 60)).find((j) => j.verificationId === i.id); // prettier-ignore
    const checkedAt = new Date();
    expect(
      await recordVerificationRead(pgx.worker, { jobId: job?.jobId ?? "", claimToken: job?.claimToken ?? "" }, {
        checks: [{ check: "connector_read", result: "unknown", code: "item_not_found", evidence: { status: 404 }, checkedAt }],
        verdict: "NOT_FOUND", code: "item_not_found", failed: null, matchedBy: null, objectKey: null,
      }), // prettier-ignore
    ).toEqual({ outcome: "done", duplicateOf: null });
    expect(await read(a, i.id)).toMatchObject({ verdict: "NOT_FOUND", code: "item_not_found", checks: [{ check: "connector_read", result: "unknown", code: "item_not_found" }] }); // prettier-ignore
    // a CHECK of the table: postgres puts the failing row (key, hashes, payload) in `detail`
    const j = input(a, { tier: "mega" });
    const e = await create(a, j).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(VerificationDbError);
    expect((e as VerificationDbError).code).toBe("23514");
    expect(Object.keys((e as Error).cause as object).sort()).toEqual([
      "code",
      "constraint",
      "routine",
    ]);
    const shown = JSON.stringify((e as Error).cause) + String(e);
    for (const hidden of [j.idempotencyKey, "secret-payload-text", H])
      expect(shown).not.toContain(hidden);
    // an invalid uuid: postgres names the value (a claim token) in its message
    const bad = await recordVerificationRead(pgx.worker, { jobId: job?.jobId ?? "", claimToken: "token-secret-123" }, {
      checks: [], verdict: "VERIFIED", code: null, failed: null, matchedBy: "reported", objectKey: null,
    }).catch((x: unknown) => x); // prettier-ignore
    expect((bad as VerificationDbError).code).toBe("22P02");
    expect(JSON.stringify((bad as Error).cause) + String(bad)).not.toContain("token-secret-123");
  });

  it("the worker's claim takes its bounds from the database: out of range is 23514", async () => {
    const e = await claimVerificationJobs(pgx.worker, 0, 60).catch((x: unknown) => x);
    expect([(e as VerificationDbError).code, (e as Error).message]).toEqual(["23514", "claim_verification_job failed"]); // prettier-ignore
  });
});
