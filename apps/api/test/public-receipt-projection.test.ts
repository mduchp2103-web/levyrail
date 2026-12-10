// ADR-005 §2.11, docs/api-spec-v1.md §6.6 and §6.6.1: the public receipt is an allowlist copied
// from the private receipt, never the private receipt with fields deleted. No database: valid
// private receipts (each checked against `ActionReceiptV1` first) go in; what comes out is checked
// against `PublicReceiptV1` and searched for every private value, each a unique canary.
import { ActionReceiptV1, PublicReceiptV1 } from "@levyrail/contracts/api";
import { describe, expect, it } from "vitest";
import { projectPublicReceipt } from "../src/public-receipt.js";

const ACTION = "01900000-0000-7000-8000-0000000000aa";
const T = "2026-12-10T10:00:00Z";
const H_SNAPSHOT = "a".repeat(64);

// Canaries: every value below is private, unique in the fixture, and must never be public.
const C = {
  workflow: "01900000-0000-7000-8000-00000000c001",
  site: "01900000-0000-7000-8000-00000000c002",
  approver: "01900000-0000-7000-8000-00000000c003",
  operation: "01900000-0000-7000-8000-00000000c004",
  result1: "01900000-0000-7000-8000-00000000c005",
  result2: "01900000-0000-7000-8000-00000000c006",
  org: "01900000-0000-7000-8000-00000000c007",
  client: "01900000-0000-7000-8000-00000000c008",
  agent: "01900000-0000-7000-8000-00000000c009",
  draftVersion: "CANARY_DRAFT_VERSION",
  body: "CANARY_CONTENT_BODY",
  approverName: "CANARY_APPROVER_NAME",
  userReason: "CANARY_USER_REASON",
  systemText: "Canary free text of the system",
  externalId: "canary_external_id",
  rule: "canary-rule",
  policyHash: "e".repeat(64),
  bodySha: "f".repeat(64),
  contentHash: "d".repeat(64),
  bodyBytes: "18234",
  httpStatus: "206",
  wpModified: "2026-12-10T10:00:59",
  evidencePath: "canary-evidence-path",
  targetPath: "canary-target-path",
  restLink: "canary-rest-link",
  finalUrl: "canary-final-url",
  redirect: "canary-redirect",
  expectedText: "CANARY_EXPECTED_TEXT",
  authExpires: "2026-12-10T10:47:13",
  tokenIssued: "2026-12-10T09:59:01",
  tokenExpires: "2026-12-10T11:11:11",
  reportedAt: "2026-12-10T10:01:17",
  estimate: "250000",
  /** The metered cost of the generic action: a generic public receipt shows no cost at all. */
  metered: "8341",
  genEstimate: "777001",
  reservedNote: "canary_note_reserved",
} satisfies Record<string, string>;
/** Keys of the private receipt that never appear in a public one, at any depth. */
const PRIVATE_KEYS = [
  "receipt_id",
  "workflow_id",
  "execution_mode",
  "sandbox",
  "evidence_level",
  "site_id",
  "draft_version",
  "content",
  "erased_at",
  "policy",
  "expires_at",
  "snapshot_hash",
  "approver",
  "user_id",
  "display_name",
  "reconciliation_pending",
  "manual_check_required",
  "attempt_no",
  "report",
  "token",
  "planned_checks",
  "results",
  "result_id",
  "evidence",
  "mismatch",
  "operation_id",
  "estimated",
  "reserved",
  "metered",
  "reconciled",
  "duplicates",
  "vat",
  "x402",
  "id",
  "http_status",
];

