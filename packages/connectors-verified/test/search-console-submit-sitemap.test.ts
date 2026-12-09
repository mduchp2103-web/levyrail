// docs/debut/f1b-google-webflow-connectors-spec.md §2, §3.2, §6 and ADR-011b §2.1a:
// `search_console.submit_sitemap`. Pure: one canonical `site_url`, a sitemap under it, and a read
// that proves the sitemap was submitted after the token and downloaded since without errors.
import { createHash } from "node:crypto";
import {
  AdapterPayloadError,
  actionSnapshot,
  canonicalPayload,
  createRegistry,
} from "@levyrail/actions-core";
import { describe, expect, it } from "vitest";
import {
  CONNECTOR_READ_PORT,
  SEARCH_CONSOLE_SUBMIT_SITEMAP_ERROR_CODES,
  canonicalSearchConsoleSite,
  judgeSearchConsoleSitemap,
  searchConsoleSubmitSitemapAdapter as adapter,
  webflowPublishItemAdapter,
} from "../src/index.js";
import { type FakeSitemap, fakeSearchConsole } from "./support/fake-search-console.js";

const never = (): never => {
  throw new Error("expected a value");
};
const omit = (o: Record<string, unknown>, ...keys: string[]) =>
  Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));

const SITE = "sc-domain:example.com";
const FEED = "https://www.example.com/sitemap.xml";
const ok = { site_url: SITE, feedpath: FEED };
const prepare = (payload: unknown) => adapter.prepare(canonicalPayload(payload));
const refused = (payload: unknown): string => {
  try {
    prepare(payload);
  } catch (e) {
    if (e instanceof AdapterPayloadError) return `${e.code} ${e.path}`;
    throw e;
  }
  throw new Error("expected a refusal, but the payload was accepted");
};

describe("canonicalSearchConsoleSite (ADR-011b §2.1a)", () => {
  it("gives every spelling of one site one form", () => {
    for (const [input, want] of [
      ["sc-domain:example.com", "sc-domain:example.com"],
      ["SC-Domain:Example.COM.", "sc-domain:example.com"],
      ["sc-domain:bücher.example", "sc-domain:xn--bcher-kva.example"],
      ["https://example.com/", "https://example.com/"],
      ["https://Example.com:443", "https://example.com/"],
      ["HTTPS://WWW.Example.com/Blog", "https://www.example.com/Blog/"],
      ["https://example.com:8443/a/b/", "https://example.com:8443/a/b/"],
      ["https://example.com./shop/../news/", "https://example.com/news/"],
    ])
      expect(canonicalSearchConsoleSite(input), input).toBe(want);
  });

  it("refuses userinfo, a query, a fragment, another scheme, an IP literal, an empty host or > 2048 bytes", () => {
    for (const bad of [
      "http://example.com/",
      "ftp://example.com/",
      "https://user:pw@example.com/",
      "https://@example.com/",
      "https://example.com/?a=1",
      "https://example.com/?",
      "https://example.com/#top",
      "https://127.0.0.1/",
      "https://[::1]/",
      "sc-domain:",
      "sc-domain:10.0.0.1",
      "sc-domain:example.com/path",
      "sc-domain:example.com:443",
      "sc-domain:user@example.com",
      "sc-domain:exa mple.com",
      "example.com",
      `https://example.com/${"a".repeat(2048)}`,
      "",
      7,
      null,
    ])
      expect(canonicalSearchConsoleSite(bad), String(bad)).toBeNull();
  });
});

