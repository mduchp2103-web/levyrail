// docs/connectors/woocommerce.md §1 to §4, §9: `woocommerce.create_product`. Pure; the store that
// receives the customer's read key comes from the connected account, never from the payload.
import {
  AdapterPayloadError,
  SnapshotError,
  actionSnapshot,
  canonicalPayload,
  createRegistry,
} from "@levyrail/actions-core";
import { describe, expect, it } from "vitest";
import {
  CONNECTOR_READ_PORT,
  WOOCOMMERCE_CREATE_PRODUCT_ERROR_CODES,
  judgeWooProduct,
  woocommerceCreateProductAdapter as adapter,
  woocommerceRefundOrderAdapter,
} from "../src/index.js";
import { type FakeWooProduct, fakeWooProducts } from "./support/fake-woocommerce-products.js";

const never = (): never => {
  throw new Error("expected a value");
};
const omit = (o: Record<string, unknown>, ...keys: string[]) =>
  Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));

const STORE = "shop.example.com";
const ok = { store: STORE, slug: "blue-mug", name: "Blue mug", status: "publish" };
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

describe("woocommerce.create_product prepare", () => {
  it("accepts the payload and names schema, target and host (the store)", () => {
    expect(prepare(ok)).toEqual({
      payload_schema: "levyrail.woocommerce_create_product.v1",
      payload: ok,
      target: { host: STORE, url: `https://${STORE}/wp-json/wc/v3/products` },
    });
    expect(prepare({ ...ok, status: "draft" }).payload).toMatchObject({ status: "draft" });
    const acct = "11111111-1111-4111-8111-111111111111";
    expect(prepare({ ...ok, account: acct }).payload).toMatchObject({ account: acct });
  });

  it("refuses with a code of the closed list, at the path", () => {
    expect(refused({ ...ok, extra: 1 })).toBe("unknown_field $.extra");
    expect(refused({ ...ok, price: "9.99" })).toBe("unknown_field $.price");
    for (const k of ["store", "slug", "name", "status"])
      expect(refused(omit(ok, k))).toBe(`missing_field $.${k}`);
    expect(refused({ ...ok, account: "acct_1" })).toBe("invalid_account $.account");
  });

  it("the store is a lower-case host: no scheme, port, path, user info, IP literal or long name", () => {
    for (const bad of [
      `https://${STORE}`,
      `${STORE}:8443`,
      `${STORE}/wp-json`,
      `me@${STORE}`,
      "10.0.0.1",
      "0x7f.0x1",
      "Shop.Example.com",
      "bücher.example",
      "localhost",
      `${"a".repeat(64)}.com`,
      "",
      7,
    ])
      expect(refused({ ...ok, store: bad }), String(bad)).toBe("invalid_store $.store");
  });

  it("the slug is lower-case words joined by single hyphens, at most 200 characters", () => {
    expect(prepare({ ...ok, slug: "a".repeat(200) })).toBeDefined();
    expect(prepare({ ...ok, slug: "a1-b2-c3" })).toBeDefined();
    for (const bad of [
      "",
      "Blue-mug",
      "blue--mug",
      "-blue",
      "blue-",
      "blue mug",
      "blue_mug",
      "blue/mug",
      "bläue",
      "a".repeat(201),
      7,
    ])
      expect(refused({ ...ok, slug: bad }), String(bad)).toBe("invalid_slug $.slug");
  });

  it("a name the store would save differently is refused: trimmed, or with & < > (spec §4)", () => {
    for (const bad of [" Blue mug", "Blue mug ", "Salt & Pepper", "a <b>", "x > y", "\tBlue"])
      expect(refused({ ...ok, name: bad }), JSON.stringify(bad)).toBe("invalid_name $.name");
    expect(prepare({ ...ok, name: "Blue mug, 350 ml (new)" })).toBeDefined();
  });

  it("a plan is built only for a store and a slug of the right form (both end up in a URL)", () => {
    for (const bad of [
      { store: "10.0.0.1" },
      { store: "shop.example.com/x" },
      { store: "SHOP.example.com" },
      { slug: "a/../b" },
      { slug: "a&status=x" },
      { slug: "a".repeat(201) },
    ])
      expect(
        adapter.verification_plan({ ...snap(), payload: { ...snap().payload, ...bad } }),
        JSON.stringify(bad),
      ).toEqual([]);
  });

  it("the name is one line of 1 to 255 characters", () => {
    expect(prepare({ ...ok, name: "é".repeat(255) })).toBeDefined();
    for (const bad of ["", "   ", "x".repeat(256), "two\nlines", "a\u2028b", "a\u0000b", 5])
      expect(refused({ ...ok, name: bad }), String(bad)).toBe("invalid_name $.name");
  });

  it("the status is publish or draft: a product the agent could not make live or a state it cannot choose is refused", () => {
    for (const bad of ["pending", "private", "future", "trash", "Publish", "", 1])
      expect(refused({ ...ok, status: bad }), String(bad)).toBe("invalid_status $.status");
  });

  it("every code it can raise is in the published closed list", () => {
    expect([...WOOCOMMERCE_CREATE_PRODUCT_ERROR_CODES].sort()).toEqual(
      [
        "invalid_account",
        "invalid_name",
        "invalid_slug",
        "invalid_status",
        "invalid_store",
        "missing_field",
        "unknown_field",
      ].sort(),
    );
  });
});