const money = (micros: string, basis: string) => ({
  state: "known" as const,
  amount_micros: micros,
  basis,
});
const na = (note: string) => ({ state: "not_applicable" as const, note });
/** The metered cost of the cms_post action: public (spec §6.6.1), so not a canary. */
const CMS_METERED = "4242";
const event = (
  seq: number,
  axis: string,
  from: string,
  to: string,
  source: string,
  kind: "user" | "agent" | "system" = "system",
  reason: string | null = null,
) => ({
  seq,
  axis,
  from,
  to,
  actor: { kind, id: kind === "user" ? C.approver : null },
  source,
  reason,
  occurred_at: T,
});
const approval = {
  decision: "approve",
  snapshot_hash: H_SNAPSHOT,
  approver: { user_id: C.approver, display_name: C.approverName },
  decided_at: T,
};

const evidenceUrl = `https://shop.example.com/${C.evidencePath}`;
const httpEvidence = {
  fetched_at: T,
  url: evidenceUrl,
  final_url: `https://shop.example.com/${C.finalUrl}`,
  redirects: [{ status: 301, location: `https://shop.example.com/${C.redirect}` }],
  http_status: Number(C.httpStatus),
  address_class: "public",
  body_bytes: Number(C.bodyBytes),
  body_sha256: C.bodySha,
  expected: { status: Number(C.httpStatus), body_contains: true, body_sha256: false },
  checks: { status: true, body_contains: true, body_sha256: null },
  error: null,
};

/** A delegated http.request: a person approved, the agent reported, one public page check passed. */
const generic = {
  schema: "levyrail.receipt.v1",
  receipt_id: `rcpt_${ACTION}`,
  action_id: ACTION,
  workflow_id: null,
  type: "http.request",
  execution_mode: "delegated",
  sandbox: false,
  evidence_level: "verified",
  target: {
    kind: "generic",
    host: "api.example.com:8443",
    url: `https://api.example.com:8443/v1/${C.targetPath}`,
  },
  snapshot: {
    schema: "levyrail.action.v1",
    hash: H_SNAPSHOT,
    content: {
      schema: "levyrail.action.v1",
      action_type: "http.request",
      execution_mode: "delegated",
      org_id: C.org,
      client_id: C.client,
      agent_id: C.agent,
      payload_schema: "levyrail.http_request.v1",
      payload: {
        method: "POST",
        url: `https://api.example.com:8443/v1/${C.targetPath}`,
        summary: C.body,
        verification: {
          check: "http_check",
          url: evidenceUrl,
          expect: { status: Number(C.httpStatus), body_contains: C.expectedText },
        },
      },
      expires_at: `${C.authExpires}Z`,
    },
  },
  policy: {
    version: 3,
    decision: "REQUIRE_APPROVAL",
    matched_rules: [C.rule],
    document_hash: C.policyHash,
  },
  authorization: { status: "AUTHORIZED", expires_at: `${C.authExpires}Z`, approval },
  execution: {
    status: "SUCCEEDED",
    closed_at: T,
    reconciliation_pending: false,
    manual_check_required: false,
    attempts: [],
    report: {
      outcome: "succeeded",
      late: false,
      external_action_id: C.externalId,
      reported_at: `${C.reportedAt}Z`,
    },
    token: { issued_at: `${C.tokenIssued}Z`, expires_at: `${C.tokenExpires}Z`, state: "redeemed" },
  },
  verification: {
    status: "VERIFIED",
    planned_checks: ["http_check"],
    results: [
      {
        result_id: C.result1,
        check: "http_check",
        result: "pass",
        checked_at: T,
        evidence: httpEvidence,
      },
    ],
  },
  cost: {
    currency: "USD",
    lines: [
      {
        kind: "action",
        operation_id: C.operation,
        cost_status: "METERED",
        amount: money(C.metered, "customer_reported"),
        estimated: money(C.estimate, "customer_estimate"),
        reserved: na(C.reservedNote),
        metered: money(C.metered, "customer_reported"),
        reconciled: na("no_billing_source"),
      },
    ],
    total: { state: "known", amount_micros: C.metered },
  },
  vat: null,
  x402: null,
  events: [
    event(1, "authorization", "PENDING", "AUTHORIZED", "approval", "user", C.userReason),
    event(2, "execution", "NOT_STARTED", "DISPATCHING", "token"),
    event(3, "execution", "DISPATCHING", "SUCCEEDED", "report"),
    event(4, "verification", "NOT_CHECKED", "VERIFIED", "verifier"),
  ],
};

