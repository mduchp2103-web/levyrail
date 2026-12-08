// LEV-010 slice L4b (ADR-010 §2.5): the receipt of an action whose org was erased. The marker
// row decides, never a stored value: tenant B writes the very words a tombstone is and keeps
// its receipt bit for bit. Two tenants (A erased, B not), one site each; rows are written as
// the worker writes them (job, attempt, outcome; verifier rows and their event in one
// transaction), and A is erased as `erase_account()` does it: lock, marker, `erasure_redact`.
import {
  actionEvents,
  beginDispatch,
  claimJobs,
  jobs,
  recordDispatchOutcome,
  verificationResults,
  withOrg,
} from "@levyrail/db";
import { and, eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, expect, it } from "vitest";
import { HOUR, T0, call, setupActions } from "./actions-harness.js";

type Setup = Awaited<ReturnType<typeof setupActions>>;
type Org = Setup["A"];
let t: Setup;
beforeEach(async () => {
  t = await setupActions();
});
afterEach(async () => {
  await t.client.close();
});

const json = async (r: Response) => (await r.json()) as Record<string, unknown>;
const at = (seconds: number) => new Date(T0.getTime() + seconds * 1000);
const postOf = new Map<string, string>();
const HASH = "c".repeat(64);
const LINK = "https://a1.example/p/";

async function approved(o: Org, key: string, text: string) {
  const agent = await t.agentKey(o);
  const w = await json(
    await call(t.app, "POST", "/v1/workflows", agent, { site_id: o.sites[0] }, `w-${key}`),
  );
  const a = await json(
    await call(
      t.app,
      "POST",
      "/v1/actions",
      agent,
      {
        workflow_id: w.workflow_id,
        title: text,
        content: text,
        expires_at: new Date(T0.getTime() + HOUR).toISOString(),
      },
      key,
    ),
  );
  const d = await call(
    t.app,
    "POST",
    `/v1/approvals/${String(a.action_id)}/decision`,
    await t.humanKey(o),
    { decision: "approve", snapshot_hash: a.snapshot_hash },
  );
  expect(d.status).toBe(201);
  postOf.set(a.action_id as string, w.post_id as string);
  return a.action_id as string;
}

/** One claim takes every queued dispatch job, of both tenants: they are kept for their turn. */
const claimed = new Map<string, Awaited<ReturnType<typeof claimJobs>>[number]>();
async function dispatchJob(actionId: string, now: Date) {
  for (const j of await claimJobs(t.db, now, 600, 50, ["dispatch"])) claimed.set(j.actionId, j);
  const job = claimed.get(actionId);
  if (job === undefined) throw new Error("no dispatch job for the action");
  return job;
}

/** Execution SUCCEEDED as the worker's dispatch records it. */
async function succeeded(o: Org, actionId: string, text: string) {
  const job = await dispatchJob(actionId, at(1));
  const d = await withOrg(t.db, o.org, (tx) => beginDispatch(tx, t.cms, job, at(2)));
  if (d.outcome !== "dispatch") throw new Error(`dispatch was ${d.outcome}`);
  const post = {
    postId: postOf.get(actionId) ?? "",
    status: "publish",
    version: "v2",
    title: text,
    content: text,
    link: LINK,
  };
  await withOrg(t.db, o.org, (tx) =>
    recordDispatchOutcome(tx, job, d.attemptNo, { kind: "succeeded", post }, at(3)),
  );
}

