// The cms.unpublish_post wrapper (ADR-020 §3.2, §6 item 2a). Fake ports that count their calls:
// the adapter writes exactly once, the status only, and never when it cannot.
import {
  type CmsPost,
  type CmsSiteRef,
  type CmsUnpublishRequest,
  type CmsWriteResult,
  cmsContentHash,
  cmsPublishSnapshot,
  cmsUnpublishSnapshot,
} from "@levyrail/contracts";
import { describe, expect, it } from "vitest";
import {
  type AdapterContext,
  AdapterPayloadError,
  cmsPublishAdapter,
  cmsUnpublishAdapter,
  createRegistry,
  customAdapter,
  effectiveCapabilities,
  httpRequestAdapter,
  isUndoOnly,
} from "../src/index.js";

const ORG_A = "0195f3a0-0000-7000-8000-00000000000a";
const ORG_B = "0195f3a0-0000-7000-8000-00000000000b";
const SITE_A = "0195f3a0-0000-7000-8000-0000000000a1";
const SITE_B = "0195f3a0-0000-7000-8000-0000000000b1";
const AGENT = "0195f3a0-0000-7000-8000-0000000000c1";
const HASH = cmsContentHash("Title", "Body");
const site = (id: string): CmsSiteRef => ({
  id,
  baseUrl: `https://${id.slice(-2)}.example.com`,
  credentialRef: `cms/${id.slice(-2)}`,
});
const snap = (org = ORG_A, siteId = SITE_A) =>
  cmsUnpublishSnapshot({
    org_id: org,
    agent_id: AGENT,
    site_id: siteId,
    post_id: "42",
    undoes_action_id: "0195f3a0-0000-7000-8000-0000000000e1",
    original_snapshot_hash: "a".repeat(64),
    target_state: { status: "publish", modified_gmt: "2027-01-01T00:05:00", content_hash: HASH },
    summary: null,
    expires_at: "2027-01-02T00:00:00.000Z",
  }).snapshot;
const post = (over: Partial<CmsPost> = {}): CmsPost => ({
  postId: "42",
  status: "draft",
  version: "2027-01-01T00:09:00",
  title: "Title",
  content: "Body",
  link: "https://a1.example.com/?p=42&preview=secret",
  ...over,
});