const restEvidence = {
  fetched_at: T,
  post_id: "42",
  status: "publish",
  modified_gmt: C.wpModified,
  content_hash: C.contentHash,
  expected_content_hash: C.contentHash,
  checks: { post_id: true, published: true, content: true },
  link: `https://blog.example.com/${C.restLink}`,
  error: null,
};
const publicEvidence = {
  fetched_at: T,
  url: "https://blog.example.com/hello-world/" as string | null,
  final_url: `https://blog.example.com/${C.finalUrl}/`,
  redirects: [{ status: 301, location: `https://blog.example.com/${C.redirect}/` }],
  http_status: 200,
  address_class: "public",
  body_bytes: Number(C.bodyBytes),
  body_sha256: C.bodySha,
  markers: { postid_class: true, title: true },
  error: null,
};
/** A managed WordPress publish: a person approved, the executor published, both reads passed. */
const cms = {
  ...generic,
  workflow_id: C.workflow,
  type: "cms.publish_post",
  execution_mode: "managed",
  target: { kind: "cms_post", site_id: C.site, post_id: "42", draft_version: C.draftVersion },
  snapshot: {
    schema: "levyrail.cms_publish.v1",
    hash: H_SNAPSHOT,
    content: {
      schema: "levyrail.cms_publish.v1",
      action_type: "cms.publish_post",
      org_id: C.org,
      client_id: C.client,
      agent_id: C.agent,
      site_id: C.site,
      post_id: "42",
      draft_version: C.draftVersion,
      title: "Hello world",
      content: C.body,
      expires_at: `${C.authExpires}Z`,
    },
  },
  policy: {
    version: null,
    decision: "REQUIRE_APPROVAL",
    matched_rules: [],
    document_hash: null,
    reason: "no_policy",
  },
  execution: {
    status: "SUCCEEDED",
    closed_at: T,
    reconciliation_pending: false,
    manual_check_required: false,
    attempts: [{ attempt_no: 1, started_at: T, outcome: "succeeded" }],
    report: null,
    token: null,
  },
  verification: {
    status: "VERIFIED",
    planned_checks: ["rest_readback", "public_url"],
    results: [
      {
        result_id: C.result1,
        check: "rest_readback",
        result: "pass",
        checked_at: T,
        evidence: restEvidence,
      },
      {
        result_id: C.result2,
        check: "public_url",
        result: "pass",
        checked_at: T,
        evidence: publicEvidence,
      },
    ],
  },
  cost: {
    currency: "USD",
    lines: [
      {
        kind: "publish",
        operation_id: null,
        cost_status: "NOT_APPLICABLE",
        amount: na("no_per_publish_fee"),
      },
      {
        kind: "generation",
        operation_id: C.operation,
        cost_status: "METERED",
        amount: money(CMS_METERED, "provider_usage"),
        estimated: money(C.genEstimate, "server_cap"),
        reserved: na(C.reservedNote),
        metered: money(CMS_METERED, "provider_usage"),
        reconciled: na("no_billing_source"),
      },
    ],
    total: { state: "known", amount_micros: CMS_METERED },
  },
  events: [
    event(1, "authorization", "PENDING", "AUTHORIZED", "approval", "user", C.userReason),
    event(2, "execution", "NOT_STARTED", "QUEUED", "approval", "user", C.userReason),
    event(3, "execution", "QUEUED", "DISPATCHING", "dispatch", "system", C.systemText),
    event(4, "execution", "DISPATCHING", "SUCCEEDED", "dispatch", "system", "lease_expired"),
    event(5, "verification", "NOT_CHECKED", "VERIFIED", "verifier"),
  ],
};

