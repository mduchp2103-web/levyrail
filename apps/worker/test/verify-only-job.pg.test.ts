// REAL POSTGRES + the real registry, a FAKE connector port: one claimed verify-only job read,
// judged and recorded (ADR-032 §3.3 verdict table, §3.4 a read without an action). The port is a
// recorder, so no HTTP: each request must name the job's verification, never an action, and go
// to the job's own org. Two tenants, A and B, in every case.
import { randomUUID } from "node:crypto";
import { type Adapter, createRegistry } from "@levyrail/actions-core";
import * as connectors from "@levyrail/connectors-verified";
import {
  type ConnectorRead,
  type ConnectorReadRequest,
  notionUpdatePageAdapter,
  shopifyPublishProductAdapter,
} from "@levyrail/connectors-verified";
import {
  type VerificationJob,
  claimVerificationJobs,
  createVerification,
  uuidv7,
  verificationOf,
  withOrg,
} from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import { H, type Org, verificationWorld } from "../../../packages/db/test/verification-fixtures.js";
import { runVerificationJob } from "../src/verify/verify-only.js";

const ALL = Object.entries(connectors)
  .filter(([name]) => name.endsWith("Adapter"))
  .map(([, a]) => a as Adapter);
const registry = createRegistry(ALL);

const PAGE = {
  a: "1c2d3e4f-0000-4000-8000-00000000000a",
  b: "1c2d3e4f-0000-4000-8000-00000000000b",
};
const notionPrepared = (page: string) =>
  notionUpdatePageAdapter.prepare({ page_id: page, properties: { Status: "Done" } });
const NOTION_PARAMS = (page: string) => ({
  provider: "notion",
  page: { id: page },
  properties: { Status: { kind: "string", value: "Done" } },
});

type Read = ConnectorRead<unknown>;
interface Seen {
  readonly orgId: string;
  readonly req: ConnectorReadRequest;
}

