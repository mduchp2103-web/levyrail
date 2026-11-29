// LEV-003d: the receipt's verification.results (LEV-003 spec §3 "In the receipt"): the rows cited
// by the latest verification event, with their stored evidence; [] before any verification.
// Two tenants (A, B) from the action harness; rows written as the verifier would (job, rows,
// event in one transaction).
import { ActionReceipt } from "@levyrail/contracts";
import { actionEvents, jobs, verificationResults } from "@levyrail/db";
import { afterEach, beforeEach, expect, it } from "vitest";
import { GENERIC_NOT_FOUND } from "../src/routes/actions.js";
import { HOUR, T0, call, setupActions } from "./actions-harness.js";

let t: Awaited<ReturnType<typeof setupActions>>;
beforeEach(async () => {
  t = await setupActions();
});
afterEach(async () => {
  await t.client.close();
});

const json = async (r: Response) => (await r.json()) as Record<string, unknown>;

async function approved(site = 0, key = "k") {
  const agent = await t.agentKey(t.A);
  const w = await json(
    await call(t.app, "POST", "/v1/workflows", agent, { site_id: t.A.sites[site] }, `w-${key}`),
  );
  const a = await json(
    await call(
      t.app,
      "POST",
      "/v1/actions",
      agent,
      {
        workflow_id: w.workflow_id,
        title: "Title",
        content: "Body",
        expires_at: new Date(T0.getTime() + HOUR).toISOString(),
      },
      key,
    ),
  );
  await call(
    t.app,
    "POST",
    `/v1/approvals/${String(a.action_id)}/decision`,
    await t.humanKey(t.A),
    {
      decision: "approve",
      snapshot_hash: a.snapshot_hash,
    },
  );
  return a.action_id as string;
}

/**
 * Brings an approved action to execution SUCCEEDED, as the worker's dispatch does (issue #193:
 * a verification event is accepted only for an executed action).
 */
async function succeeded(actionId: string) {
  for (const [from, to] of [
    ["QUEUED", "DISPATCHING"],
    ["DISPATCHING", "SUCCEEDED"],
  ] as const)
    await t.db.insert(actionEvents).values({
      orgId: t.A.org,
      actionId,
      axis: "execution",
      fromStatus: from,
      toStatus: to,
      actorKind: "system",
      source: "dispatch",
      occurredAt: T0,
    });
  return actionId;
}

/** A verify job (jobs start queued; the runs below cite rows of this one job). */
async function verifyJob(actionId: string) {
  const [job] = await t.db
    .insert(jobs)
    .values({ orgId: t.A.org, kind: "verify", actionId, runAfter: T0 })
    .returning();
  if (job === undefined) throw new Error("no job");
  return job.id;
}

/** One verifier run: its result rows and the verification event, in one transaction. */
async function run(
  actionId: string,
  jobId: string,
  from: string,
  to: string,
  results: [string, string][],
  evidence?: unknown,
) {
  return t.db.transaction(async (tx) => {
    const rows = await tx
      .insert(verificationResults)
      .values(
        results.map(([check, result]) => ({
          orgId: t.A.org,
          actionId,
          jobId,
          check,
          result,
          addressClass: check === "public_url" && result === "pass" ? "public" : null,
          evidence: evidence ?? { check, result, url: "https://a1.example/p/" },
          checkedAt: T0,
        })),
      )
      .returning();
    await tx.insert(actionEvents).values({
      orgId: t.A.org,
      actionId,
      axis: "verification",
      fromStatus: from,
      toStatus: to,
      actorKind: "system",
      source: "verifier",
      data: { results: rows.map((r) => r.id) },
      occurredAt: T0,
    });
    return rows.map((r) => r.id);
  });
}

const receipt = async (key: string, id: string) =>
  call(t.app, "GET", `/v1/actions/${id}/receipt`, key);

it("before any verification: results is []", async () => {
  const id = await approved();
  const r = (await json(await receipt(await t.humanKey(t.A), id))) as {
    verification: unknown;
  };
  expect(r.verification).toEqual({ status: "NOT_CHECKED", results: [] });
});