type Receipt = ActionReceiptV1;
/** A valid private receipt: the fixture must pass the private contract, or the test is void. */
const valid = (value: unknown): Receipt => {
  const parsed = ActionReceiptV1.safeParse(value);
  if (!parsed.success) throw new Error(JSON.stringify(parsed.error.issues, null, 2));
  return parsed.data;
};
/** A receipt changed past what the private contract allows: the projection must still refuse it. */
const forced = (value: unknown): Receipt => value as Receipt;
const clone = <V>(v: V): V => structuredClone(v);
const project = (r: Receipt) => {
  const out = projectPublicReceipt(r);
  if (out !== null) expect(PublicReceiptV1.safeParse(out).success).toBe(true);
  return out;
};

describe("the fixtures are valid private receipts", () => {
  it("passes ActionReceiptV1 for the generic and the cms_post receipt", () => {
    expect(ActionReceiptV1.safeParse(generic).success).toBe(true);
    expect(ActionReceiptV1.safeParse(cms).success).toBe(true);
  });
});

describe("projectPublicReceipt: the generic shape (spec §6.6)", () => {
  it("copies the allowlist exactly, the host without its port", () => {
    expect(project(valid(generic))).toEqual({
      schema: "levyrail.public_receipt.v1",
      action_id: ACTION,
      type: "http.request",
      snapshot: { hash: H_SNAPSHOT },
      target: { host: "api.example.com" },
      verification: { checks: [{ check: "http_check", result: "pass", checked_at: T }] },
    });
  });

  it("leaves target out when the receipt names no host, or a host that is not public", () => {
    const none = clone(generic) as Record<string, unknown>;
    none.target = { kind: "generic" };
    expect(project(valid(none))).not.toHaveProperty("target");
    for (const host of ["localhost:8080", "10.0.0.1", "intranet.corp", "127.1"]) {
      const local = clone(generic) as Record<string, unknown>;
      local.target = { kind: "generic", host, url: `https://${host}/x` };
      const out = project(valid(local));
      expect(out, host).not.toBeNull();
      expect(out, host).not.toHaveProperty("target");
    }
  });
});