/** One verifier run, both checks passing; the event carries a reason a person could have typed. */
async function verified(o: Org, actionId: string, reason: string) {
  const [job] = await t.db
    .select()
    .from(jobs)
    .where(and(eq(jobs.actionId, actionId), eq(jobs.kind, "verify")));
  if (job === undefined) throw new Error("no verify job");
  const evidence = {
    rest_readback: {
      fetched_at: "2027-03-04T17:00:04+07:00",
      post_id: postOf.get(actionId) ?? "",
      status: "publish",
      modified_gmt: "2027-03-04T10:00:03",
      content_hash: HASH,
      expected_content_hash: HASH,
      checks: { post_id: true, published: true, content: true },
      link: LINK,
      error: null,
    },
    public_url: {
      fetched_at: "2027-03-04T17:00:05+07:00",
      url: LINK,
      final_url: LINK,
      redirects: [],
      http_status: 200,
      body_bytes: 1200,
      body_sha256: HASH,
      markers: { postid_class: true, title: true },
      error: null,
    },
  };
  const run = (from: string, to: string, results: Record<keyof typeof evidence, string>) =>
    t.db.transaction(async (tx) => {
      const rows = await tx
        .insert(verificationResults)
        .values(
          (["rest_readback", "public_url"] as const).map((check) => ({
            orgId: o.org,
            actionId,
            jobId: job.id,
            check,
            result: results[check],
            addressClass: check === "public_url" && results[check] === "pass" ? "public" : null,
            evidence: results[check] === "pass" ? evidence[check] : { error: "timeout" },
            checkedAt: T0,
          })),
        )
        .returning();
      await tx.insert(actionEvents).values({
        orgId: o.org,
        actionId,
        axis: "verification",
        fromStatus: from,
        toStatus: to,
        actorKind: "system",
        source: "verifier",
        reason,
        data: { results: rows.map((r) => r.id) },
        occurredAt: T0,
      });
      return rows.map((r) => r.id);
    });
  // An earlier run of the same job, which the receipt must not show, before or after.
  await run("NOT_CHECKED", "UNKNOWN", { rest_readback: "pass", public_url: "unknown" });
  return run("UNKNOWN", "VERIFIED", { rest_readback: "pass", public_url: "pass" });
}

/** The erasure of an org's content, as `erase_account()` does it. Returns the marker's time. */
async function erase(org: string, redact = true) {
  return t.db.transaction(async (tx) => {
    await tx.execute(sql`select erasure_lock(${org}::uuid)`);
    const r: unknown = await tx.execute(
      sql`with p as (insert into people (id, email) values (gen_random_uuid(), 'gone-' || ${org} || '@example.test') returning id),
               q as (insert into erasure_requests (id, person_id, org_ids, email_sha256, requested_by, reason, counts)
                     select gen_random_uuid(), p.id, array[${org}]::uuid[], ${"ef".repeat(32)}, 'op', 'asked', '{}'::jsonb from p returning id)
          insert into org_content_erasures (org_id, erased_at, erasure_request_id)
          select ${org}::uuid, now(), q.id from q returning erased_at`,
    );
    if (redact) await tx.execute(sql`select * from erasure_redact(${org}::uuid)`);
    const at = (r as { rows: { erased_at: string | Date }[] }).rows[0]?.erased_at;
    if (at === undefined) throw new Error("no marker");
    return new Date(at).toISOString();
  });
}

type Receipt = {
  snapshot: { hash: string; content: unknown; erased_at?: unknown };
  authorization: { approval: { approver: { display_name: unknown } } };
  execution: { attempts: { outcome: unknown }[] };
  verification: { status: string; results: Record<string, unknown>[] };
  events: { reason: unknown; source: string; to: string }[];
};
const receipt = async (o: Org, id: string) => {
  const r = await call(t.app, "GET", `/v1/actions/${id}/receipt`, await t.humanKey(o));
  expect(r.status).toBe(200);
  return (await r.json()) as Receipt;
};

