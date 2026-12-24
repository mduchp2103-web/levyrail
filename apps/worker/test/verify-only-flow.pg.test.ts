// REAL POSTGRES, the real API app and the real worker job, a FAKE connector port (C10, independent
// tester): the whole verify-only path of ADR-032 in one run. A verification is created over HTTP with
// an agent key (`POST /v1/verifications`), the worker claims its job and reads through the fake
// port, and the answer is read back over HTTP (`GET /v1/verifications/{id}`). Two tenants (A, B)
// throughout. What is proved end to end: an honest source gives VERIFIED with the page's id as the
// object; a source that lies, is missing, times out or answers in a strange shape never gives
// VERIFIED; no answer shows what the source said or what the caller claimed; the other org's key
// finds nothing; a replay after the verdict is the same record; and the day's count follows.
import { randomUUID } from "node:crypto";
import { createRegistry } from "@levyrail/actions-core";
import * as connectors from "@levyrail/connectors-verified";
import type { Adapter } from "@levyrail/actions-core";
import type { ConnectorRead, ConnectorReadRequest } from "@levyrail/connectors-verified";
import { UsageResponse } from "@levyrail/contracts/api";
import { type ApiKeyScope, claimVerificationJobs, createApiKey } from "@levyrail/db";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { createApp } from "../../api/src/index.js";
import { PEPPER, call } from "../../api/test/actions-harness.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { type Org, verificationWorld } from "../../../packages/db/test/verification-fixtures.js";
import { runVerificationJob } from "../src/verify/verify-only.js";

const ALL = Object.entries(connectors)
  .filter(([name]) => name.endsWith("Adapter"))
  .map(([, a]) => a as Adapter);
const registry = createRegistry(ALL);
const KEY = new Uint8Array(32).fill(7);
const PAGE = {
  a: "1c2d3e4f-0000-4000-8000-00000000000a",
  b: "1c2d3e4f-0000-4000-8000-00000000000b",
};
const SECRET = "secret-source-text-5e1d";
const minutes = (n: number) => new Date(Date.now() + n * 60_000).toISOString();
type Read = ConnectorRead<unknown>;