describe("woocommerce.create_product estimate", () => {
  const known = (amount_micros: string) =>
    ({ state: "known", amount_micros, currency: "EUR", basis: "customer_estimate" }) as const;
  it("is a declared 0", () => {
    expect(adapter.estimate(prepare(ok), known("0"))).toEqual(known("0"));
    try {
      adapter.estimate(prepare(ok), known("1"));
      throw new Error("expected invalid_estimate");
    } catch (e) {
      expect((e as SnapshotError).code).toBe("invalid_estimate");
    }
    try {
      adapter.estimate(prepare(ok), null);
      throw new Error("expected estimate_required");
    } catch (e) {
      expect((e as SnapshotError).code).toBe("estimate_required");
    }
  });
});

const snap = (payload: unknown = ok) => {
  const p = prepare(payload);
  return actionSnapshot({
    action_type: "woocommerce.create_product",
    execution_mode: "delegated",
    org_id: "org-a",
    agent_id: "agent-a",
    payload_schema: p.payload_schema,
    payload: p.payload,
    target: p.target,
    estimate: { state: "known", amount_micros: "0", currency: "EUR", basis: "customer_estimate" },
    expires_at: "2026-12-06T00:00:00Z",
  }).snapshot;
};

describe("woocommerce.create_product verification plan and registry", () => {
  it("the plan names the store (for the port to check against the account), the slug, the name and the status", () => {
    expect(adapter.verification_plan(snap())).toEqual([
      {
        check: "connector_read",
        params: {
          provider: "woocommerce",
          store: STORE,
          slug: "blue-mug",
          name: "Blue mug",
          status: "publish",
        },
      },
    ]);
    expect(adapter.verification_plan({ ...snap(), payload_schema: "levyrail.custom.v1" })).toEqual(
      [],
    );
  });

  it("registers next to woocommerce.refund_order as a delegated-only adapter", () => {
    const reg = createRegistry([woocommerceRefundOrderAdapter, adapter]);
    expect(reg.resolve("woocommerce.create_product", "delegated")).toBe(adapter);
    expect(reg.resolve("woocommerce.create_product", "managed")).toEqual({
      refused: "execution_mode_not_allowed",
    });
    expect(adapter.capabilities).toEqual({
      execute: false,
      observe: true,
      verify: true,
      report_cost: false,
    });
  });
});

const T0 = "2026-12-05T10:00:00.000Z";
const PRODUCT: FakeWooProduct = {
  id: "501",
  slug: "blue-mug",
  name: "Blue mug",
  status: "publish",
  type: "simple",
  date_created_gmt: "2026-12-05T10:00:30",
};