describe("search_console.submit_sitemap prepare", () => {
  it("accepts the payload, keeps the canonical forms and names the sitemap's read URL", () => {
    const enc = encodeURIComponent;
    expect(prepare(ok)).toEqual({
      payload_schema: "levyrail.search_console_submit_sitemap.v1",
      payload: ok,
      target: {
        host: "searchconsole.googleapis.com",
        url: `https://searchconsole.googleapis.com/webmasters/v3/sites/${enc(SITE)}/sitemaps/${enc(FEED)}`,
      },
    });
    expect(
      prepare({ site_url: "HTTPS://Example.com:443", feedpath: "https://EXAMPLE.com/sitemap.xml" })
        .payload,
    ).toEqual({ site_url: "https://example.com/", feedpath: "https://example.com/sitemap.xml" });
    const acct = "11111111-1111-4111-8111-111111111111";
    expect(prepare({ ...ok, account: acct }).payload).toMatchObject({ account: acct });
  });

  it("refuses with a code of the closed list, at the path", () => {
    expect(refused({ ...ok, sitemap: FEED })).toBe("unknown_field $.sitemap");
    expect(refused(omit(ok, "site_url"))).toBe("missing_field $.site_url");
    expect(refused(omit(ok, "feedpath"))).toBe("missing_field $.feedpath");
    expect(refused({ ...ok, site_url: "http://example.com/" })).toBe("invalid_site_url $.site_url");
    expect(refused({ ...ok, account: "acct_1" })).toBe("invalid_account $.account");
  });

  it("the feedpath is an https URL under the site, with no userinfo or fragment, ≤ 2048 bytes", () => {
    const prefix = { site_url: "https://example.com/blog/" };
    expect(prepare({ ...prefix, feedpath: "https://example.com/blog/sitemap.xml" })).toBeDefined();
    expect(prepare({ ...ok, feedpath: "https://example.com/sitemap.php?page=2" })).toBeDefined();
    expect(prepare({ ...ok, feedpath: "https://a.b.example.com/s.xml" })).toBeDefined();
    for (const [payload, why] of [
      [{ ...ok, feedpath: "http://www.example.com/sitemap.xml" }, "not https"],
      [{ ...ok, feedpath: "https://www.example.com/s.xml#x" }, "a fragment"],
      [{ ...ok, feedpath: "https://u@www.example.com/s.xml" }, "userinfo"],
      [{ ...ok, feedpath: "https://notexample.com/s.xml" }, "another domain"],
      [{ ...ok, feedpath: "https://example.com.evil.test/s.xml" }, "a lookalike"],
      [{ ...prefix, feedpath: "https://example.com/sitemap.xml" }, "outside the prefix"],
      [{ ...prefix, feedpath: "https://example.com/blogger/s.xml" }, "a sibling path"],
      [{ ...ok, feedpath: `https://www.example.com/${"a".repeat(2048)}` }, "too long"],
      [{ ...ok, feedpath: "sitemap.xml" }, "not a URL"],
      [{ ...ok, feedpath: 7 }, "not a string"],
    ] as const)
      expect(refused(payload), why).toBe("invalid_feedpath $.feedpath");
  });

  it("every code it can raise is in the published closed list", () => {
    expect([...SEARCH_CONSOLE_SUBMIT_SITEMAP_ERROR_CODES].sort()).toEqual(
      [
        "invalid_account",
        "invalid_feedpath",
        "invalid_site_url",
        "missing_field",
        "unknown_field",
      ].sort(),
    );
  });
});

const snap = (payload: unknown = ok) => {
  const p = prepare(payload);
  return actionSnapshot({
    action_type: "search_console.submit_sitemap",
    execution_mode: "delegated",
    org_id: "org-a",
    agent_id: "agent-a",
    payload_schema: p.payload_schema,
    payload: p.payload,
    target: p.target,
    estimate: { state: "known", amount_micros: "0", currency: "USD", basis: "customer_estimate" },
    expires_at: "2026-12-10T00:00:00Z",
  }).snapshot;
};

describe("search_console.submit_sitemap plan, estimate and registry", () => {
  it("the plan names the canonical site and sitemap; a non-canonical snapshot plans no read", () => {
    expect(adapter.verification_plan(snap())).toEqual([
      {
        check: "connector_read",
        params: { provider: "search_console", site: { url: SITE }, feedpath: FEED },
      },
    ]);
    const s = snap();
    expect(
      adapter.verification_plan({
        ...s,
        payload: { ...s.payload, site_url: "SC-Domain:Example.com" },
      }),
    ).toEqual([]);
    expect(adapter.verification_plan({ ...s, payload_schema: "levyrail.custom.v1" })).toEqual([]);
  });

  it("the estimate is the declared 0, and it registers as delegated-only", () => {
    const zero = {
      state: "known",
      amount_micros: "0",
      currency: "USD",
      basis: "customer_estimate",
    } as const;
    expect(adapter.estimate(prepare(ok), zero)).toEqual(zero);
    const reg = createRegistry([webflowPublishItemAdapter, adapter]);
    expect(reg.resolve("search_console.submit_sitemap", "delegated")).toBe(adapter);
    expect(reg.resolve("search_console.submit_sitemap", "managed")).toEqual({
      refused: "execution_mode_not_allowed",
    });
  });
});