describe("projectPublicReceipt: a cms.publish_post receipt (spec §6.6.1)", () => {
  it("copies the allowed column exactly", () => {
    expect(project(valid(cms))).toEqual({
      schema: "levyrail.public_receipt.v1",
      action_id: ACTION,
      type: "cms.publish_post",
      snapshot: { hash: H_SNAPSHOT, schema: "levyrail.cms_publish.v1", title: "Hello world" },
      target: {
        host: "blog.example.com",
        post_id: "42",
        link: "https://blog.example.com/hello-world/",
      },
      authorization: {
        status: "AUTHORIZED",
        approval: { decision: "approve", decided_at: T, approved_by: "client_approver" },
      },
      execution: {
        status: "SUCCEEDED",
        closed_at: T,
        attempts: [{ started_at: T, outcome: "succeeded" }],
      },
      verification: {
        status: "VERIFIED",
        checks: [
          { check: "rest_readback", result: "pass", checked_at: T, content_match: true },
          {
            check: "public_url",
            result: "pass",
            checked_at: T,
            url: "https://blog.example.com/hello-world/",
          },
        ],
      },
      cost: {
        currency: "USD",
        lines: [
          { kind: "publish", cost_status: "NOT_APPLICABLE", amount: na("no_per_publish_fee") },
          {
            kind: "generation",
            cost_status: "METERED",
            amount: money(CMS_METERED, "provider_usage"),
          },
        ],
        total: { state: "known", amount_micros: CMS_METERED },
      },
      events: [
        {
          seq: 1,
          axis: "authorization",
          from: "PENDING",
          to: "AUTHORIZED",
          actor: { kind: "user" },
          source: "approval",
          reason: null,
          occurred_at: T,
        },
        {
          seq: 2,
          axis: "execution",
          from: "NOT_STARTED",
          to: "QUEUED",
          actor: { kind: "user" },
          source: "approval",
          reason: null,
          occurred_at: T,
        },
        {
          seq: 3,
          axis: "execution",
          from: "QUEUED",
          to: "DISPATCHING",
          actor: { kind: "system" },
          source: "dispatch",
          reason: null,
          occurred_at: T,
        },
        {
          seq: 4,
          axis: "execution",
          from: "DISPATCHING",
          to: "SUCCEEDED",
          actor: { kind: "system" },
          source: "dispatch",
          reason: "lease_expired",
          occurred_at: T,
        },
        {
          seq: 5,
          axis: "verification",
          from: "NOT_CHECKED",
          to: "VERIFIED",
          actor: { kind: "system" },
          source: "verifier",
          reason: null,
          occurred_at: T,
        },
      ],
    });
  });

  it("an approval by policy is null; a pending cost stays pending, never 0", () => {
    const r = forced({
      ...cms,
      policy: { version: 1, decision: "ALLOW", matched_rules: ["r"], document_hash: C.policyHash },
      authorization: { ...cms.authorization, approval: null },
      cost: {
        currency: "USD",
        lines: [
          {
            kind: "generation",
            operation_id: C.operation,
            cost_status: "PENDING",
            amount: { state: "pending" },
          },
        ],
        total: { state: "pending", known_micros: "0" },
      },
    });
    const out = project(r);
    expect(out?.authorization).toEqual({ status: "AUTHORIZED", approval: null });
    expect(out?.cost).toEqual({
      currency: "USD",
      lines: [{ kind: "generation", cost_status: "PENDING", amount: { state: "pending" } }],
      total: { state: "pending", known_micros: "0" },
    });
  });

  it("shows the title only when the read-back matched the content, and only 1..500 characters", () => {
    const long = clone(cms);
    long.snapshot.content.title = "x".repeat(501);
    expect(project(valid(long))?.snapshot).toEqual({
      hash: H_SNAPSHOT,
      schema: "levyrail.cms_publish.v1",
    });
    const atMost = clone(cms);
    atMost.snapshot.content.title = "x".repeat(500);
    expect(project(valid(atMost))?.snapshot.title).toBe("x".repeat(500));
    const empty = clone(cms);
    empty.snapshot.content.title = "";
    expect(project(valid(empty))?.snapshot).not.toHaveProperty("title");
    const notText = clone(cms) as unknown as { snapshot: { content: unknown } };
    notText.snapshot.content = { title: 7 };
    expect(project(valid(notText))?.snapshot).not.toHaveProperty("title");
    // A read-back that did not match the content (outside the private contract): no title.
    const mismatch = clone(cms);
    const rest = mismatch.verification.results[0];
    if (rest?.check !== "rest_readback") throw new Error("fixture");
    rest.evidence = { ...restEvidence, checks: { post_id: true, published: true, content: false } };
    const out = project(forced(mismatch));
    expect(out?.snapshot).not.toHaveProperty("title");
    expect(out?.verification.checks).toContainEqual({
      check: "rest_readback",
      result: "pass",
      checked_at: T,
      content_match: false,
    });
  });

  it("rebuilds the link from origin and path, with a port that is not 443, on the target host", () => {
    const port = clone(cms);
    const page = port.verification.results[1];
    if (page?.check !== "public_url") throw new Error("fixture");
    page.evidence = { ...publicEvidence, url: "https://Blog.Example.com:8443/a/b" };
    const out = project(valid(port));
    expect(out?.target).toEqual({
      host: "blog.example.com",
      post_id: "42",
      link: "https://blog.example.com:8443/a/b",
    });
    expect(out?.verification.checks).toContainEqual({
      check: "public_url",
      result: "pass",
      checked_at: T,
      url: "https://blog.example.com:8443/a/b",
    });
    const std = clone(cms);
    const p443 = std.verification.results[1];
    if (p443?.check !== "public_url") throw new Error("fixture");
    p443.evidence = { ...publicEvidence, url: "https://blog.example.com:443/a" };
    expect(project(valid(std))?.target?.link).toBe("https://blog.example.com/a");
  });

  it("leaves target out when no passing public page row names a URL, or names a local host", () => {
    const noUrl = clone(cms);
    const page = noUrl.verification.results[1];
    if (page?.check !== "public_url") throw new Error("fixture");
    page.evidence = { ...publicEvidence, url: null };
    const out = project(valid(noUrl));
    expect(out).not.toBeNull();
    expect(out).not.toHaveProperty("target");
    expect(out?.verification.checks).toContainEqual({
      check: "public_url",
      result: "pass",
      checked_at: T,
    });
    const local = clone(cms);
    const lp = local.verification.results[1];
    if (lp?.check !== "public_url") throw new Error("fixture");
    lp.evidence = { ...publicEvidence, url: "https://wp.localhost/hello/" };
    const lo = project(valid(local));
    expect(lo).not.toBeNull();
    expect(lo).not.toHaveProperty("target");
    expect(JSON.stringify(lo)).not.toContain("localhost");
    // Without a public page row at all (outside the private contract): no target either.
    const noRow = clone(cms);
    noRow.verification.results = noRow.verification.results.slice(0, 1);
    const nr = project(forced(noRow));
    expect(nr).not.toHaveProperty("target");
    expect(nr?.verification.checks).toEqual([
      { check: "rest_readback", result: "pass", checked_at: T, content_match: true },
    ]);
  });
});

