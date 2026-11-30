// The cms.publish_post wrapper (ADR-006 §2.4; docs/lev-013/spec.md §6.1). Fake ports that count
// their calls: the adapter writes exactly once and never when it cannot.
import {
  type CmsPost,
  type CmsPublishRequest,
  type CmsSiteRef,
  type CmsWriteResult,
  cmsContentHash,
  cmsPublishSnapshot,
} from "@levyrail/contracts";
import { describe, expect, it } from "vitest";
import {
  type AdapterContext,
  AdapterPayloadError,
  CMS_PUBLISH_ERROR_CODES,
  actionSnapshot,
  cmsPublishAdapter,
  createRegistry,
  customAdapter,
  effectiveCapabilities,
  httpRequestAdapter,
} from "../src/index.js";

const ORG_A = "0195f3a0-0000-7000-8000-00000000000a";
const ORG_B = "0195f3a0-0000-7000-8000-00000000000b";
const SITE_A = "0195f3a0-0000-7000-8000-0000000000a1";
const SITE_B = "0195f3a0-0000-7000-8000-0000000000b1";
const AGENT = "0195f3a0-0000-7000-8000-0000000000c1";
const site = (id: string): CmsSiteRef => ({
  id,
  baseUrl: `https://${id.slice(-2)}.example.com`,
  credentialRef: `cms/${id.slice(-2)}`,
});
const payload = (over: Record<string, unknown> = {}) => ({
  site_id: SITE_A,
  post_id: "42",
  draft_version: "2027-01-01T00:00:00",
  title: "Title",
  content: "Body",
  ...over,
});
const snap = (org = ORG_A, siteId = SITE_A, over: { title?: string; content?: string } = {}) =>
  cmsPublishSnapshot({
    org_id: org,
    agent_id: AGENT,
    site_id: siteId,
    post_id: "42",
    draft_version: "2027-01-01T00:00:00",
    title: over.title ?? "Title",
    content: over.content ?? "Body",
    expires_at: "2027-01-02T00:00:00.000Z",
  }).snapshot;
const post = (over: Partial<CmsPost> = {}): CmsPost => ({
  postId: "42",
  status: "publish",
  version: "2027-01-01T00:05:00",
  title: "Title",
  content: "Body",
  link: "https://a1.example.com/?p=42&preview=secret",
  ...over,
});

function ports(
  result: CmsWriteResult | Error = { kind: "succeeded", post: post() },
  read: CmsPost | Error = post(),
) {
  const writes: { site: CmsSiteRef; request: CmsPublishRequest }[] = [];
  const reads: { site: CmsSiteRef; postId: string }[] = [];
  return {
    writes,
    reads,
    writer: {
      publishPost: (s: CmsSiteRef, request: CmsPublishRequest) => {
        writes.push({ site: s, request });
        return result instanceof Error ? Promise.reject(result) : Promise.resolve(result);
      },
    },
    reader: {
      readPost: (s: CmsSiteRef, postId: string) => {
        reads.push({ site: s, postId });
        return read instanceof Error ? Promise.reject(read) : Promise.resolve(read);
      },
    },
  };
}
const ctx = (
  p: ReturnType<typeof ports>,
  over: Partial<AdapterContext> & { siteRef?: CmsSiteRef } = {},
): AdapterContext => ({
  org_id: ORG_A,
  action_id: "0195f3a0-0000-7000-8000-0000000000d1",
  snapshot: snap(),
  credential_ref: null,
  ports: { cms_site: over.siteRef ?? site(SITE_A), cms_writer: p.writer, cms_reader: p.reader },
  ...over,
});
const adapter = cmsPublishAdapter;
const execute = (c: AdapterContext) => {
  if (adapter.execute === undefined) throw new Error("no execute");
  return adapter.execute(c);
};
const observe = (c: AdapterContext) => {
  if (adapter.observe_result === undefined) throw new Error("no observe_result");
  return adapter.observe_result(c);
};
const refused = (p: unknown): [string, string] => {
  try {
    cmsPublishAdapter.prepare(p as Parameters<typeof cmsPublishAdapter.prepare>[0]);
  } catch (e) {
    if (e instanceof AdapterPayloadError) return [e.code, e.path];
    throw e;
  }
  return ["accepted", ""];
};