const T0 = "2026-12-09T10:00:40.250Z"; // the token was issued
const DONE: FakeSitemap = {
  site_url: SITE,
  path: FEED,
  last_submitted: "2026-12-09T10:01:05.000Z",
  last_downloaded: "2026-12-09T10:03:00.000Z",
  errors: "0",
  warnings: "2",
};
const KEY = createHash("sha256").update(`${SITE}\u0000${FEED}`).digest("hex");

describe("what a sitemap read proves (F1b §3.2)", () => {
  const plan = () => (adapter.verification_plan(snap())[0] ?? never()).params;
  const req = (params: unknown = plan()) => ({
    provider: "search_console" as const,
    operation: "sitemap" as const,
    params: params as never,
    action_id: "a1",
  });
  const read = async (f: ReturnType<typeof fakeSearchConsole>, issued = T0) =>
    judgeSearchConsoleSitemap(
      plan(),
      await f.port({ token_issued_at: issued, reported_object_id: null })(req()),
    );
  const one = (over: Partial<FakeSitemap>) => fakeSearchConsole([SITE], [{ ...DONE, ...over }]);

  it("passes when submitted after the token and downloaded since with no error", async () => {
    const f = fakeSearchConsole([SITE, "sc-domain:other.example"], [DONE]);
    const r = await read(f);
    expect(r.result).toBe("pass");
    expect(r.evidence).toEqual({
      provider: "search_console",
      verdict: "pass",
      object_id: `${KEY}@2026-12-09T10:01:05.000Z`,
      object_status: "downloaded",
      submitted_at: "2026-12-09T10:01:05.000Z",
      downloaded_at: "2026-12-09T10:03:00.000Z",
      errors_count: "0",
      warnings_count: "2",
      failed: null,
      error: null,
    });
    const enc = encodeURIComponent;
    expect(f.calls).toEqual([
      {
        method: "GET",
        host: "searchconsole.googleapis.com",
        path: `/webmasters/v3/sites/${enc(SITE)}/sitemaps/${enc(FEED)}`,
      },
    ]);
  });

  it("no evidence holds the site or the sitemap URL", async () => {
    const text = JSON.stringify((await read(one({}))).evidence);
    expect(text).not.toContain("example.com");
    expect(text).not.toContain("sitemap");
  });

  it("the key and the times are one canonical spelling of the submission", async () => {
    const r = await read(one({ last_submitted: "2026-12-09T11:01:05+01:00" }));
    expect(r.evidence).toMatchObject({
      object_id: `${KEY}@2026-12-09T10:01:05.000Z`,
      submitted_at: "2026-12-09T10:01:05.000Z",
    });
  });

  it("a submission before the token is a mismatch; one earlier in the token's own second is unknown", async () => {
    const older = await read(one({ last_submitted: "2026-12-09T10:00:39.999Z" }));
    expect(older.result).toBe("fail");
    expect(older.evidence).toMatchObject({ failed: "object_older_than_token", error: null });
    const skew = await read(one({ last_submitted: "2026-12-09T10:00:40.100Z" }));
    expect(skew.result).toBe("unknown");
    expect(skew.evidence).toMatchObject({ error: "same_second_as_token", failed: null });
    expect((await read(one({ last_submitted: T0 }))).result).toBe("pass");
  });

  it("pending, never downloaded, or downloaded before the submission is unknown pending", async () => {
    for (const over of [
      { is_pending: true },
      { last_downloaded: null },
      { last_downloaded: "2026-12-09T10:01:04.999Z" },
      { is_pending: true, errors: "3" },
    ]) {
      const r = await read(one(over));
      expect(r.result, JSON.stringify(over)).toBe("unknown");
      expect(r.evidence, JSON.stringify(over)).toMatchObject({ error: "pending", failed: null });
    }
  });

  it("errors found on the download after the submission are a mismatch on status", async () => {
    const r = await read(one({ errors: "4" }));
    expect(r.result).toBe("fail");
    expect(r.evidence).toMatchObject({ failed: "status", errors_count: "4" });
  });

  it("counts are digits only, at most 19; anything else is unknown malformed", async () => {
    for (const over of [
      { errors: "-1" },
      { errors: "1.0" },
      { errors: "" },
      { errors: "1e3" },
      { warnings: " 2" },
      { warnings: "9".repeat(20) },
    ]) {
      const r = await read(one(over));
      expect(r.result, JSON.stringify(over)).toBe("unknown");
      expect(r.evidence.error, JSON.stringify(over)).toBe("malformed");
    }
    expect((await read(one({ errors: "007" }))).evidence).toMatchObject({
      verdict: "mismatch",
      errors_count: "7",
    });
  });

  it("an answer naming another sitemap is wrong_parent; another spelling of the same one is not", async () => {
    const r = await read(one({ answer_path: "https://www.example.com/other.xml" }));
    expect(r.result).toBe("fail");
    expect(r.evidence).toMatchObject({ failed: "wrong_parent" });
    const same = await read(one({ answer_path: "https://WWW.example.com:443/sitemap.xml" }));
    expect(same.result).toBe("pass");
  });

  it("a sitemap Google does not list is unknown item_not_found, never a fail", async () => {
    const r = await read(fakeSearchConsole([SITE], []));
    expect(r.result).toBe("unknown");
    expect(r.evidence).toMatchObject({ error: "item_not_found", object_id: null });
  });

  it("an unreadable stamp or token time is unknown, never a pass", async () => {
    for (const over of [{ last_submitted: null }, { last_submitted: "yesterday" }])
      expect((await read(one(over))).evidence).toMatchObject({
        error: "read_failed",
        object_id: null,
      });
    expect((await read(one({ last_downloaded: "soon" }))).evidence.error).toBe("read_failed");
    expect((await read(one({}), "not a time")).evidence.error).toBe("invalid_plan");
  });

  it("a site with no live account of the org reads nothing (D10, several sites)", async () => {
    const f = fakeSearchConsole(["sc-domain:other.example"], [DONE]);
    const r = await read(f);
    expect(r.evidence).toMatchObject({ error: "no_credential" });
    expect(f.calls).toEqual([]);
  });

  it("no answer is unknown with the port's reason, never a fail", async () => {
    for (const [mode, error] of [
      ["unavailable", "provider_unavailable"],
      ["truncated", "read_truncated"],
      ["two", "ambiguous"],
    ] as const) {
      const f = one({});
      f.state.mode = mode;
      expect((await read(f)).evidence.error, mode).toBe(error);
    }
  });

  it("a plan that is not canonical Search Console is unknown invalid_plan", async () => {
    const f = one({});
    const port = f.port({ token_issued_at: T0, reported_object_id: null });
    const good = plan() as Record<string, unknown>;
    for (const bad of [
      null,
      {},
      { ...good, provider: "webflow" },
      { ...good, site: { url: "SC-Domain:example.com" } },
      { ...good, feedpath: "https://notexample.com/s.xml" },
    ])
      expect(judgeSearchConsoleSitemap(bad, await port(req())).evidence.error).toBe("invalid_plan");
  });
});