describe("nothing private reaches the public receipt (canaries)", () => {
  it("holds none of the canaries and none of the private keys, for either type", () => {
    for (const fixture of [generic, cms]) {
      const out = project(valid(fixture));
      expect(out).not.toBeNull();
      const text = JSON.stringify(out);
      for (const [name, canary] of Object.entries(C))
        expect(text.includes(canary), `${fixture.type}: ${name}`).toBe(false);
      for (const key of PRIVATE_KEYS)
        expect(text.includes(`"${key}"`), `${fixture.type}: key ${key}`).toBe(false);
    }
  });

  it("a reason is public only when the system wrote it as a code; a person's never", () => {
    const r = clone(cms);
    r.events = [
      event(1, "authorization", "PENDING", "AUTHORIZED", "approval", "user", "changed_my_mind"),
      event(2, "execution", "NOT_STARTED", "QUEUED", "approval", "user", null),
      event(3, "execution", "QUEUED", "DISPATCHING", "dispatch", "system", "Lease Expired"),
      event(4, "execution", "DISPATCHING", "SUCCEEDED", "dispatch", "system", "x".repeat(65)),
      event(
        5,
        "verification",
        "NOT_CHECKED",
        "VERIFIED",
        "verifier",
        "system",
        "all_checks_passed",
      ),
    ];
    const out = project(valid(r));
    expect(out?.events?.map((e) => e.reason)).toEqual([
      null,
      null,
      null,
      null,
      "all_checks_passed",
    ]);
    // An agent's reason too (outside the private contract's chain): null.
    const agent = clone(cms);
    agent.events = [
      {
        ...event(1, "authorization", "PENDING", "AUTHORIZED", "approval", "agent", "code_like"),
        actor: { kind: "agent", id: C.agent },
      },
    ];
    expect(project(forced(agent))?.events).toEqual([
      {
        seq: 1,
        axis: "authorization",
        from: "PENDING",
        to: "AUTHORIZED",
        actor: { kind: "agent" },
        source: "approval",
        reason: null,
        occurred_at: T,
      },
    ]);
  });
});