describe("what a read proves (spec §4)", () => {
  const plan = () => (adapter.verification_plan(snap())[0] ?? never()).params;
  const read = async (f: ReturnType<typeof fakeWooProducts>, issued = T0) =>
    judgeWooProduct(
      plan(),
      await f.port({ token_issued_at: issued, reported_object_id: null })({
        provider: "woocommerce",
        operation: "product_by_slug",
        params: plan() as never,
        action_id: "a1",
      }),
    );

  it("passes for the one product of the approved slug: its name and status, made after the token", async () => {
    const f = fakeWooProducts(STORE, [PRODUCT]);
    const r = await read(f);
    expect(r.result).toBe("pass");
    expect(r.evidence).toEqual({
      provider: "woocommerce",
      verdict: "pass",
      object_id: `${STORE}/product/501`,
      object_status: "publish",
      amount_minor: null,
      currency: null,
      created_at: "2026-12-05T10:00:30Z",
      failed: null,
      matched_by: null,
      error: null,
    });
    expect(f.calls).toEqual([
      {
        method: "GET",
        host: STORE,
        path: "/wp-json/wc/v3/products",
        query: {
          slug: "blue-mug",
          status: "any",
          _fields: "id,slug,name,status,type,date_created_gmt",
        },
      },
    ]);
  });

  it("a tampered plan (a store or slug of the wrong form, a status that cannot pass) is invalid_plan", async () => {
    const f = fakeWooProducts(STORE, [PRODUCT]);
    const port = f.port({ token_issued_at: T0, reported_object_id: null });
    for (const bad of [{ store: "10.0.0.1" }, { slug: "a&status=x" }, { status: "pending" }]) {
      const p = { ...(plan() as object), ...bad };
      const r = judgeWooProduct(
        p,
        await port({
          provider: "woocommerce",
          operation: "product_by_slug",
          params: p as never,
          action_id: "a1",
        }),
      );
      expect(r.evidence, JSON.stringify(bad)).toMatchObject({ error: "invalid_plan" });
    }
  });

  it("a field of the wrong type, an empty type or a status of another form is malformed or null", async () => {
    for (const bad of [{ name: 5 }, { status: null }, { type: "" }, { type: 7 }]) {
      const r = await read(fakeWooProducts(STORE, [{ ...PRODUCT, ...bad } as never]));
      expect(r.result, JSON.stringify(bad)).toBe("unknown");
      expect(r.evidence, JSON.stringify(bad)).toMatchObject({ error: "malformed" });
    }
    // a status that is not a plain lower-case word never reaches evidence
    const odd = await read(fakeWooProducts(STORE, [{ ...PRODUCT, status: "Publish" }]));
    expect(odd.evidence).toMatchObject({ failed: "status", object_status: null });
    const long = await read(fakeWooProducts(STORE, [{ ...PRODUCT, status: "x".repeat(30) }]));
    expect(long.evidence).toMatchObject({ failed: "status", object_status: null });
  });

  it("a draft is what a draft was approved to be, and passes only as a draft", async () => {
    const draft = (patch: Partial<FakeWooProduct>) => ({ ...PRODUCT, status: "draft", ...patch });
    const p = (adapter.verification_plan(snap({ ...ok, status: "draft" }))[0] ?? never()).params;
    const f = fakeWooProducts(STORE, [draft({})]);
    const r = judgeWooProduct(
      p,
      await f.port({ token_issued_at: T0, reported_object_id: null })({
        provider: "woocommerce",
        operation: "product_by_slug",
        params: p as never,
        action_id: "a1",
      }),
    );
    expect(r.result).toBe("pass");
    expect(r.evidence).toMatchObject({ object_status: "draft" });
    expect((await read(fakeWooProducts(STORE, [draft({})]))).evidence).toMatchObject({
      failed: "status",
    });
  });

  it("never VERIFIED: an older product, another name, another status", async () => {
    const cases: [Partial<FakeWooProduct>, string][] = [
      [{ date_created_gmt: "2026-12-05T09:00:00" }, "object_older_than_token"],
      [{ name: "Red mug" }, "title"],
      [{ name: "Blue mug " }, "title"],
      [{ name: "blue mug" }, "title"],
      [{ status: "draft" }, "status"],
      [{ status: "pending" }, "status"],
      [{ status: "private" }, "status"],
      [{ status: "future" }, "status"],
      [{ status: "trash" }, "status"],
    ];
    for (const [patch, failed] of cases) {
      const r = await read(fakeWooProducts(STORE, [{ ...PRODUCT, ...patch }]));
      expect(r.result, failed + JSON.stringify(patch)).toBe("fail");
      expect(r.evidence).toMatchObject({ verdict: "mismatch", failed, error: null });
    }
  });

  it("found: none, two drafts of one slug, a variation, a product of another slug, a cut list", async () => {
    const none = await read(fakeWooProducts(STORE, []));
    expect(none.evidence).toMatchObject({ error: "item_not_found", object_id: null });
    const two = await read(
      fakeWooProducts(STORE, [
        { ...PRODUCT, status: "draft" },
        { ...PRODUCT, id: "502", status: "draft" },
      ]),
    );
    expect(two.result).toBe("unknown");
    expect(two.evidence).toMatchObject({ error: "ambiguous", object_id: null });
    const variation = await read(fakeWooProducts(STORE, [{ ...PRODUCT, type: "variation" }]));
    expect(variation.evidence).toMatchObject({ verdict: "unknown", error: "malformed" });
    // A port that answers another product under this slug is caught.
    const f = fakeWooProducts(STORE, [PRODUCT]);
    const ok1 = await f.port({ token_issued_at: T0, reported_object_id: null })({
      provider: "woocommerce",
      operation: "product_by_slug",
      params: plan() as never,
      action_id: "a1",
    });
    const lying =
      ok1.result === "ok"
        ? { ...ok1, objects: ok1.objects.map((o) => ({ ...o, slug: "red-mug" })) }
        : ok1;
    expect(judgeWooProduct(plan(), lying).evidence).toMatchObject({ error: "malformed" });
    const cut = fakeWooProducts(STORE, [PRODUCT]);
    cut.state.mode = "truncated";
    expect((await read(cut)).evidence).toMatchObject({ error: "list_truncated" });
  });

  it("a product id of the wrong form is malformed and never in a key", async () => {
    for (const id of ["abc", "0", "012", "1/2", "9".repeat(21), ""]) {
      const r = await read(fakeWooProducts(STORE, [{ ...PRODUCT, id }]));
      expect(r.evidence, id).toMatchObject({ error: "malformed", object_id: null });
    }
  });

  it("time: the store's clock is corrected by its Date header, in a window of 2 seconds", async () => {
    const at = async (created: string, header?: string | null) => {
      const f = fakeWooProducts(STORE, [{ ...PRODUCT, date_created_gmt: created }]);
      if (header !== undefined) f.state.date_header = header;
      return read(f);
    };
    expect((await at("2026-12-05T10:00:03")).result).toBe("pass");
    expect((await at("2026-12-05T10:00:01")).evidence).toMatchObject({
      error: "same_second_as_token",
    });
    expect((await at("2026-12-05T09:59:57")).evidence).toMatchObject({
      failed: "object_older_than_token",
    });
    // A store 3 s ahead, a product 1 s before the token on its own clock: older, not a pass.
    const ahead = await at("2026-12-05T09:59:59", new Date("2026-12-05T10:00:33Z").toUTCString());
    expect(ahead.evidence).toMatchObject({ failed: "object_older_than_token" });
    for (const header of [null, "soon", new Date("2026-12-05T10:00:36Z").toUTCString()])
      expect((await at("2026-12-05T10:00:20", header)).evidence, String(header)).toMatchObject({
        error: "clock_skew",
      });
    for (const created of ["2026-12-05T10:00:30+00:00", "2026-12-05T10:00:30Z", ""])
      expect((await at(created)).evidence, created).toMatchObject({
        error: "malformed",
        created_at: null,
      });
    // A slow read cannot make an older product pass: the offset is read from the send.
    const slow = fakeWooProducts(STORE, [{ ...PRODUCT, date_created_gmt: "2026-12-05T09:59:58" }]);
    slow.state.sent_at = "2026-12-05T10:00:00.000Z";
    slow.state.fetched_at = "2026-12-05T10:00:05.000Z";
    expect((await read(slow)).evidence).toMatchObject({ error: "same_second_as_token" });
  });

  it("no answer is unknown, never a fail: no credential, store down", async () => {
    for (const [mode, error] of [
      ["no_credential", "no_credential"],
      ["unavailable", "provider_unavailable"],
    ] as const) {
      const f = fakeWooProducts(STORE, [PRODUCT]);
      f.state.mode = mode;
      const r = await read(f);
      expect(r.result).toBe("unknown");
      expect(r.evidence).toMatchObject({ verdict: "unknown", error });
    }
    expect((await read(fakeWooProducts(STORE, [PRODUCT]), "not a time")).evidence).toMatchObject({
      error: "invalid_plan",
    });
    expect(
      judgeWooProduct({ provider: "stripe" }, { result: "unavailable", code: "no_credential" }),
    ).toMatchObject({ result: "unknown", evidence: { error: "invalid_plan", object_id: null } });
  });

  it("port contract: the key goes only to the account's store, another store in the payload gets no request", async () => {
    const f = fakeWooProducts("other.example.com", [PRODUCT]);
    const r = await read(f);
    expect(r.evidence).toMatchObject({ error: "account_mismatch" });
    expect(f.calls).toEqual([]);
  });

  it("two tenants, two stores: the object id names the store, so one product id is two keys", async () => {
    const a = await read(fakeWooProducts(STORE, [PRODUCT]));
    const otherPlan = (
      adapter.verification_plan(snap({ ...ok, store: "two.example.org" }))[0] ?? never()
    ).params;
    const fb = fakeWooProducts("two.example.org", [PRODUCT]);
    const b = judgeWooProduct(
      otherPlan,
      await fb.port({ token_issued_at: T0, reported_object_id: null })({
        provider: "woocommerce",
        operation: "product_by_slug",
        params: otherPlan as never,
        action_id: "a2",
      }),
    );
    expect(a.evidence.object_id).toBe(`${STORE}/product/501`);
    expect(b.evidence.object_id).toBe("two.example.org/product/501");
    expect(fb.calls.every((c) => c.host === "two.example.org")).toBe(true);
  });

  it("no content: a name, a slug and a description canary are not in the evidence, pass or fail", () => {
    const canary = "CANARY-name-4711";
    const planned = (
      adapter.verification_plan(snap({ ...ok, slug: "canary-slug", name: canary }))[0] ?? never()
    ).params;
    const dirty = {
      ...PRODUCT,
      slug: "canary-slug",
      name: canary,
      created_gmt: PRODUCT.date_created_gmt,
      store_date: new Date("2026-12-05T10:00:30Z").toUTCString(),
      sent_at: "2026-12-05T10:00:30.000Z",
      fetched_at: "2026-12-05T10:00:30.000Z",
      description: `${canary} long description`,
      price: "9.99",
    };
    for (const o of [dirty, { ...dirty, name: `${canary}!` }]) {
      const j = judgeWooProduct(planned, {
        result: "ok",
        context: { token_issued_at: T0, reported_object_id: null },
        objects: [o],
        truncated: false,
      });
      expect(j.result === "pass" || j.result === "fail").toBe(true);
      expect(JSON.stringify(j)).not.toContain(canary);
      expect(JSON.stringify(j)).not.toContain("canary-slug");
    }
    expect(JSON.stringify(plan())).not.toContain("description");
  });
});

