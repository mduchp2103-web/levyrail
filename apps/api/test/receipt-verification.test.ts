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
  const id = await approved();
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
      address_class: null,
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
  const one = await approved(0, "k1");
  const two = await approved(1, "k2");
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

it("stored evidence is never sent verbatim: unknown fields dropped, bad shapes and URLs neutralised", async () => {
  const id = await approved(0, "k3");
  const job = await verifyJob(id);
  const hostile = {
    fetched_at: "2027-03-04T10:00:05Z",
    url: "https://u:pw@a1.example/p/?token=s3cret#frag",
    final_url: "javascript:alert(1)",
    redirects: [{ status: 301, location: "https://a1.example/x?q=1" }, "junk", { status: "x" }],
    http_status: 200,
    address_class: "internal",
    body_bytes: -1,
    body_sha256: "not-a-hash",
    markers: { postid_class: "maybe", title: true },
    error: "Error: connect ECONNREFUSED 10.0.0.5:443",
    raw_body: "<html>secret</html>",
    ip: "10.0.0.5",
    request_headers: { authorization: "Basic xyz" },
  };
  const [rowPublic] = await run(
    id,
    job,
    "NOT_CHECKED",
    "UNKNOWN",
    [["public_url", "unknown"]],
    hostile,
  );
  const r = await json(await receipt(await t.humanKey(t.A), id));
  expect(ActionReceipt.safeParse(r).success).toBe(true);
  const text = JSON.stringify(r);
  for (const leak of [
    "s3cret",
    "pw@",
    "frag",
    "raw_body",
    "10.0.0.5",
    "Basic xyz",
    "javascript",
    "q=1",
  ])
    expect(text).not.toContain(leak);
  const item = (r as { verification: { results: { result_id: string; evidence: unknown }[] } })
    .verification.results[0];
  expect(item?.result_id).toBe(rowPublic);
  expect(item?.evidence).toEqual({
    fetched_at: "2027-03-04T10:00:05.000Z",
    url: "https://a1.example/p/",
    final_url: null,
    redirects: [{ status: 301, location: "https://a1.example/x" }],
    http_status: 200,
    address_class: null,
    body_bytes: null,
    body_sha256: null,
    markers: null,
    error: "unrecognised",
  });
});

it("evidence that is not an object (array, string) still yields a schema-valid receipt", async () => {
  const id = await approved(1, "k4");
  const job = await verifyJob(id);
  await run(id, job, "NOT_CHECKED", "UNKNOWN", [["rest_readback", "unknown"]], ["a", "b"]);
  const r = await json(await receipt(await t.humanKey(t.A), id));
  expect(ActionReceipt.safeParse(r).success).toBe(true);
  const ev = (r as { verification: { results: { evidence: Record<string, unknown> }[] } })
    .verification.results[0]?.evidence;
  expect(ev).toMatchObject({ fetched_at: T0.toISOString(), link: null, checks: null, error: null });
});

it("timestamps, CMS strings and redirect hops are validated, not just bounded (independent review of 839ca3a)", async () => {
  const id = await approved(0, "k5");
  const job = await verifyJob(id);
  const pub = {
    fetched_at: "+010000-01-01T00:00:00Z",
    url: "https://a1.example/p/",
    redirects: [
      { status: 301, location: "ftp://a1.example/1" },
      { status: 301.5, location: "https://a1.example/2" },
      { status: -1, location: "https://a1.example/3" },
      { status: 302, location: "https://a1.example/4" },
      { status: 99999, location: "https://a1.example/5" },
      { status: 308, location: "https://a1.example/6" },
    ],
    http_status: -5,
  };
  const rest = {
    fetched_at: "2027-02-30T00:00:00Z",
    post_id: "1<script>",
    status: "<script>alert(1)</script>",
    modified_gmt: "not a time\u0001",
  };
  const ids = await t.db.transaction(async (tx) => {
    const rows = await tx
      .insert(verificationResults)
      .values([
        {
          orgId: t.A.org,
          actionId: id,
          jobId: job,
          check: "public_url",
          result: "unknown",
          evidence: pub,
          checkedAt: T0,
        },
        {
          orgId: t.A.org,
          actionId: id,
          jobId: job,
          check: "rest_readback",
          result: "pass",
          evidence: rest,
          checkedAt: T0,
        },
      ])
      .returning();
    await tx.insert(actionEvents).values({
      orgId: t.A.org,
      actionId: id,
      axis: "verification",
      fromStatus: "NOT_CHECKED",
      toStatus: "UNKNOWN",
      actorKind: "system",
      source: "verifier",
      data: { results: rows.map((r) => r.id) },
      occurredAt: T0,
    });
    return rows.map((r) => r.id);
  });
  expect(ids).toHaveLength(2);
  const r = await json(await receipt(await t.humanKey(t.A), id));
  expect(ActionReceipt.safeParse(r).success).toBe(true);
  const [p, q] = (r as { verification: { results: { evidence: Record<string, unknown> }[] } })
    .verification.results;
  expect(p?.evidence).toMatchObject({
    fetched_at: T0.toISOString(), // year 10000 is not RFC 3339 → the row time
    http_status: null,
    redirects: [
      { status: 301, location: null }, // kept: it explains a blocked redirect
      { status: 302, location: "https://a1.example/4" },
      { status: 308, location: "https://a1.example/6" },
    ],
  });
  expect(q?.evidence).toMatchObject({
    fetched_at: T0.toISOString(), // 30 February is not a date
    post_id: null,
    status: null,
    modified_gmt: null,
  });
});