describe("observe_result (ADR-007 §2.4)", () => {
  const ctx = (port: unknown) =>
    ({ snapshot: snap(), action_id: "a1", ports: { [CONNECTOR_READ_PORT]: port } }) as never;
  const port = (f: ReturnType<typeof fakeSearchConsole>) =>
    f.port({ token_issued_at: T0, reported_object_id: null });
  it("present with the key on a pass, inconclusive while pending, not_seen on errors", async () => {
    expect(
      await adapter.observe_result?.(ctx(port(fakeSearchConsole([SITE], [DONE])))),
    ).toMatchObject({ kind: "present", external_action_id: `${KEY}@2026-12-09T10:01:05.000Z` });
    expect(
      await adapter.observe_result?.(
        ctx(port(fakeSearchConsole([SITE], [{ ...DONE, is_pending: true }]))),
      ),
    ).toEqual({ kind: "inconclusive", code: "pending" });
    expect(
      await adapter.observe_result?.(
        ctx(port(fakeSearchConsole([SITE], [{ ...DONE, errors: "1" }]))),
      ),
    ).toMatchObject({ kind: "not_seen" });
    expect(await adapter.observe_result?.(ctx(undefined))).toEqual({
      kind: "inconclusive",
      code: "no_port",
    });
  });
});