describe("observe_result (leaving UNKNOWN)", () => {
  const ctx = (ports: Record<string, unknown>) => ({
    org_id: "org-a",
    action_id: "a1",
    snapshot: snap(),
    credential_ref: null,
    ports,
  });
  const observe = async (c: Parameters<NonNullable<typeof adapter.observe_result>>[0]) =>
    (await adapter.observe_result?.(c)) ?? never();
  const port = (f: ReturnType<typeof fakeWooProducts>) => ({
    [CONNECTOR_READ_PORT]: f.port({ token_issued_at: T0, reported_object_id: null }),
  });

  it("present on a pass, not_seen on a mismatch, inconclusive without a port or an answer", async () => {
    expect(await observe(ctx(port(fakeWooProducts(STORE, [PRODUCT]))))).toMatchObject({
      kind: "present",
      external_action_id: `${STORE}/product/501`,
    });
    const old = fakeWooProducts(STORE, [{ ...PRODUCT, date_created_gmt: "2026-12-05T09:00:00" }]);
    expect((await observe(ctx(port(old)))).kind).toBe("not_seen");
    expect(await observe(ctx({}))).toEqual({ kind: "inconclusive", code: "no_port" });
    const down = fakeWooProducts(STORE, [PRODUCT]);
    down.state.mode = "unavailable";
    expect(await observe(ctx(port(down)))).toEqual({
      kind: "inconclusive",
      code: "provider_unavailable",
    });
    const noPlan = {
      ...ctx(port(fakeWooProducts(STORE, []))),
      snapshot: { ...snap(), payload_schema: "x" },
    };
    expect(await observe(noPlan)).toEqual({ kind: "inconclusive", code: "no_plan" });
  });
});