it("an erased org's receipt keeps what happened and shows no content; the other tenant's receipt does not change", async () => {
  const a = await approved(t.A, "a", "Launch post");
  // B's own words are the words of a tombstone: nothing may read them as "erased".
  const b = await approved(t.B, "b", "erased");
  await succeeded(t.A, a, "Launch post");
  await succeeded(t.B, b, "erased");
  const citedA = await verified(t.A, a, "seen by Lan");
  await verified(t.B, b, "erased");
  const [beforeA, beforeB] = [await receipt(t.A, a), await receipt(t.B, b)];
  // What the erasure has to take away is there before it.
  expect(beforeA.snapshot.content).not.toBeNull();
  expect(beforeA.snapshot.erased_at).toBeNull();
  expect(beforeA.authorization.approval.approver.display_name).toEqual(expect.any(String));
  expect(beforeA.events.map((e) => e.reason)).toContain("seen by Lan");
  expect(beforeA.verification.results.map((x) => x.result_id).sort()).toEqual([...citedA].sort());
  for (const x of beforeA.verification.results) expect(x.evidence).not.toBeNull();

  const erasedAt = await erase(t.A.org);

  const afterA = await receipt(t.A, a);
  expect(beforeA.execution.attempts.map((x) => x.outcome)).toEqual(["succeeded"]);
  expect(afterA).toEqual({
    ...beforeA,
    snapshot: { ...beforeA.snapshot, content: null, erased_at: erasedAt },
    authorization: {
      ...beforeA.authorization,
      approval: {
        ...beforeA.authorization.approval,
        approver: { ...beforeA.authorization.approval.approver, display_name: null },
      },
    },
    // The attempt's outcome was in the data of its event, which is erased; the builder reads it
    // from the kept transition instead, so the execution block does not change.
    execution: beforeA.execution,
    verification: {
      ...beforeA.verification,
      // the same rows of the latest run: check, result, id and time; no evidence
      results: beforeA.verification.results.map((x) => ({ ...x, evidence: null })),
    },
    events: beforeA.events.map((e) => ({ ...e, reason: null })),
  });
  expect(afterA.verification.status).toBe("VERIFIED");
  expect(afterA.snapshot.hash).toBe(beforeA.snapshot.hash);
  expect(JSON.stringify(afterA)).not.toMatch(/"erased":true|Launch post|seen by Lan|a1\.example/);

  const afterB = await receipt(t.B, b);
  expect(afterB).toEqual(beforeB);
  expect(afterB.snapshot.erased_at).toBeNull();
  expect(afterB.snapshot.content).toMatchObject({ title: "erased" });
  expect(afterB.events.map((e) => e.reason)).toContain("erased");
  for (const x of afterB.verification.results) expect(x.evidence).not.toBeNull();
});

it("the system's own reason, recorded after the erasure, is shown", async () => {
  const a = await approved(t.A, "a2", "Second post");
  const erasedAt = await erase(t.A.org);
  const job = await dispatchJob(a, at(1));
  const d = await withOrg(t.db, t.A.org, (tx) => beginDispatch(tx, t.cms, job, at(2)));
  expect(d.outcome).not.toBe("dispatch");
  const r = await receipt(t.A, a);
  expect(r.snapshot).toMatchObject({ content: null, erased_at: erasedAt });
  expect(r.events.at(-1)).toMatchObject({ to: "INVALIDATED", reason: "content_erased" });
  // Both events of the refused dispatch are the system's own, after the erasure: both are shown.
  // The two before the erasure are hidden.
  expect(r.events.map((e) => e.reason)).toEqual([null, null, "content_erased", "content_erased"]);
  expect(r.verification.results).toEqual([]);
});

it("the marker alone is enough: nothing is shown even where the stored text is still there", async () => {
  // The marker is what the builder reads (ADR-010 §2.5), never the tombstone's value: a row the
  // redaction has not reached (here: it did not run) must not be shown either. The verifier's
  // events carry a worker time (`occurred_at`) later than the erasure; "before the erasure" is
  // the database's `recorded_at`.
  const a = await approved(t.A, "a3", "Third post");
  await succeeded(t.A, a, "Third post");
  await verified(t.A, a, "seen by Lan");
  const before = await receipt(t.A, a);
  expect(before.events.map((e) => e.reason)).toContain("seen by Lan");
  const erasedAt = await erase(t.A.org, false);
  expect(T0.toISOString() > erasedAt).toBe(true);

  const after = await receipt(t.A, a);
  expect(after.snapshot).toMatchObject({ content: null, erased_at: erasedAt });
  expect(after.authorization.approval.approver.display_name).toBeNull();
  expect(after.events.map((e) => e.reason)).toEqual(after.events.map(() => null));
  expect(after.verification.results.length).toBe(before.verification.results.length);
  for (const x of after.verification.results) expect(x.evidence).toBeNull();
  expect(after.execution).toEqual(before.execution);
  expect(JSON.stringify(after)).not.toMatch(/Third post|seen by Lan|a1\.example/);
});