describe("cms.publish_post adapter", () => {
  it("is managed only, for exactly its type, with a fixed capability set", () => {
    expect(cmsPublishAdapter.types).toEqual(["cms.publish_post"]);
    expect(cmsPublishAdapter.modes).toEqual(["managed"]);
    expect(cmsPublishAdapter.capabilities).toEqual({
      execute: true,
      observe: true,
      verify: true,
      report_cost: false,
    });
    expect("report_cost" in cmsPublishAdapter).toBe(false);
    const registry = createRegistry([cmsPublishAdapter, httpRequestAdapter, customAdapter]);
    expect(registry.resolve("cms.publish_post", "managed")).toBe(cmsPublishAdapter);
    expect(registry.resolve("cms.publish_post", "delegated")).toEqual({
      refused: "execution_mode_not_allowed",
    });
  });

  it("prepare: the closed shape, with the normalisation of cmsPublishSnapshot and no target", () => {
    const prepared = cmsPublishAdapter.prepare(payload());
    expect(prepared).toEqual({
      payload_schema: "levyrail.cms_publish.v1",
      payload: payload(),
      target: null,
    });
    // NFD and CR/LF inputs come out exactly as the approved snapshot holds them.
    for (const [title, content] of [
      ["Café", "line one\r\nline two\rline three"],
      ["Tîtle", "x\r\n"],
      ["plain", "plain"],
    ] as const) {
      const p = cmsPublishAdapter.prepare(payload({ title, content }));
      const s = snap(ORG_A, SITE_A, { title, content });
      expect([p.payload.title, p.payload.content]).toEqual([s.title, s.content]);
    }
    expect(Object.keys(prepared.payload).sort()).toEqual(
      ["content", "draft_version", "post_id", "site_id", "title"].sort(),
    );
  });

  it("prepare refuses every missing, unknown and wrong-typed field with its code", () => {
    for (const k of ["site_id", "post_id", "draft_version", "title", "content"]) {
      const rest = Object.fromEntries(Object.entries(payload()).filter(([key]) => key !== k));
      expect(refused(rest)).toEqual(["missing_field", `$.${k}`]);
      for (const bad of [7, null, true, ["x"], { a: 1 }])
        expect(refused(payload({ [k]: bad }))).toEqual(["invalid_field", `$.${k}`]);
    }
    for (const k of ["site_id", "post_id", "draft_version"])
      expect(refused(payload({ [k]: "" }))).toEqual(["invalid_field", `$.${k}`]);
    expect(refused(payload({ site_id: "not-a-uuid" }))).toEqual(["invalid_field", "$.site_id"]);
    expect(refused(payload({ site_id: SITE_A.toUpperCase() }))).toEqual([
      "invalid_field",
      "$.site_id",
    ]);
    expect(refused(payload({ status: "publish" }))).toEqual(["unknown_field", "$.status"]);
    expect(refused(payload({ credential_ref: "cms/a1" }))).toEqual([
      "unknown_field",
      "$.credential_ref",
    ]);
    expect(refused([])).toEqual(["invalid_field", "$"]);
    expect(refused(null)).toEqual(["invalid_field", "$"]);
    // An empty title or body is the customer's business; the fields are still strings.
    expect(refused(payload({ title: "", content: "" }))).toEqual(["accepted", ""]);
    expect([...CMS_PUBLISH_ERROR_CODES].sort()).toEqual([
      "invalid_field",
      "missing_field",
      "unknown_field",
    ]);
  });

  it("estimate is not_applicable, whatever was declared", () => {
    const prepared = cmsPublishAdapter.prepare(payload());
    const none = { state: "not_applicable", note: "no_per_publish_fee" };
    expect(cmsPublishAdapter.estimate(prepared, null)).toEqual(none);
    expect(
      cmsPublishAdapter.estimate(prepared, {
        state: "known",
        amount_micros: "5",
        currency: "USD",
        basis: "customer_estimate",
      }),
    ).toEqual(none);
  });

  it("plans rest_readback then public_url for its snapshot, and nothing for any other", () => {
    expect(cmsPublishAdapter.verification_plan(snap())).toEqual([
      { check: "rest_readback", params: { post_id: "42" } },
      { check: "public_url", params: {} },
    ]);
    const generic = actionSnapshot({
      action_type: "cms.publish_post",
      execution_mode: "managed",
      org_id: ORG_A,
      agent_id: AGENT,
      payload_schema: "levyrail.cms_publish.v1",
      payload: payload(),
      target: null,
      estimate: { state: "not_applicable", note: "no_per_publish_fee" },
      expires_at: "2027-01-02T00:00:00.000Z",
    }).snapshot;
    expect(cmsPublishAdapter.verification_plan(generic)).toEqual([]);
    expect(effectiveCapabilities(cmsPublishAdapter, snap())).toMatchObject({
      observe: true,
      verify: true,
    });
    expect(effectiveCapabilities(cmsPublishAdapter, generic)).toMatchObject({
      execute: true,
      observe: false,
      verify: false,
    });
  });

  it("execute: one write with the snapshot's fields and the port's site; each result mapped, detail kept", async () => {
    const ok: CmsWriteResult = { kind: "succeeded", post: post() };
    const failed: CmsWriteResult = { kind: "failed", errorClass: "http_4xx", httpStatus: 403 };
    const unknown: CmsWriteResult = { kind: "unknown", reason: "timeout" };
    const cases: [CmsWriteResult, Record<string, unknown>][] = [
      [ok, { kind: "succeeded", external_action_id: "42", detail: ok }],
      [failed, { kind: "failed", code: "http_4xx", detail: failed }],
      [unknown, { kind: "unknown", code: "timeout", detail: unknown }],
    ];
    for (const [result, expected] of cases) {
      const p = ports(result);
      const out = await execute(
        ctx(p, { snapshot: snap(ORG_A, SITE_A, { title: "T\r\nx", content: "C" }) }),
      );
      expect(out).toEqual(expected);
      expect((out as { detail?: unknown }).detail).toBe(result);
      expect(p.writes).toEqual([
        { site: site(SITE_A), request: { postId: "42", title: "T\nx", content: "C" } },
      ]);
      expect(p.reads).toEqual([]);
    }
  });

  it("execute: a throwing writer is unknown (it may have written), still exactly one call", async () => {
    const p = ports(new Error("socket hang up: secret-token"));
    const out = await execute(ctx(p));
    expect(out).toEqual({
      kind: "unknown",
      code: "adapter_error",
      detail: { kind: "unknown", reason: "adapter_error" },
    });
    expect(JSON.stringify(out)).not.toContain("secret-token");
    expect(p.writes).toHaveLength(1);
  });

  it("execute: two tenants, two sites: each write goes to its own site with its own snapshot", async () => {
    const pa = ports();
    const pb = ports();
    await execute(ctx(pa, { org_id: ORG_A, snapshot: snap(ORG_A, SITE_A, { title: "for A" }) }));
    await execute(
      ctx(pb, {
        org_id: ORG_B,
        snapshot: snap(ORG_B, SITE_B, { title: "for B" }),
        siteRef: site(SITE_B),
      }),
    );
    expect(pa.writes.map((w) => [w.site.id, w.request.title])).toEqual([[SITE_A, "for A"]]);
    expect(pb.writes.map((w) => [w.site.id, w.request.title])).toEqual([[SITE_B, "for B"]]);
  });

  it("a misconfigured call is failed before anything is sent: zero writes, zero reads", async () => {
    const generic = actionSnapshot({
      action_type: "http.request",
      execution_mode: "delegated",
      org_id: ORG_A,
      agent_id: AGENT,
      payload_schema: "levyrail.custom.v1",
      payload: {},
      target: null,
      estimate: { state: "known", amount_micros: "0", currency: "USD", basis: "customer_estimate" },
      expires_at: "2027-01-02T00:00:00.000Z",
    }).snapshot;
    const bad = (p: ReturnType<typeof ports>): AdapterContext[] => [
      ctx(p, { snapshot: generic }),
      ctx(p, { org_id: ORG_B }), // the context's org is not the snapshot's
      ctx(p, { siteRef: site(SITE_B) }), // the port's site is not the snapshot's
      { ...ctx(p), ports: {} },
      { ...ctx(p), ports: { cms_site: site(SITE_A), cms_reader: p.reader } },
      { ...ctx(p), ports: { cms_writer: p.writer, cms_reader: p.reader } },
      {
        ...ctx(p),
        ports: { cms_site: { id: SITE_A }, cms_writer: p.writer, cms_reader: p.reader },
      },
      { ...ctx(p), ports: { cms_site: site(SITE_A), cms_writer: {}, cms_reader: p.reader } },
    ];
    const p = ports();
    for (const c of bad(p))
      expect(await execute(c)).toEqual({ kind: "failed", code: "adapter_misconfigured" });
    expect([p.writes.length, p.reads.length]).toEqual([0, 0]);
    // observe_result with the same faults: inconclusive, and nothing is read.
    const q = ports();
    for (const c of [
      ctx(q, { snapshot: generic }),
      ctx(q, { org_id: ORG_B }),
      ctx(q, { siteRef: site(SITE_B) }),
      { ...ctx(q), ports: {} },
      { ...ctx(q), ports: { cms_site: site(SITE_A), cms_writer: q.writer } },
    ])
      expect(await observe(c)).toEqual({ kind: "inconclusive", code: "adapter_misconfigured" });
    expect([q.writes.length, q.reads.length]).toEqual([0, 0]);
  });

  it("observe_result: present, not seen or inconclusive, from one read and no write", async () => {
    const hash = cmsContentHash("Title", "Body");
    const seen = post();
    const cases: [CmsPost | Error, Record<string, unknown>][] = [
      [
        seen,
        {
          kind: "present",
          external_action_id: "42",
          evidence: { post_id: "42", status: "publish", version: seen.version, content_hash: hash },
          detail: seen,
        },
      ],
      [
        new Error("401 with Authorization: Basic c2VjcmV0"),
        { kind: "inconclusive", code: "read_failed" },
      ],
    ];
    for (const [read, expected] of cases) {
      const p = ports(undefined, read);
      const out = await observe(ctx(p));
      expect(out).toEqual(expected);
      expect(JSON.stringify(out)).not.toContain("c2VjcmV0");
      expect(p.reads).toEqual([{ site: site(SITE_A), postId: "42" }]);
      expect(p.writes).toEqual([]);
    }
    for (const other of [
      post({ content: "Another body" }),
      post({ title: "Another title" }),
      post({ status: "draft" }),
      post({ status: "private" }),
    ]) {
      const p = ports(undefined, other);
      const out = await observe(ctx(p));
      expect(out).toMatchObject({ kind: "not_seen", detail: other });
      expect(Object.keys((out as { evidence: object }).evidence).sort()).toEqual(
        ["content_hash", "post_id", "status", "version"].sort(),
      );
      expect((out as unknown as { evidence: { content_hash: string } }).evidence.content_hash).toBe(
        cmsContentHash(other.title, other.content),
      );
    }
    // The read-back compares normalised text: CR/LF and NFD in the CMS's copy are the same post.
    const p = ports(undefined, post({ title: "Café", content: "a\r\nb" }));
    expect(
      await observe(ctx(p, { snapshot: snap(ORG_A, SITE_A, { title: "Café", content: "a\nb" }) })),
    ).toMatchObject({ kind: "present" });
    // The evidence never carries the link (it may hold a preview token), the title or the body.
    const withLink = await observe(ctx(ports()));
    expect(JSON.stringify((withLink as { evidence: unknown }).evidence)).not.toMatch(
      /preview|Title|Body/,
    );
  });
});