describe("fails closed: anything not a verified, public, real action is null", () => {
  it("a sandbox action", () => {
    expect(projectPublicReceipt(valid({ ...generic, sandbox: true }))).toBeNull();
    expect(projectPublicReceipt(valid({ ...cms, sandbox: true }))).toBeNull();
  });

  it("an execution that did not succeed, or a verification that is not VERIFIED", () => {
    for (const status of ["FAILED", "UNKNOWN", "DISPATCHING"])
      expect(
        projectPublicReceipt(forced({ ...generic, execution: { ...generic.execution, status } })),
        status,
      ).toBeNull();
    for (const status of ["NOT_CHECKED", "FAILED", "UNKNOWN"])
      expect(
        projectPublicReceipt(
          forced({ ...generic, verification: { ...generic.verification, status } }),
        ),
        status,
      ).toBeNull();
    for (const level of ["observed", "self_reported", null])
      expect(
        projectPublicReceipt(forced({ ...cms, evidence_level: level })),
        String(level),
      ).toBeNull();
  });

  it("an authorization that is not AUTHORIZED, or an approval that is not an approve", () => {
    for (const status of ["INVALIDATED", "REJECTED", "PENDING"])
      expect(
        projectPublicReceipt(forced({ ...cms, authorization: { ...cms.authorization, status } })),
        status,
      ).toBeNull();
    const rejected = { ...approval, decision: "reject" };
    expect(
      projectPublicReceipt(
        forced({ ...cms, authorization: { ...cms.authorization, approval: rejected } }),
      ),
    ).toBeNull();
    expect(
      projectPublicReceipt(
        forced({ ...generic, authorization: { ...generic.authorization, approval: rejected } }),
      ),
    ).toBeNull();
  });

  it("an erased action", () => {
    const erase = <R extends typeof generic>(r: R) => ({
      ...r,
      snapshot: { ...r.snapshot, content: null, erased_at: T },
      verification: {
        ...r.verification,
        results: r.verification.results.map((x) => ({ ...x, evidence: null })),
      },
    });
    expect(projectPublicReceipt(valid(erase(generic)))).toBeNull();
    expect(projectPublicReceipt(valid(erase(cms as unknown as typeof generic)))).toBeNull();
  });

  it("evidence of a development address only", () => {
    const dev = clone(generic);
    const row = dev.verification.results[0];
    if (row === undefined) throw new Error("fixture");
    row.evidence = { ...httpEvidence, address_class: "dev_allowed" };
    expect(projectPublicReceipt(valid(dev))).toBeNull();
    const devCms = clone(cms);
    const page = devCms.verification.results[1];
    if (page?.check !== "public_url") throw new Error("fixture");
    page.evidence = { ...publicEvidence, address_class: "dev_allowed" };
    expect(projectPublicReceipt(valid(devCms))).toBeNull();
  });

  it("evidence of a connector read only", () => {
    const stripe = forced({
      ...generic,
      type: "stripe.refund",
      target: { kind: "generic" },
      verification: {
        status: "VERIFIED",
        planned_checks: ["connector_read"],
        results: [
          {
            result_id: C.result1,
            check: "connector_read",
            result: "pass",
            checked_at: T,
            evidence: {
              fetched_at: T,
              provider: "stripe",
              verdict: "pass",
              object_id: "re_123",
              object_status: "succeeded",
              amount_minor: "500",
              currency: "USD",
              created_at: T,
              last_edited_time: null,
              posted_at: null,
              properties_checked: null,
              failed: null,
              matched_by: "reported",
              error: null,
            },
          },
        ],
      },
    });
    expect(projectPublicReceipt(stripe)).toBeNull();
  });

  it("a row that did not pass, beside a passing one", () => {
    for (const result of ["fail", "unknown"]) {
      const r = clone(generic);
      r.verification.results.push({
        result_id: C.result2,
        check: "http_check",
        result,
        checked_at: T,
        evidence: httpEvidence,
      });
      expect(projectPublicReceipt(forced(r)), result).toBeNull();
    }
  });

  it("no check to show", () => {
    const r = clone(generic);
    r.verification.results = [];
    expect(projectPublicReceipt(forced(r))).toBeNull();
  });
});