describePg("verify-only job: read, judge, record (real Postgres, fake port)", () => {
  let pgx: FreshPostgres;
  let w: ReturnType<typeof verificationWorld>;
  const seen: Seen[] = [];
  /** What the fake provider answers, by the verification the request names. */
  const answers = new Map<string, Read>();
  const port =
    (orgId: string) =>
    (req: ConnectorReadRequest): Promise<Read> => {
      seen.push({ orgId, req });
      const id = (req as { verification_id?: string }).verification_id ?? "";
      return Promise.resolve(answers.get(id) ?? { result: "unavailable", code: "read_failed" });
    };
  const deps = () => ({ db: pgx.worker, registry, port: port as never });

  beforeAll(async () => {
    pgx = await freshPostgres();
    w = verificationWorld(pgx, "Vj");
  });
  afterAll(async () => {
    await pgx.close();
  });
  beforeEach(() => {
    seen.length = 0;
    answers.clear();
  });

  /** What the API stores: `prepare`'s schema and payload (§3.4), or the object as given. */
  const stored = (p: object): Record<string, unknown> => {
    const rest: Record<string, unknown> = { ...p };
    delete rest.target;
    return rest;
  };
  const since = () => new Date(Date.now() - 120_000);
  const shopifyAccount = async (o: Org) => {
    const id = randomUUID();
    await queryRows(
      pgx.admin,
      sql`insert into connector_accounts (id, org_id, provider, label, host, credential_ref, created_by_user_id)
          values (${id}::uuid, ${o.org}::uuid, 'shopify', 'Main', 'demo-shop.myshopify.com', ${`connector/${id}`}, ${o.user}::uuid)`,
    );
    return id;
  };
  /** A verification of `o` as its agent, still reading; its id. */
  const start = async (
    o: Org,
    over: { type?: string; provider?: string; account?: string; object?: string | null; payload?: object; since?: Date } = {}, // prettier-ignore
  ) => {
    const id = uuidv7();
    await withOrg(pgx.app, o.org, (tx) =>
      createVerification(tx, {
        id,
        orgId: o.org,
        agentId: o.agent,
        apiKeyId: o.keys[0],
        userId: null,
        type: over.type ?? "notion.update_page",
        provider: over.provider ?? "notion",
        accountId: over.account ?? o.notion,
        objectId: over.object === undefined ? null : over.object,
        since: over.since ?? since(),
        tier: "lite",
        wait: "async",
        external: null,
        idempotencyKey: `k-${randomUUID()}`,
        requestSha256: H,
        expectedSha256: H,
        payload: stored(over.payload ?? notionPrepared(PAGE.a)),
        maxPerDay: 1_000_000,
      }),
    );
    return id;
  };
  /** Set-up only: a row changed past its guard trigger. */
  const force = (id: string, set: ReturnType<typeof sql>) =>
    pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(sql`update verifications set `.append(set).append(sql` where id = ${id}::uuid`)); // prettier-ignore
    });
  const claim = async (...ids: string[]): Promise<VerificationJob[]> => {
    const jobs = await claimVerificationJobs(pgx.worker, 100, 60);
    return ids.map((id) => {
      const j = jobs.find((x) => x.verificationId === id);
      if (j === undefined) throw new Error(`no job for ${id}`);
      return j;
    });
  };
  const run = (job: VerificationJob) => runVerificationJob(deps(), job);
  const read = (o: Org, id: string) =>
    withOrg(pgx.app, o.org, (tx) => verificationOf(tx, id, { agentId: o.agent }));
  const objectKey = async (id: string) =>
    (await queryRows<{ object_key: string | null }>(pgx.admin, sql`select object_key from verifications where id = ${id}::uuid`))[0]?.object_key; // prettier-ignore
  const ok = (s: Date, objects: unknown[]): Read => ({
    result: "ok",
    context: { token_issued_at: s.toISOString(), reported_object_id: null },
    truncated: false,
    objects,
  });
  const page = (id: string, value: string, edited = new Date().toISOString()) => ({
    id,
    last_edited_time: edited,
    archived: false,
    properties: { Status: { kind: "string", value } },
  });

  it("VERIFIED: each org's job is read once, for its own verification and org, and stored with its evidence", async () => {
    const [a, b] = await w.pair();
    const s = since();
    const va = await start(a, { object: PAGE.a, payload: notionPrepared(PAGE.a), since: s });
    const vb = await start(b, { object: PAGE.b, payload: notionPrepared(PAGE.b), since: s });
    const edited = new Date().toISOString();
    answers.set(va, ok(s, [page(PAGE.a, "Done", edited)]));
    answers.set(vb, ok(s, [page(PAGE.b, "Done", edited)]));
    const [ja, jb] = await claim(va, vb);
    expect(await run(ja as VerificationJob)).toEqual({ outcome: "done", duplicateOf: null });
    expect(await run(jb as VerificationJob)).toEqual({ outcome: "done", duplicateOf: null });

    expect(seen).toEqual([
      { orgId: a.org, req: { provider: "notion", operation: "page", params: NOTION_PARAMS(PAGE.a), verification_id: va } }, // prettier-ignore
      { orgId: b.org, req: { provider: "notion", operation: "page", params: NOTION_PARAMS(PAGE.b), verification_id: vb } }, // prettier-ignore
    ]);
    for (const x of seen) expect(Object.hasOwn(x.req, "action_id")).toBe(false);

    for (const [o, v, p] of [
      [a, va, PAGE.a],
      [b, vb, PAGE.b],
    ] as const) {
      const got = await read(o, v);
      expect(got).toMatchObject({ state: "done", verdict: "VERIFIED", code: null, failed: null, matchedBy: "reported" }); // prettier-ignore
      expect(got?.checks).toHaveLength(1);
      expect(got?.checks[0]).toMatchObject({
        check: "connector_read",
        result: "pass",
        code: null,
        evidence: { provider: "notion", verdict: "pass", object_id: `${p}@${edited}`, properties_checked: "1", failed: null, error: null }, // prettier-ignore
      });
      expect(typeof (got?.checks[0]?.evidence as { fetched_at?: unknown }).fetched_at).toBe("string"); // prettier-ignore
      expect(await objectKey(v)).toBe(`${p}@${edited}`);
    }
    // another org's verification is not found from either side
    expect(await read(a, vb)).toBeNull();
    expect(await read(b, va)).toBeNull();
  });

  it("VERIFIED by key (shopify.publish_product): matched_by search, the evidence's id is the key", async () => {
    const [a, b] = await w.pair();
    const s = since();
    const published = new Date().toISOString();
    const ids: [Org, string, string][] = [];
    for (const [o, n] of [
      [a, "1001"],
      [b, "2002"],
    ] as const) {
      const prepared = shopifyPublishProductAdapter.prepare({ shop: "demo-shop.myshopify.com", handle: "blue-shirt", title: "Blue shirt" }); // prettier-ignore
      const v = await start(o, { type: "shopify.publish_product", provider: "shopify", account: await shopifyAccount(o), payload: prepared, since: s }); // prettier-ignore
      answers.set(v, ok(s, [{ id: n, handle: "blue-shirt", title: "Blue shirt", status: "active", blog_id: null, published_at: published }])); // prettier-ignore
      ids.push([o, v, n]);
    }
    for (const job of await claim(...ids.map(([, v]) => v))) await run(job);
    expect(seen.map((x) => [x.orgId, x.req.operation, (x.req as { verification_id?: string }).verification_id])).toEqual(ids.map(([o, v]) => [o.org, "content", v])); // prettier-ignore
    for (const [o, v, n] of ids) {
      expect(await read(o, v)).toMatchObject({ verdict: "VERIFIED", code: null, matchedBy: "search" }); // prettier-ignore
      expect(await objectKey(v)).toBe(`${n}@${published}`);
    }
  });

  it("MISMATCH: a property that does not hold the value names it as code and failed", async () => {
    const [a, b] = await w.pair();
    const s = since();
    const va = await start(a, { payload: notionPrepared(PAGE.a), since: s });
    const vb = await start(b, { payload: notionPrepared(PAGE.b), since: s });
    answers.set(va, ok(s, [page(PAGE.a, "In progress")]));
    // B: the right value of the wrong kind is also a mismatch
    answers.set(vb, ok(s, [{ ...page(PAGE.b, "Done"), properties: { Status: { kind: "number", value: "Done" } } }])); // prettier-ignore
    for (const job of await claim(va, vb)) await run(job);
    for (const [o, v] of [
      [a, va],
      [b, vb],
    ] as const) {
      const got = await read(o, v);
      expect(got).toMatchObject({ state: "done", verdict: "MISMATCH", code: "properties", failed: "properties", matchedBy: null }); // prettier-ignore
      expect(got?.checks).toMatchObject([{ result: "fail", code: "properties", evidence: { verdict: "mismatch", failed: "properties" } }]); // prettier-ignore
      expect(await objectKey(v)).toBeNull();
    }
  });

  it("NOT_FOUND: a read that answered with no page is page_not_found", async () => {
    const [a, b] = await w.pair();
    const s = since();
    const va = await start(a, { since: s });
    const vb = await start(b, { payload: notionPrepared(PAGE.b), since: s });
    answers.set(va, ok(s, []));
    answers.set(vb, ok(s, []));
    for (const job of await claim(va, vb)) await run(job);
    for (const [o, v] of [[a, va], [b, vb]] as const)
      expect(await read(o, v)).toMatchObject({ verdict: "NOT_FOUND", code: "page_not_found", failed: null, checks: [{ result: "unknown", code: "page_not_found" }] }); // prettier-ignore
  });

  it("a port error: no_credential is UNVERIFIABLE, provider_unavailable is PENDING (lite)", async () => {
    const [a, b] = await w.pair();
    const va = await start(a);
    const vb = await start(b, { payload: notionPrepared(PAGE.b) });
    answers.set(va, { result: "unavailable", code: "no_credential" });
    answers.set(vb, { result: "unavailable", code: "provider_unavailable" });
    for (const job of await claim(va, vb)) expect((await run(job)).outcome).toBe("done");
    expect(await read(a, va)).toMatchObject({ state: "done", verdict: "UNVERIFIABLE", code: "no_credential", failed: null, checks: [{ result: "unknown", code: "no_credential" }] }); // prettier-ignore
    expect(await read(b, vb)).toMatchObject({ state: "done", verdict: "PENDING", code: "provider_unavailable", failed: null, checks: [{ result: "unknown", code: "provider_unavailable" }] }); // prettier-ignore
    expect(seen.map((x) => x.orgId)).toEqual([a.org, b.org]);
  });

  it("no payload to judge (gone, or not of the stored form): UNVERIFIABLE payload_gone, no read", async () => {
    const [a, b] = await w.pair();
    const va = await start(a);
    await force(va, sql`payload = null`);
    const vb = await start(b, { payload: {} });
    const vb2 = await start(b, { payload: { payload_schema: "levyrail.notion_update_page.v1" } });
    for (const job of await claim(va, vb, vb2)) await run(job);
    expect(seen).toEqual([]);
    for (const [o, v] of [[a, va], [b, vb], [b, vb2]] as const)
      expect(await read(o, v)).toMatchObject({ state: "done", verdict: "UNVERIFIABLE", code: "payload_gone", failed: null, checks: [] }); // prettier-ignore
  });

  it("a type that is not verifiable, or not of the row's provider: UNVERIFIABLE invalid_plan, no read", async () => {
    const [a, b] = await w.pair();
    const va = await start(a);
    await force(va, sql`type = 'notion.archive_page'`);
    const vb = await start(b, { payload: notionPrepared(PAGE.b) });
    await force(vb, sql.raw(`provider = 'slack', account_id = '${b.slack}'`));
    // a plan from the payload of another type: the stored schema does not match, no read planned
    const vb2 = await start(b, { payload: shopifyPublishProductAdapter.prepare({ shop: "demo-shop.myshopify.com", handle: "x", title: "X" }) }); // prettier-ignore
    const [ja, jb, jb2] = await claim(va, vb, vb2);
    expect([ja?.type, jb?.provider]).toEqual(["notion.archive_page", "slack"]);
    for (const job of [ja, jb, jb2]) await run(job as VerificationJob);
    expect(seen).toEqual([]);
    for (const [o, v] of [[a, va], [b, vb], [b, vb2]] as const)
      expect(await read(o, v)).toMatchObject({ state: "done", verdict: "UNVERIFIABLE", code: "invalid_plan", failed: null, checks: [] }); // prettier-ignore
  });
  it("a plan of two reads is invalid_plan, never a crash on the one-check rule; no read", async () => {
    const [a, b] = await w.pair();
    const two: Adapter = {
      ...notionUpdatePageAdapter,
      verification_plan: (snap) => [
        ...notionUpdatePageAdapter.verification_plan(snap),
        ...notionUpdatePageAdapter.verification_plan(snap),
      ],
    };
    const va = await start(a);
    const vb = await start(b, { payload: notionPrepared(PAGE.b) });
    for (const job of await claim(va, vb))
      expect((await runVerificationJob({ ...deps(), registry: createRegistry([two]) }, job)).outcome).toBe("done"); // prettier-ignore
    expect(seen).toEqual([]);
    for (const [o, v] of [[a, va], [b, vb]] as const)
      expect(await read(o, v)).toMatchObject({ state: "done", verdict: "UNVERIFIABLE", code: "invalid_plan", checks: [] }); // prettier-ignore
  });

  it("a port that throws is recorded at once as UNVERIFIABLE read_failed, with nothing of the error", async () => {
    const [a, b] = await w.pair();
    const va = await start(a);
    const vb = await start(b, { payload: notionPrepared(PAGE.b) });
    const throwing = () => () => Promise.reject(new Error("Authorization: Bearer SECRET_IN_ERROR"));
    for (const job of await claim(va, vb))
      expect((await runVerificationJob({ ...deps(), port: throwing }, job)).outcome).toBe("done"); // prettier-ignore
    for (const [o, v] of [
      [a, va],
      [b, vb],
    ] as const) {
      const r = await read(o, v);
      expect(r).toMatchObject({ state: "done", verdict: "UNVERIFIABLE", code: "read_failed", failed: null, checks: [] }); // prettier-ignore
      expect(JSON.stringify(r)).not.toContain("SECRET_IN_ERROR");
    }
  });
});
