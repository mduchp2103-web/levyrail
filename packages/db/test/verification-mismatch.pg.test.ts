// REAL POSTGRES: verification_mismatches (migration 0073, LEV-021 slice 1; f8 spec §3 to §6)
// under role levyrail_app. Two tenants, a delegated and a managed action each.
import { WebhookVerificationMismatch } from "@levyrail/contracts/api";
import { randomBytes } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  actionEvents,
  actions,
  cmsDrafts,
  jobs,
  kekFromBytes,
  listVerificationMismatches,
  outboxEvents,
  readVerificationMismatch,
  recordVerificationMismatch,
  registerWebhookEndpoint,
  verificationMismatches,
  verificationResults,
  withOrg,
} from "../src/index.js";
import { T0, action, authorize, move, queue, workflow } from "./action-fixtures.js";
import {
  type DelegatedTenant,
  delegatedTenant,
  reportDelegated,
  startDelegated,
} from "./delegated-fixtures.js";
import { createUser } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres } from "./pg.js";

const kek = kekFromBytes(randomBytes(32));
/** An endpoint of `org` that lists the mismatch type: an event is stored only when someone listens (ADR-028 §2.2). */
async function listen(pgx: FreshPostgres, org: string): Promise<void> {
  const user = await createUser(pgx.admin, org);
  await withOrg(pgx.app, org, (tx) =>
    registerWebhookEndpoint(
      tx,
      kek,
      org,
      "https://listen.example/h",
      ["action.verification_mismatch"],
      user,
    ),
  );
}

type K = "A" | "B";