function ports(
  result: CmsWriteResult | Error = { kind: "succeeded", post: post() },
  read: CmsPost | Error = post(),
) {
  const writes: { site: CmsSiteRef; request: CmsUnpublishRequest }[] = [];
  const publishes: unknown[] = [];
  const reads: { site: CmsSiteRef; postId: string }[] = [];
  return {
    writes,
    publishes,
    reads,
    writer: {
      publishPost: (...args: unknown[]) => {
        publishes.push(args);
        return Promise.resolve({ kind: "failed", errorClass: "never", httpStatus: null } as const);
      },
      unpublishPost: (s: CmsSiteRef, request: CmsUnpublishRequest) => {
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
  over: Partial<AdapterContext> & { siteRef?: CmsSiteRef; writer?: unknown } = {},
): AdapterContext => ({
  org_id: ORG_A,
  action_id: "0195f3a0-0000-7000-8000-0000000000d1",
  snapshot: snap(),
  credential_ref: null,
  ports: {
    cms_site: over.siteRef ?? site(SITE_A),
    cms_writer: "writer" in over ? over.writer : p.writer,
    cms_reader: p.reader,
  },
  ...over,
});
const adapter = cmsUnpublishAdapter;
const execute = (c: AdapterContext) => {
  if (adapter.execute === undefined) throw new Error("no execute");
  return adapter.execute(c);
};
const observe = (c: AdapterContext) => {
  if (adapter.observe_result === undefined) throw new Error("no observe");
  return adapter.observe_result(c);
};

describe("cms.unpublish_post adapter", () => {
  it("is managed only, has no payload, no fee, and the REST read as its one check", () => {
    expect(adapter.types).toEqual(["cms.unpublish_post"]);
    expect(adapter.modes).toEqual(["managed"]);
    const registry = createRegistry([cmsPublishAdapter, cmsUnpublishAdapter]);
    expect(registry.resolve("cms.unpublish_post", "managed")).toBe(cmsUnpublishAdapter);
    expect(registry.resolve("cms.publish_post", "managed")).toBe(cmsPublishAdapter);
    // §3.1: an undo is never built from a request.
    expect(() => adapter.prepare({ site_id: SITE_A, post_id: "42" })).toThrow(AdapterPayloadError);
    expect(() => adapter.prepare({})).toThrow(expect.objectContaining({ code: "undo_only_type" }));
    expect(adapter.estimate({} as never, null)).toEqual({
      state: "not_applicable",
      note: "no_per_publish_fee",
    });
    expect(adapter.verification_plan(snap())).toEqual([
      { check: "rest_readback", params: { post_id: "42" } },
    ]);
    // A publish snapshot is not an undo's: no plan, so nothing reads as verifiable.
    const publish = cmsPublishSnapshot({
      org_id: ORG_A,
      agent_id: AGENT,
      site_id: SITE_A,
      post_id: "42",
      draft_version: "v",
      title: "Title",
      content: "Body",
      expires_at: "2027-01-02T00:00:00.000Z",
    }).snapshot;
    expect(adapter.verification_plan(publish)).toEqual([]);
    expect(effectiveCapabilities(adapter, publish)).toMatchObject({
      observe: false,
      verify: false,
    });
  });

  it("writes once, the post id only, to the snapshot's site; the CMS's result is passed on", async () => {
    for (const [org, siteId] of [
      [ORG_A, SITE_A],
      [ORG_B, SITE_B],
    ] as const) {
      const p = ports();
      const r = await execute(
        ctx(p, { org_id: org, snapshot: snap(org, siteId), siteRef: site(siteId) }),
      );
      expect(r).toMatchObject({ kind: "succeeded", external_action_id: "42" });
      expect(p.writes).toEqual([{ site: site(siteId), request: { postId: "42" } }]);
      expect(p.publishes).toEqual([]);
    }
    const failed = ports({ kind: "failed", errorClass: "http_403", httpStatus: 403 });
    expect(await execute(ctx(failed))).toMatchObject({ kind: "failed", code: "http_403" });
    const unknown = ports({ kind: "unknown", reason: "timeout" });
    expect(await execute(ctx(unknown))).toMatchObject({ kind: "unknown", code: "timeout" });
    // A writer that throws may have written: unknown, never failed, and never sent again.
    const thrown = ports(new Error("socket hang up"));
    expect(await execute(ctx(thrown))).toEqual({
      kind: "unknown",
      code: "adapter_error",
      detail: { kind: "unknown", reason: "adapter_error" },
    });
    expect(thrown.writes).toHaveLength(1);
  });

  it("sends nothing when it cannot: another org, another site, another schema, no unpublish port", async () => {
    const cases: [string, AdapterContext][] = [];
    const p = ports();
    cases.push(["org", ctx(p, { org_id: ORG_B })]);
    cases.push(["site", ctx(p, { siteRef: site(SITE_B) })]);
    cases.push([
      "schema",
      ctx(p, {
        snapshot: cmsPublishSnapshot({
          org_id: ORG_A,
          agent_id: AGENT,
          site_id: SITE_A,
          post_id: "42",
          draft_version: "v",
          title: "Title",
          content: "Body",
          expires_at: "2027-01-02T00:00:00.000Z",
        }).snapshot,
      }),
    ]);
    cases.push(["no unpublish", ctx(p, { writer: { publishPost: p.writer.publishPost } })]);
    cases.push(["no writer", ctx(p, { writer: null })]);
    cases.push(["no credential", ctx(p, { siteRef: { ...site(SITE_A), credentialRef: "" } })]);
    for (const [name, c] of cases)
      expect([name, await execute(c)]).toEqual([
        name,
        { kind: "failed", code: "adapter_misconfigured" },
      ]);
    expect([p.writes, p.publishes]).toEqual([[], []]);
  });

  it("observes by one read: present only as a draft with the text it found; ids and states only", async () => {
    const seen = ports(undefined, post());
    const r = await observe(ctx(seen));
    expect(r).toMatchObject({
      kind: "present",
      external_action_id: "42",
      evidence: {
        post_id: "42",
        status: "draft",
        version: "2027-01-01T00:09:00",
        content_hash: HASH,
      },
    });
    expect(JSON.stringify((r as { evidence: unknown }).evidence)).not.toMatch(/Title|Body|secret/);
    expect(seen.writes).toEqual([]);
    expect(seen.reads).toEqual([{ site: site(SITE_A), postId: "42" }]);
    // Still published, or a draft with other text: not seen.
    expect((await observe(ctx(ports(undefined, post({ status: "publish" }))))).kind).toBe(
      "not_seen",
    );
    const other = await observe(ctx(ports(undefined, post({ content: "Other" }))));
    expect(other).toMatchObject({
      kind: "not_seen",
      evidence: { post_id: "42", status: "draft", content_hash: cmsContentHash("Title", "Other") },
    });
    expect(JSON.stringify((other as { evidence: unknown }).evidence)).not.toMatch(/Title|Other/);
    // A draft at the version the undo found was not moved by a write: not seen.
    const same = post({ version: "2027-01-01T00:05:00" });
    expect((await observe(ctx(ports(undefined, same)))).kind).toBe("not_seen");
    expect(await observe(ctx(ports(undefined, new Error("503"))))).toEqual({
      kind: "inconclusive",
      code: "read_failed",
    });
    const noReader = ports();
    expect(
      await observe({
        ...ctx(noReader),
        ports: { cms_site: site(SITE_A), cms_writer: noReader.writer, cms_reader: {} },
      }),
    ).toEqual({ kind: "inconclusive", code: "adapter_misconfigured" });
    expect(await observe(ctx(ports(), { org_id: ORG_B }))).toEqual({
      kind: "inconclusive",
      code: "adapter_misconfigured",
    });
  });

  it("is the one undo-only adapter here: a forward adapter is never marked (A1)", () => {
    expect(isUndoOnly(cmsUnpublishAdapter)).toBe(true);
    for (const forward of [cmsPublishAdapter, httpRequestAdapter, customAdapter])
      expect(isUndoOnly(forward)).toBe(false);
    // Only `true` counts: a stray value is not a reverse type.
    expect(isUndoOnly({ ...cmsPublishAdapter, undo_only: false as unknown as true })).toBe(false);
  });

  it("the registry says undo-only by type, whatever the mode; only exact types may carry it", () => {
    const r = createRegistry([
      cmsPublishAdapter,
      cmsUnpublishAdapter,
      customAdapter,
      httpRequestAdapter,
    ]);
    expect(r.undoOnly("cms.unpublish_post")).toBe(true);
    // resolve still refuses the delegated mode; undoOnly answers before any mode is asked.
    expect(r.resolve("cms.unpublish_post", "delegated")).toEqual({
      refused: "execution_mode_not_allowed",
    });
    for (const t of ["cms.publish_post", "http.request", "custom.anything", "nope.verb", "BAD", ""])
      expect(r.undoOnly(t), t).toBe(false);
    expect(() => createRegistry([{ ...customAdapter, undo_only: true }])).toThrow(/undo_only/);
    expect(() =>
      createRegistry([{ ...cmsPublishAdapter, undo_only: false as unknown as true }]),
    ).toThrow(/undo_only/);
  });
});