it("lists only the rows of the latest verification event, with their evidence; other tenants get the generic 404", async () => {
  const id = await succeeded(await approved());
  const job = await verifyJob(id);
  await run(id, job, "NOT_CHECKED", "UNKNOWN", [
    ["rest_readback", "pass"],
    ["public_url", "unknown"],
  ]);
  const latest = await run(id, job, "UNKNOWN", "VERIFIED", [
    ["rest_readback", "pass"],
    ["public_url", "pass"],
  ]);
  const r = (await json(await receipt(await t.humanKey(t.A), id))) as {
    verification: { status: string; results: Record<string, unknown>[] };
  };
  expect(r.verification.status).toBe("VERIFIED");
  expect(r.verification.results.map((x) => x.result_id)).toEqual([latest[1], latest[0]]);
  expect(r.verification.results.map((x) => [x.check, x.result])).toEqual([
    ["public_url", "pass"],
    ["rest_readback", "pass"],
  ]);
  // Only documented evidence fields are disclosed (allowlist), typed and sanitised.
  expect(r.verification.results[0]).toEqual({
    result_id: latest[1],
    check: "public_url",
    result: "pass",
    checked_at: T0.toISOString(),
    evidence: {
      fetched_at: T0.toISOString(),
      url: "https://a1.example/p/",
      final_url: null,
      redirects: [],
      http_status: null,
      address_class: "public", // the persisted column (Codex review at ad0ede8), not the JSON
      body_bytes: null,
      body_sha256: null,
      markers: null,
      error: null,
    },
  });
  // Another tenant, and the agency (parent) org, see the generic 404 and nothing of the evidence.
  for (const key of [await t.humanKey(t.B), await t.humanKey(t.P)]) {
    const other = await receipt(key, id);
    expect(other.status).toBe(404);
    expect(await json(other)).toEqual(GENERIC_NOT_FOUND);
  }
});

it("two sites: each action lists only its own rows; ties on check are ordered by result_id; the receipt matches the contract", async () => {
  const one = await succeeded(await approved(0, "k1"));
  const two = await succeeded(await approved(1, "k2"));
  const j1 = await verifyJob(one);
  const j2 = await verifyJob(two);
  // Two rows of the same check in one run (the trigger allows it): the order must be stable.
  const r1 = await run(one, j1, "NOT_CHECKED", "UNKNOWN", [
    ["rest_readback", "pass"],
    ["rest_readback", "unknown"],
  ]);
  const r2 = await run(two, j2, "NOT_CHECKED", "UNKNOWN", [["public_url", "unknown"]]);
  const human = await t.humanKey(t.A);
  const a = (await json(await receipt(human, one))) as {
    verification: { results: { result_id: string }[] };
  };
  const b = (await json(await receipt(human, two))) as {
    verification: { results: { result_id: string }[] };
  };
  expect(a.verification.results.map((x) => x.result_id)).toEqual([...r1].sort());
  expect(b.verification.results.map((x) => x.result_id)).toEqual(r2);
  expect(ActionReceipt.safeParse(a).success).toBe(true);
  // Another agent of the same org gets the generic 404.
  const other = await receipt(await t.agentKey(t.A, t.A.agent2), one);
  expect([other.status, await json(other)]).toEqual([404, GENERIC_NOT_FOUND]);
});

it("route level: malformed or unexpected stored evidence is never disclosed; the receipt stays schema-valid", async () => {
  // Codex review at 26cf066: a DB-backed, authenticated case with unexpected stored fields and
  // non-object evidence, read through GET /v1/actions/:id/receipt.
  const odd = await succeeded(await approved(0, "k1"));
  const notObject = await succeeded(await approved(1, "k2"));
  const j1 = await verifyJob(odd);
  const j2 = await verifyJob(notObject);
  await run(
    odd,
    j1,
    "NOT_CHECKED",
    "UNKNOWN",
    [
      ["public_url", "unknown"],
      ["rest_readback", "unknown"],
    ],
    {
      url: "https://user:pw@a1.example/p/?token=leak#frag",
      redirects: "not-a-list",
      markers: [1, 2, 3],
      error: "TypeError: secret stack at /srv/app.js:12",
      http_status: "200",
      request: { headers: { authorization: "Bearer leak" } },
      internal_note: "never in a receipt",
    },
  );
  await run(
    notObject,
    j2,
    "NOT_CHECKED",
    "UNKNOWN",
    [["rest_readback", "unknown"]],
    ["an", "array"],
  );
  const human = await t.humanKey(t.A);
  for (const id of [odd, notObject]) {
    const res = await receipt(human, id);
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(ActionReceipt.safeParse(body).success).toBe(true);
    const text = JSON.stringify(body);
    for (const leak of [
      "user:pw",
      "token=leak",
      "#frag",
      "secret stack",
      "TypeError",
      "Bearer leak",
      "internal_note",
      "never in a receipt",
      "not-a-list",
    ])
      expect(text).not.toContain(leak);
    const results = (body as { verification: { results: { result_id: string }[] } }).verification
      .results;
    expect(results.length).toBeGreaterThan(0);
  }
  // Unauthorized callers still get the same generic 404.
  for (const key of [await t.humanKey(t.B), await t.agentKey(t.A, t.A.agent2)]) {
    const other = await receipt(key, odd);
    expect([other.status, await json(other)]).toEqual([404, GENERIC_NOT_FOUND]);
  }
});