describePg("verification_mismatches (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<K, DelegatedTenant>;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const) {
      ten[k] = await delegatedTenant(pgx, k, 1_000_000n);
      await listen(pgx, ten[k].org);
      // More free drafts for the managed actions below (the fixture gives one).
      await pgx.admin.insert(cmsDrafts).values(
        [201, 202, 203].map((post) => ({
          orgId: ten[k].org,
          siteId: ten[k].site,
          postId: String(post),
        })),
      );
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  /** A delegated action with the plan `http_check`, started; then its report, if any. */
  const delegated = async (k: K, outcome?: "succeeded" | "failed" | "unknown") => {
    const s = await startDelegated(app, ten[k], ten[k].keys[0], { plan: ["http_check"] });
    if (outcome !== undefined) await reportDelegated(app, s, outcome);
    return s.action;
  };
  /** A managed cms_post action whose execution ended SUCCEEDED by an event of this source. */
  const managed = async (k: K, source = "dispatch") => {
    const t = ten[k];
    const name = `m${String(++n)}`;
    return withOrg(app, t.org, async (tx) => {
      const a = await action(tx, t, await workflow(tx, t, name), name);
      await authorize(tx, t, a);
      await queue(tx, t, a);
      await move(tx, t.org, a.id, "execution", "QUEUED", "DISPATCHING");
      const end = (from: string, to: string, src: string) =>
        tx.insert(actionEvents).values({
          orgId: t.org,
          actionId: a.id,
          axis: "execution",
          fromStatus: from,
          toStatus: to,
          actorKind: "system",
          source: src,
          occurredAt: T0,
        });
      if (source === "reconcile") {
        await end("DISPATCHING", "UNKNOWN", "dispatch");
        await end("UNKNOWN", "SUCCEEDED", "reconcile");
      } else await end("DISPATCHING", "SUCCEEDED", source);
      return a.id;
    });
  };
  /**
   * One verifier run as `recordVerification` writes it: the result rows of one verify job and the
   * verification event that cites them. Returns the seq of that event.
   */
  const run = async (k: K, actionId: string, results: [string, string][], to: string) => {
    const org = ten[k].org;
    return withOrg(pgx.admin, org, async (tx) => {
      const [open] = await tx
        .select()
        .from(jobs)
        .where(
          sql`${jobs.actionId} = ${actionId} and ${jobs.kind} = 'verify' and ${jobs.status} = 'queued'`,
        );
      const job =
        open?.id ??
        (
          await tx
            .insert(jobs)
            .values({ orgId: org, kind: "verify", actionId, runAfter: T0 })
            .returning()
        )[0]?.id ??
        "";
      const rows = await tx
        .insert(verificationResults)
        .values(
          results.map(([check, result]) => ({
            orgId: org,
            actionId,
            jobId: job,
            check,
            result,
            addressClass: result === "pass" ? "public" : null,
            evidence: {},
            checkedAt: T0,
          })),
        )
        .returning();
      const [a] = await tx.select().from(actions).where(eq(actions.id, actionId));
      const [ev] = await tx
        .insert(actionEvents)
        .values({
          orgId: org,
          actionId,
          axis: "verification",
          fromStatus: a?.verificationStatus ?? "",
          toStatus: to,
          actorKind: "system",
          source: "verifier",
          data: { results: rows.map((r) => r.id) },
          occurredAt: T0,
        })
        .returning();
      await tx.execute(sql`select finish_job(${job}::uuid, 'cancelled', null)`);
      return ev?.seq ?? -1;
    });
  };
  const record = (k: K, actionId: string, seq: number, failedChecks: string[] = ["http_check"]) =>
    withOrg(app, ten[k].org, (tx) =>
      recordVerificationMismatch(tx, {
        actionId,
        failedChecks,
        verificationEventSeq: seq,
      }),
    );
  const rowsOf = (actionId: string) =>
    pgx.admin
      .select()
      .from(verificationMismatches)
      .where(eq(verificationMismatches.actionId, actionId));
  const eventsOf = async (actionId: string) =>
    (await pgx.admin.select().from(outboxEvents))
      .map((e): Record<string, unknown> => ({ org: e.orgId, ...(e.event as object) }))
      .filter((e) => e.id === `mismatch:${actionId}`);

  it("delegated, report succeeded, the read fails: one row claimed_by report and one event; B sees and writes nothing of A", async () => {
    const a = await delegated("A", "succeeded");
    const seq = await run("A", a, [["http_check", "fail"]], "FAILED");
    // Tenant B names A's action: nothing is written and the answer says nothing about it.
    expect(await record("B", a, seq)).toBe("not_a_mismatch");
    expect(await rowsOf(a)).toEqual([]);
    expect(await eventsOf(a)).toEqual([]);

    expect(await record("A", a, seq)).toBe("recorded");
    const [row] = await rowsOf(a);
    expect(row).toMatchObject({
      orgId: ten.A.org,
      actionId: a,
      claimedBy: "report",
      failedChecks: ["http_check"],
      verificationEventSeq: seq,
    });
    expect(await eventsOf(a)).toEqual([
      {
        org: ten.A.org,
        schema: "levyrail.webhook.v1",
        id: `mismatch:${a}`,
        type: "action.verification_mismatch",
        occurred_at: row?.recordedAt.toISOString(),
        action_id: a,
        claimed_by: "report",
        failed_checks: ["http_check"],
      },
    ]);
    const read = (k: K) => withOrg(app, ten[k].org, (tx) => readVerificationMismatch(tx, a));
    expect(await read("A")).toEqual({ claimedBy: "report", recordedAt: row?.recordedAt });
    expect(await read("B")).toBeNull();
    const list = (k: K) =>
      withOrg(app, ten[k].org, (tx) => listVerificationMismatches(tx, { limit: 200 }));
    expect((await list("A")).filter((r) => r.actionId === a)).toEqual([
      {
        id: row?.id,
        actionId: a,
        claimedBy: "report",
        failedChecks: ["http_check"],
        recordedAt: row?.recordedAt,
        verificationStatus: "FAILED",
      },
    ]);
    expect(await list("B")).toEqual([]);
    expect(await withOrg(app, ten.B.org, (tx) => tx.select().from(verificationMismatches))).toEqual(
      [],
    );
  });

  it("managed, dispatch succeeded, the read-back fails: claimed_by dispatch, in each tenant", async () => {
    for (const k of ["A", "B"] as const) {
      const a = await managed(k);
      const seq = await run(k, a, [["rest_readback", "fail"]], "FAILED");
      expect(await record(k, a, seq, ["rest_readback"])).toBe("recorded");
      expect(await rowsOf(a)).toMatchObject([
        { orgId: ten[k].org, claimedBy: "dispatch", failedChecks: ["rest_readback"] },
      ]);
      expect((await eventsOf(a)).map((e) => [e.org, e.claimed_by])).toEqual([
        [ten[k].org, "dispatch"],
      ]);
    }
  });

  it("a run that ends UNKNOWN or VERIFIED is no mismatch: no row, no event", async () => {
    const unknown = await delegated("A", "succeeded");
    const s1 = await run("A", unknown, [["http_check", "unknown"]], "UNKNOWN");
    expect(await record("A", unknown, s1)).toBe("not_a_mismatch");
    const verified = await delegated("A", "succeeded");
    const s2 = await run("A", verified, [["http_check", "pass"]], "VERIFIED");
    expect(await record("A", verified, s2)).toBe("not_a_mismatch");
    for (const a of [unknown, verified]) {
      expect(await rowsOf(a)).toEqual([]);
      expect(await eventsOf(a)).toEqual([]);
    }
  });

  it("no claim of success, no mismatch: a report failed or unknown, a start without a report", async () => {
    for (const outcome of ["failed", "unknown", undefined] as const) {
      const a = await delegated("A", outcome);
      expect(await record("A", a, 1)).toBe("not_a_mismatch");
      expect(await rowsOf(a)).toEqual([]);
      expect(await eventsOf(a)).toEqual([]);
    }
  });

  it("SUCCEEDED that nobody claimed (an operator's decision, a reconciliation, another source) is no mismatch", async () => {
    const byOperator = await delegated("A", "unknown");
    await withOrg(app, ten.A.org, (tx) =>
      tx.insert(actionEvents).values({
        orgId: ten.A.org,
        actionId: byOperator,
        axis: "execution",
        fromStatus: "UNKNOWN",
        toStatus: "SUCCEEDED",
        actorKind: "user",
        actorId: ten.A.user,
        source: "operator",
        reason: "confirmed_executed",
        data: { note: "seen in the customer's own system" },
        occurredAt: new Date(),
      }),
    );
    const s1 = await run("A", byOperator, [["http_check", "fail"]], "FAILED");
    expect(await record("A", byOperator, s1)).toBe("not_a_mismatch");
    for (const source of ["reconcile", "test"]) {
      const a = await managed("A", source);
      const seq = await run("A", a, [["rest_readback", "fail"]], "FAILED");
      expect(await record("A", a, seq, ["rest_readback"])).toBe("not_a_mismatch");
      expect(await rowsOf(a)).toEqual([]);
      expect(await eventsOf(a)).toEqual([]);
    }
    expect(await rowsOf(byOperator)).toEqual([]);
  });

  it("history: a second failing run adds nothing; a later passing run leaves the row and the list shows the current status", async () => {
    const a = await delegated("A", "succeeded");
    const s1 = await run("A", a, [["http_check", "fail"]], "FAILED");
    expect(await record("A", a, s1)).toBe("recorded");
    const [first] = await rowsOf(a);
    const s2 = await run("A", a, [["http_check", "fail"]], "FAILED");
    expect(await record("A", a, s2)).toBe("already_recorded");
    expect(await rowsOf(a)).toEqual([first]);
    expect(await eventsOf(a)).toHaveLength(1);

    const s3 = await run("A", a, [["http_check", "pass"]], "VERIFIED");
    expect(await record("A", a, s3)).toBe("not_a_mismatch");
    expect(await rowsOf(a)).toEqual([first]);
    const listed = await withOrg(app, ten.A.org, (tx) =>
      listVerificationMismatches(tx, { limit: 200 }),
    );
    expect(listed.find((r) => r.actionId === a)).toMatchObject({
      recordedAt: first?.recordedAt,
      verificationStatus: "VERIFIED",
    });
    // The row is still read: the builder applies "only when FAILED + SUCCEEDED" itself.
    expect(await withOrg(app, ten.A.org, (tx) => readVerificationMismatch(tx, a))).toEqual({
      claimedBy: "report",
      recordedAt: first?.recordedAt,
    });

    const s4 = await run("A", a, [["http_check", "fail"]], "FAILED");
    expect(await record("A", a, s4)).toBe("already_recorded");
    expect(await rowsOf(a)).toEqual([first]);
    expect(await eventsOf(a)).toHaveLength(1);
  });

  it("the row and its event commit together or not at all", async () => {
    const a = await delegated("A", "succeeded");
    const seq = await run("A", a, [["http_check", "fail"]], "FAILED");
    await expect(
      withOrg(app, ten.A.org, async (tx) => {
        expect(
          await recordVerificationMismatch(tx, {
            actionId: a,
            failedChecks: ["http_check"],
            verificationEventSeq: seq,
          }),
        ).toBe("recorded");
        throw new Error("injected after the insert");
      }),
    ).rejects.toThrow("injected");
    expect(await rowsOf(a)).toEqual([]);
    expect(await eventsOf(a)).toEqual([]);
    expect(await record("A", a, seq)).toBe("recorded");
  });

  it("the failed checks and the event are checked against the stored run", async () => {
    const t = ten.A;
    const s = await startDelegated(app, t, t.keys[1], {
      plan: ["http_check", "connector_read", "public_url"],
    });
    await reportDelegated(app, s, "succeeded");
    const a = s.action;
    // An older run failed on another check; the latest run passes that one and fails two.
    const old = await run("A", a, [["public_url", "fail"]], "FAILED");
    const seq = await run(
      "A",
      a,
      [
        ["http_check", "fail"],
        ["connector_read", "fail"],
        ["public_url", "pass"],
      ],
      "FAILED",
    );
    for (const names of [
      [], // none
      ["http_check"], // one of the two is missing
      ["http_check", "connector_read", "public_url"], // a name the run does not have
      ["http_check", "http_check"], // not the set
      ["rest_readback", "public_url"],
    ])
      await expectDbError(record("A", a, seq, names), /failed checks|at least one/);
    // Not the event of the latest run; not a verification event; no such event.
    for (const wrong of [old, 1, seq + 50])
      await expectDbError(
        record("A", a, wrong, ["http_check", "connector_read"]),
        /not the verification event/,
      );
    expect(await rowsOf(a)).toEqual([]);
    expect(await eventsOf(a)).toEqual([]);
    // The order of the names does not matter; the row keeps them sorted.
    expect(await record("A", a, seq, ["http_check", "connector_read"])).toBe("recorded");
    expect((await rowsOf(a))[0]?.failedChecks).toEqual(["connector_read", "http_check"]);
  });

  it("the stored event is the v1 body without receipt_url: with the address the sender adds it parses, alone it does not", async () => {
    const a = await delegated("A", "succeeded");
    const seq = await run("A", a, [["http_check", "fail"]], "FAILED");
    expect(await record("A", a, seq)).toBe("recorded");
    const [ev] = await pgx.admin
      .select()
      .from(outboxEvents)
      .where(sql`${outboxEvents.event}->>'id' = ${`mismatch:${a}`}`);
    const stored = ev?.event as Record<string, unknown>;
    expect(Object.keys(stored)).not.toContain("receipt_url");
    expect(WebhookVerificationMismatch.safeParse(stored).success).toBe(false);
    const sent = { ...stored, receipt_url: `https://app.example.com/actions/${a}/receipt` };
    expect(WebhookVerificationMismatch.safeParse(sent).success).toBe(true);
  });

  it("no runtime role writes the table; the database refuses a row that is not SUCCEEDED + FAILED or names another org", async () => {
    const a = await delegated("A", "succeeded");
    const seq = await run("A", a, [["http_check", "fail"]], "FAILED");
    const fresh = await delegated("A", "succeeded"); // SUCCEEDED, never verified
    const b = await delegated("B", "succeeded");
    const bSeq = await run("B", b, [["http_check", "fail"]], "FAILED");
    const insert = (db: Db, org: string, actionId: string, eventSeq: number) =>
      db.insert(verificationMismatches).values({
        orgId: org,
        actionId,
        claimedBy: "report",
        failedChecks: ["http_check"],
        verificationEventSeq: eventSeq,
      });
    await expectDbError(
      withOrg(app, ten.A.org, (tx) => insert(tx, ten.A.org, a, seq)),
      /permission denied/,
    );
    // Even the owner of the table: not SUCCEEDED + FAILED; another org's action.
    await expectDbError(insert(pgx.admin, ten.A.org, fresh, 1), /SUCCEEDED and FAILED/);
    await expectDbError(insert(pgx.admin, ten.A.org, b, bSeq), /.+/);
    expect(await record("A", a, seq)).toBe("recorded");
    for (const q of [
      sql`update verification_mismatches set claimed_by = 'dispatch'`,
      sql`delete from verification_mismatches`,
      sql`truncate verification_mismatches`,
    ]) {
      await expectDbError(
        withOrg(app, ten.A.org, (tx) => tx.execute(q)),
        /permission denied/,
      );
      await expectDbError(pgx.admin.execute(q), /append-only|cannot be/i);
    }
    expect(await rowsOf(a)).toHaveLength(1);
    // The function is the tenant role's only: not PUBLIC's, not the sign-in role's.
    const c = await pgx.adminPool.connect();
    try {
      await c.query("set role levyrail_auth");
      await expect(
        c.query("select record_verification_mismatch($1::uuid, array['http_check'], 1)", [a]),
      ).rejects.toThrow(/permission denied/);
    } finally {
      await c.query("reset role");
      c.release();
    }
    // Without an org in the session there is no org to act for.
    expect(
      await pgx.app.transaction((tx) =>
        recordVerificationMismatch(tx, {
          actionId: b,
          failedChecks: ["http_check"],
          verificationEventSeq: bSeq,
        }),
      ),
    ).toBe("not_a_mismatch");
    expect(await rowsOf(b)).toEqual([]);
  });

  it("list: newest first, `since` and `limit` (1 to 200)", async () => {
    const list = (o: { since?: Date; limit: number }) =>
      withOrg(app, ten.B.org, (tx) => listVerificationMismatches(tx, o));
    const all = await list({ limit: 200 });
    expect(all.length).toBeGreaterThanOrEqual(1);
    expect(all.every((r) => r.verificationStatus === "FAILED")).toBe(true);
    const a = await delegated("B", "succeeded");
    const seq = await run("B", a, [["http_check", "fail"]], "FAILED");
    expect(await record("B", a, seq)).toBe("recorded");
    const after = await list({ limit: 200 });
    expect(after.map((r) => r.actionId)).toEqual([a, ...all.map((r) => r.actionId)]);
    expect((await list({ limit: 1 })).map((r) => r.actionId)).toEqual([a]);
    const newest = after[0]?.recordedAt ?? new Date(0);
    expect((await list({ since: newest, limit: 200 })).map((r) => r.actionId)).toEqual([a]);
    expect(await list({ since: new Date(newest.getTime() + 1), limit: 200 })).toEqual([]);
    for (const limit of [0, 201, 1.5, -1])
      await expect(list({ limit })).rejects.toThrow(RangeError);
  });

  it("an erased org gets no new row; its existing rows stay", async () => {
    const kept = await delegated("B", "succeeded");
    const s1 = await run("B", kept, [["http_check", "fail"]], "FAILED");
    expect(await record("B", kept, s1)).toBe("recorded");
    const a = await delegated("B", "succeeded");
    const seq = await run("B", a, [["http_check", "fail"]], "FAILED");
    const other = await delegated("A", "succeeded");
    const otherSeq = await run("A", other, [["http_check", "fail"]], "FAILED");
    const [person] = (
      await pgx.adminPool.query<{ id: string }>(
        "insert into people (id, email) values (gen_random_uuid(), 'gone@example.test') returning id",
      )
    ).rows;
    const [req] = (
      await pgx.adminPool.query<{ id: string }>(
        `insert into erasure_requests (id, person_id, org_ids, email_sha256, requested_by, reason, counts)
         values (gen_random_uuid(), $1::uuid, array[$2]::uuid[], $3, 'op', 'asked', '{}'::jsonb)
         returning id`,
        [person?.id, ten.B.org, "cd".repeat(32)],
      )
    ).rows;
    await pgx.adminPool.query(
      `insert into org_content_erasures (org_id, erased_at, erasure_request_id)
       values ($1::uuid, now(), $2::uuid)`,
      [ten.B.org, req?.id],
    );
    expect(await record("B", a, seq)).toBe("not_a_mismatch");
    expect(await rowsOf(a)).toEqual([]);
    expect(await eventsOf(a)).toEqual([]);
    expect(await rowsOf(kept)).toHaveLength(1);
    // Tenant A is not erased.
    expect(await record("A", other, otherSeq)).toBe("recorded");
  });
});