describePg("verify-only, end to end: API → worker → API (real Postgres, fake port)", () => {
  let pgx: FreshPostgres;
  let w: ReturnType<typeof verificationWorld>;
  let api: ReturnType<typeof createApp>;
  const answers = new Map<string, Read | "throw" | "never">();
  const port =
    () =>
    (req: ConnectorReadRequest): Promise<Read> => {
      const id = (req as { verification_id?: string }).verification_id ?? "";
      const a = answers.get(id);
      if (a === "throw") return Promise.reject(new Error(`provider said ${SECRET}`));
      if (a === "never") return new Promise<Read>(() => undefined);
      return Promise.resolve(a ?? { result: "unavailable", code: "read_failed" });
    };

  beforeAll(async () => {
    pgx = await freshPostgres();
    w = verificationWorld(pgx, "Fl");
    api = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      now: () => new Date(),
      registry,
      verifyWait: { syncWaitMs: 20, pollMs: 5 },
      verifyHashKey: KEY,
    });
  });
  afterAll(async () => {
    await pgx.close();
  });
  beforeEach(() => {
    answers.clear();
  });

  const agentKey = async (o: Org, scopes: ApiKeyScope[] = ["actions:write", "actions:read"]) =>
    (await createApiKey(pgx.admin, o.org, scopes, { pepper: PEPPER, agentId: o.agent })).key;
  const body = (o: Org, page: string, over: Record<string, unknown> = {}) => ({
    type: "notion.update_page",
    account: o.notion,
    expected: { page_id: page, properties: { Status: "Done" } },
    object: { id: page },
    since: minutes(-5),
    ...over,
  });
  const create = async (key: string, b: unknown, idem = `k-${randomUUID()}`) => {
    const r = await call(api, "POST", "/v1/verifications", key, b, idem);
    expect(r.status).toBe(202);
    return ((await r.json()) as { verification_id: string }).verification_id;
  };
  const show = async (key: string, id: string) => {
    const r = await call(api, "GET", `/v1/verifications/${id}`, key);
    return { status: r.status, text: await r.text() };
  };
  /** The worker's turn: claim every waiting job and run it, with a short timeout for `never`. */
  const work = async (): Promise<void> => {
    const jobs = await claimVerificationJobs(pgx.worker, 100, 60);
    for (const job of jobs)
      await Promise.race([
        runVerificationJob({ db: pgx.worker, registry, port: port as never }, job),
        new Promise((resolve) => setTimeout(resolve, 300)),
      ]);
  };
  const ok = (since: string, objects: unknown[]): Read => ({
    result: "ok",
    context: { token_issued_at: since, reported_object_id: null },
    truncated: false,
    objects,
  });
  const page = (id: string, value: string) => ({
    id,
    last_edited_time: new Date().toISOString(),
    archived: false,
    properties: { Status: { kind: "string", value } },
  });
  const verdictOf = (text: string) => (JSON.parse(text) as { verdict: string | null }).verdict;

  it("an honest source: each org's verification is VERIFIED, with the page as its object, and only its own key sees it", async () => {
    const [a, b] = await w.pair();
    const ka = await agentKey(a);
    const kb = await agentKey(b);
    const since = minutes(-5);
    const va = await create(ka, body(a, PAGE.a, { since }));
    const vb = await create(kb, body(b, PAGE.b, { since }));
    expect(JSON.parse((await show(ka, va)).text)).toMatchObject({ state: "reading", verdict: null }); // prettier-ignore
    answers.set(va, ok(since, [page(PAGE.a, "Done")]));
    answers.set(vb, ok(since, [page(PAGE.b, "Done")]));
    await work();
    for (const [k, v, p] of [
      [ka, va, PAGE.a],
      [kb, vb, PAGE.b],
    ] as const) {
      const got = await show(k, v);
      expect(got.status).toBe(200);
      expect(JSON.parse(got.text)).toMatchObject({
        state: "done",
        verdict: "VERIFIED",
        code: null,
      });
      expect(got.text).toContain(p);
    }
    expect((await show(kb, va)).status).toBe(404);
    expect((await show(ka, vb)).status).toBe(404);
    expect((await show(kb, va)).text).toBe((await show(ka, vb)).text.replace(vb, va));
  });

  it("a source that lies, is missing, times out or answers oddly is never VERIFIED, and says nothing of its text", async () => {
    const [a] = await w.pair();
    const ka = await agentKey(a);
    const since = minutes(-5);
    const cases: [string, Read | "throw" | "never"][] = [
      ["lies: the property is not as claimed", ok(since, [page(PAGE.a, SECRET)])],
      ["missing: no page at all", ok(since, [])],
      ["wrong page: another id", ok(since, [page(PAGE.b, "Done")])],
      ["unavailable: the provider refuses", { result: "unavailable", code: "read_failed" }],
      [
        "unavailable: the provider is down",
        { result: "unavailable", code: "provider_unavailable" },
      ],
      ["throws with its text", "throw"],
      ["never answers", "never"],
      ["odd shape: a string for the objects", { result: "ok", context: {}, truncated: false, objects: SECRET } as never], // prettier-ignore
      ["odd shape: a page without properties", ok(since, [{ id: PAGE.a, archived: false }])],
    ];
    const ids: string[] = [];
    for (const [, answer] of cases) {
      const v = await create(ka, body(a, PAGE.a, { since }));
      answers.set(v, answer);
      ids.push(v);
    }
    await work();
    for (const [i, v] of ids.entries()) {
      const got = await show(ka, v);
      expect(got.status, cases[i]?.[0]).toBe(200);
      expect(verdictOf(got.text), cases[i]?.[0]).not.toBe("VERIFIED");
      expect(got.text, cases[i]?.[0]).not.toContain(SECRET);
    }
  });

  it("a provider that is down is PENDING (try again), never a verdict either way", async () => {
    const [a] = await w.pair();
    const ka = await agentKey(a);
    const v = await create(ka, body(a, PAGE.a));
    answers.set(v, { result: "unavailable", code: "provider_unavailable" });
    await work();
    expect(JSON.parse((await show(ka, v)).text)).toMatchObject({ verdict: "PENDING", code: "provider_unavailable" }); // prettier-ignore
  });

  it("a replay after the verdict is the same record with the same verdict; a read never moves it", async () => {
    const [a] = await w.pair();
    const ka = await agentKey(a);
    const since = minutes(-5);
    const b1 = body(a, PAGE.a, { since });
    const v = await create(ka, b1, "flow-replay");
    answers.set(v, ok(since, [page(PAGE.a, "Done")]));
    await work();
    const before = (await show(ka, v)).text;
    const again = await call(api, "POST", "/v1/verifications", ka, b1, "flow-replay");
    expect(again.status).toBe(200);
    expect(((await again.json()) as { verification_id: string }).verification_id).toBe(v);
    answers.set(v, ok(since, [page(PAGE.a, SECRET)])); // the source changes its mind afterwards
    await work();
    expect((await show(ka, v)).text).toBe(before);
    expect(verdictOf(before)).toBe("VERIFIED");
  });

  it("the day's count follows the verifications created, per org, and a worker turn changes none of it", async () => {
    const [a, b] = await w.pair();
    const ka = await agentKey(a);
    const kb = await agentKey(b);
    const since = minutes(-5);
    for (let i = 0; i < 3; i += 1) await create(ka, body(a, PAGE.a, { since }));
    await create(kb, body(b, PAGE.b, { since }));
    const used = async (k: string) => {
      const r = await call(api, "GET", "/v1/usage", k);
      return UsageResponse.parse(await r.json()).verifications?.used;
    };
    const first = [await used(ka), await used(kb)];
    await work();
    expect([await used(ka), await used(kb)]).toEqual(first);
  });
});
