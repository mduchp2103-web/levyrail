// REAL POSTGRES, ADR-020 §13 A6, api-spec §6.6: the public receipt says when a Levyrail undo of its
// action was verified, and only then. Two organizations, each with two sites.
import { PublicReceiptV1 } from "@levyrail/contracts/api";
import {
  actionEvents,
  actions,
  createApiKey,
  issueExecutionToken,
  jobs,
  setReceiptPublication,
  verificationResults,
  withOrg,
} from "@levyrail/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { T0, hex } from "../../../packages/db/test/action-fixtures.js";
import { reportDelegated } from "../../../packages/db/test/delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { type UndoTenant, undoFixtures } from "../../../packages/db/test/undo-fixtures.js";
import { createApp } from "../src/index.js";
import { PEPPER, call } from "./actions-harness.js";

const CHECK_URL = "https://api.example.com/orders/1234";
const T2 = new Date(T0.getTime() + 86_400_000);

describePg("the public receipt of an undone action (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: ReturnType<typeof createApp>;
  let n = 0;
  const logged: unknown[] = [];
  const fx = undoFixtures(() => pgx);
  const ten = {} as Record<"A" | "B", UndoTenant>;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      logger: { error: (...a: unknown[]) => void logged.push(a) },
    });
    ten.A = await fx.undoTenant("UnA");
    ten.B = await fx.undoTenant("UnB");
  });
  afterAll(async () => {
    await pgx.close();
  });

  /** An `http.request` with one check: proposed, approved, done and verified. */
  const made = async (t: UndoTenant): Promise<string> => {
    const agent = await createApiKey(pgx.admin, t.org, ["actions:write", "actions:read"], {
      pepper: PEPPER,
      agentId: t.agent,
    });
    const human = await createApiKey(pgx.admin, t.org, ["approvals:decide", "actions:read"], {
      pepper: PEPPER,
      userId: t.user,
    });
    const proposed = await call(
      app,
      "POST",
      "/v1/actions",
      agent.key,
      {
        type: "http.request",
        payload: {
          method: "POST",
          url: "https://api.example.com/v1/orders",
          summary: `Create order of ${t.org}`,
          verification: {
            check: "http_check",
            url: CHECK_URL,
            expect: { status: 200, body_contains: "1234" },
          },
        },
        estimate: { amount_micros: "1000", currency: "USD" },
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      },
      `k-${String(++n)}`,
    );
    expect(proposed.status).toBe(201);
    const p = (await proposed.json()) as { action_id: string; snapshot_hash: string };
    const decided = await call(app, "POST", `/v1/approvals/${p.action_id}/decision`, human.key, {
      decision: "approve",
      snapshot_hash: p.snapshot_hash,
    });
    expect([200, 201]).toContain(decided.status);
    const tokenId = crypto.randomUUID();
    const tokenHash = hex(`token:${p.action_id}`);
    await withOrg(pgx.app, t.org, (tx) =>
      issueExecutionToken(tx, {
        actionId: p.action_id,
        tokenId,
        apiKeyId: agent.id,
        kid: "k1",
        tokenHash,
        expiresAt: new Date(Math.floor(Date.now() / 1000) * 1000 + 300_000),
        idempotencyKey: `issue:${p.action_id}`,
      }),
    );
    await reportDelegated(
      pgx.app,
      { org: t.org, key: agent.id, action: p.action_id, op: "", tokenId, tokenHash },
      "succeeded",
    );
    await verify(t, p.action_id, "VERIFIED", T0);
    return p.action_id;
  };

  /** One verifier run with this end, and its event. */
  const verify = (
    t: UndoTenant,
    actionId: string,
    to: "VERIFIED" | "FAILED" | "UNKNOWN",
    at: Date,
  ) =>
    withOrg(pgx.admin, t.org, async (tx) => {
      const [job] = await tx
        .insert(jobs)
        .values({ orgId: t.org, kind: "verify", actionId, runAfter: T0 })
        .returning();
      const [row] = await tx
        .insert(verificationResults)
        .values({
          orgId: t.org,
          actionId,
          jobId: job?.id ?? "",
          check: "http_check",
          result: to === "VERIFIED" ? "pass" : to === "FAILED" ? "fail" : "unknown",
          addressClass: "public",
          evidence: {
            fetched_at: at.toISOString(),
            url: CHECK_URL,
            final_url: CHECK_URL,
            redirects: [],
            http_status: 200,
            body_bytes: 10,
            body_sha256: hex(`body:${actionId}`),
            expected: { status: 200, body_contains: true, body_sha256: false },
            checks: { status: true, body_contains: true, body_sha256: null },
            error: null,
          },
          checkedAt: at,
        })
        .returning();
      const [a] = await tx.select().from(actions).where(eq(actions.id, actionId));
      await tx.insert(actionEvents).values({
        orgId: t.org,
        actionId,
        axis: "verification",
        fromStatus: a?.verificationStatus ?? "",
        toStatus: to,
        actorKind: "system",
        source: "verifier",
        data: { results: [row?.id ?? ""] },
        occurredAt: at,
      });
      await tx.execute(sql`select finish_job(${job?.id ?? ""}::uuid, 'cancelled', null)`);
    });

  const published = async (t: UndoTenant) => {
    const action = await made(t);
    const s = await withOrg(pgx.app, t.org, (tx) =>
      setReceiptPublication(tx, { actionId: action, userId: t.user, public: true }),
    );
    return { action, id: s.publicId ?? "" };
  };
  /** Its delegated undo, by the same agent and key, brought to `end`. */
  const undo = async (
    t: UndoTenant,
    of: string,
    end: "PENDING" | "succeeded" | "failed" | "unknown",
  ) =>
    fx.delegated(
      t,
      { undoesActionId: of, apiKeyId: (await fx.read(of)).apiKeyId, plannedChecks: ["http_check"] },
      end,
    );
  const read = async (id: string) => {
    const r = await app.request(`/public/receipts/${id}`);
    expect(r.status).toBe(200);
    const text = await r.text();
    return { text, body: PublicReceiptV1.parse(JSON.parse(text)) };
  };

  it("names the time of the verified undo and nothing else of it; the other organization's stays", async () => {
    const a = await published(ten.A);
    const b = await published(ten.B);
    const before = { a: await read(a.id), b: await read(b.id) };
    expect(before.a.body.undone).toBeNull();
    const u = await undo(ten.A, a.action, "succeeded");
    // Done but not verified yet: nothing is said.
    expect((await read(a.id)).text).toBe(before.a.text);
    await verify(ten.A, u.id, "VERIFIED", T2);
    const after = await read(a.id);
    expect(after.body).toEqual({ ...before.a.body, undone: { at: T2.toISOString() } });
    for (const secret of [u.id, ten.A.org, ten.A.user]) expect(after.text).not.toContain(secret);
    expect((await read(b.id)).text).toBe(before.b.text);
    expect(logged).toEqual([]);
  });

  it("an undo that waits, failed, or was not verified gives null", async () => {
    for (const t of [ten.A, ten.B]) {
      for (const end of ["PENDING", "failed", "unknown"] as const) {
        const { action, id } = await published(t);
        await undo(t, action, end);
        expect((await read(id)).body.undone, end).toBeNull();
      }
      for (const to of ["FAILED", "UNKNOWN"] as const) {
        const { action, id } = await published(t);
        await verify(t, (await undo(t, action, "succeeded")).id, to, T2);
        expect((await read(id)).body.undone, to).toBeNull();
      }
    }
    expect(logged).toEqual([]);
  });
});
