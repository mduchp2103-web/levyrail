// The client: every route goes to its path with its method, and only the three creating routes carry
// an Idempotency-Key (docs/api-spec-v1.md §1.6); the answer types come from the OpenAPI document.
import { readFileSync } from "node:fs";
import openapiTS, { astToString } from "openapi-typescript";
import { describe, expect, expectTypeOf, it } from "vitest";
import {
  LevyrailError,
  createClient,
  type LevyrailClient,
  type ProposeBody,
} from "../src/index.js";

const KEY = "lr_test_abcd1234_" + "A".repeat(43);
const ID = "01900000-0000-7000-8000-000000000000";
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function setup(replies: Response[]) {
  const seen: { method: string; url: string; key: string | undefined; body: string | undefined }[] =
    [];
  const queue = [...replies];
  let n = 0;
  const client = createClient({
    apiKey: KEY,
    baseUrl: "https://api.example.test",
    newIdempotencyKey: () => `key-${String(++n)}`,
    fetch: (url, init) => {
      const headers = init?.headers as Record<string, string>;
      seen.push({
        method: init?.method ?? "?",
        url: typeof url === "string" ? url.replace("https://api.example.test", "") : "?",
        key: headers["Idempotency-Key"],
        body: typeof init?.body === "string" ? init.body : undefined,
      });
      return Promise.resolve(queue.shift() ?? json({}));
    },
  });
  return { client, seen };
}

/** One call of every operation the client has. */
async function callAll(client: LevyrailClient) {
  const a = client.actions;
  await a.propose({ type: "http.request" } as never);
  await a.get(ID);
  await a.list({ limit: 5, type: "http.request" });
  await a.receipt(ID);
  await a.cancel(ID);
  await a.cancel(ID, { reason: "no longer needed" });
  await a.decide(ID, { decision: "approve", snapshot_hash: "a".repeat(64) } as never);
  await a.issueExecutionToken(ID);
  await a.reportResult(ID, { outcome: "succeeded" } as never);
  await a.resolveUnknown(ID, { resolution: "confirmed_executed" } as never);
  await client.budget.get({ currency: "USD" });
  await client.policy.get();
  await client.policy.publish({ document: {} } as never);
  await client.policy.put({ if_version: null, document: {} } as never);
  await client.killSwitch.get();
  await client.killSwitch.set({ scope: "org", state: "on" } as never);
  await client.usage.get();
  await client.anomaly.alerts();
  await client.anomaly.settings();
  await client.anomaly.setSettings({} as never);
  await a.undo(ID, { summary: "wrong price" });
  await client.verify({} as never);
  await client.getVerification(ID);
  await a.confirmations(ID);
  await client.getVerificationConfirmations(ID);
  // answered with JSON here, so refused after the request: only the route is looked at
  await a.evidencePack(ID).catch(() => undefined);
  await client.getVerificationEvidencePack(ID).catch(() => undefined);
}

describe("routes", () => {
  it("sends every operation to its method and path, and a key only on the three that create", async () => {
    const { client, seen } = setup([]);
    await callAll(client);
    expect(seen.map((s) => `${s.method} ${s.url}${s.key === undefined ? "" : " [key]"}`)).toEqual([
      "POST /v1/actions [key]",
      `GET /v1/actions/${ID}`,
      "GET /v1/actions?limit=5&type=http.request",
      `GET /v1/actions/${ID}/receipt`,
      `POST /v1/actions/${ID}/cancel`,
      `POST /v1/actions/${ID}/cancel`,
      `POST /v1/approvals/${ID}/decision`,
      `POST /v1/actions/${ID}/execution-token [key]`,
      `POST /v1/actions/${ID}/result [key]`,
      `POST /v1/actions/${ID}/resolution`,
      "GET /v1/budget?currency=USD",
      "GET /v1/policy",
      "POST /v1/policy/versions",
      "PUT /v1/policy",
      "GET /v1/kill-switch",
      "POST /v1/kill-switch",
      "GET /v1/usage",
      "GET /v1/anomaly/alerts",
      "GET /v1/anomaly/settings",
      "PUT /v1/anomaly/settings",
      `POST /v1/actions/${ID}/undo [key]`,
      "POST /v1/verifications [key]",
      `GET /v1/verifications/${ID}`,
      `GET /v1/actions/${ID}/confirmations`,
      `GET /v1/verifications/${ID}/confirmations`,
      `GET /v1/actions/${ID}/evidence-pack`,
      `GET /v1/verifications/${ID}/evidence-pack`,
    ]);
    // an optional body that is left out is not sent as `undefined`
    expect(seen[4]?.body).toBeUndefined();
    expect(seen[5]?.body).toBe('{"reason":"no longer needed"}');
    expect(seen[7]?.body).toBeUndefined();
  });

  it("makes a new key for each creating call and honours one the caller chose", async () => {
    const { client, seen } = setup([]);
    await client.actions.propose({} as never);
    await client.actions.propose({} as never);
    await client.actions.propose({} as never, { idempotencyKey: "mine-1" });
    await client.actions.reportResult(ID, {} as never, { idempotencyKey: 'a "b"' });
    expect(seen.map((s) => s.key)).toEqual(['"key-1"', '"key-2"', '"mine-1"', '"a \\"b\\""']);
  });

  it("checks an id before sending anything", async () => {
    const { client, seen } = setup([]);
    for (const call of [
      () => client.actions.get("../x"),
      () => client.actions.receipt("a/b"),
      () => client.actions.cancel(""),
      () => client.actions.decide("..", {} as never),
      () => client.actions.issueExecutionToken("x?y"),
      () => client.actions.reportResult("%2e", {} as never),
      () => client.actions.resolveUnknown(" ", {} as never),
    ])
      await expect(call()).rejects.toBeInstanceOf(TypeError);
    expect(seen).toHaveLength(0);
  });

  it("refuses an API key or an address that is not safe, at creation", () => {
    expect(() => createClient({ apiKey: "has space" })).toThrow(TypeError);
    expect(() => createClient({ apiKey: KEY, baseUrl: "http://api.example.com" })).toThrow(
      TypeError,
    );
    expect(() => createClient({ apiKey: KEY, maxRetries: 11 })).toThrow(TypeError);
  });
});

describe("listAll", () => {
  const page = (ids: string[], next: string | null) =>
    json({ data: ids.map((id) => ({ action_id: id })), next_cursor: next });

  it("follows next_cursor over every page", async () => {
    const { client, seen } = setup([page(["a", "b"], "c1"), page(["c"], "c2"), page([], null)]);
    const got: unknown[] = [];
    for await (const item of client.actions.listAll({ limit: 2 })) got.push(item);
    expect(got).toEqual([{ action_id: "a" }, { action_id: "b" }, { action_id: "c" }]);
    expect(seen.map((s) => s.url)).toEqual([
      "/v1/actions?limit=2",
      "/v1/actions?limit=2&cursor=c1",
      "/v1/actions?limit=2&cursor=c2",
    ]);
  });

  it("stops at a cursor it has already followed, or an empty one, after handing over what the pages held", async () => {
    for (const second of ["c1", ""]) {
      const { client } = setup([page(["a"], "c1"), page(["b"], second), page(["x"], "c9")]);
      const got: unknown[] = [];
      const run = async () => {
        for await (const item of client.actions.listAll()) got.push(item);
      };
      const e = (await run().catch((x: unknown) => x)) as LevyrailError;
      expect([e.code, got.length]).toEqual(["invalid_response", 2]);
    }
  });
});

describe("types", () => {
  it("come from the OpenAPI document", () => {
    type Client = LevyrailClient;
    expectTypeOf<Awaited<ReturnType<Client["actions"]["get"]>>>().toHaveProperty("action_id");
    expectTypeOf<Awaited<ReturnType<Client["actions"]["receipt"]>>>().toHaveProperty("schema");
    expectTypeOf<Awaited<ReturnType<Client["usage"]["get"]>>>().not.toBeNever();
    expectTypeOf<NonNullable<Parameters<Client["budget"]["get"]>[0]>>().toHaveProperty("currency");
  });
});

describe("generated types", () => {
  it("src/generated/openapi.ts is what `pnpm generate` writes from apps/api/openapi.json", async () => {
    const ast = await openapiTS(new URL("../../../apps/api/openapi.json", import.meta.url));
    const checkedIn = readFileSync(new URL("../src/generated/openapi.ts", import.meta.url), "utf8");
    const header =
      "/**\n * This file was auto-generated by openapi-typescript.\n * Do not make direct changes to the file.\n */\n\n";
    expect(checkedIn).toBe(header + astToString(ast));
  });
});

describe("the routes are those of the OpenAPI document", () => {
  const doc = JSON.parse(
    readFileSync(new URL("../../../apps/api/openapi.json", import.meta.url), "utf8"),
  ) as {
    paths: Record<string, Record<string, Record<string, unknown>>>;
  };
  const norm = (path: string) =>
    path.replace(/\{[a-z_]+\}/g, "{}").replace(new RegExp(ID, "g"), "{}");
  /** The public projection (spec §0, §6): not internal, not for the dashboard; the public receipt is not in the client yet. */
  const publicOps = Object.entries(doc.paths).flatMap(([path, item]) =>
    Object.entries(item)
      .filter(
        ([, op]) =>
          op["x-levyrail-status"] !== "internal" &&
          op["x-levyrail-audience"] !== "dashboard" &&
          op.operationId !== "getPublicReceipt" &&
          op.operationId !== "getReceiptKeys" &&
          op.operationId !== "getAnchorAddresses" &&
          op.operationId !== "listPublicAnchors" &&
          op.operationId !== "getPublicAnchor" &&
          op.operationId !== "getPublicAnchorTimestampToken" &&
          op.operationId !== "getPublicAnchorRoot" &&
          op.operationId !== "getPublicEvidencePack" &&
          op.operationId !== "getPublicVerification" &&
          op.operationId !== "getOpenApi" &&
          op.operationId !== "health",
      )
      .map(([method, op]) => ({
        key: `${method.toUpperCase()} ${norm(path.split("?")[0] ?? path)}`,
        creates: ((op.parameters ?? []) as { name?: string }[]).some(
          (x) => x.name === "Idempotency-Key",
        ),
      })),
  );

  it("sends exactly the method and path of each public operation, with a key where the document has one", async () => {
    const { client, seen } = setup([]);
    await callAll(client);
    const sent = new Map<string, boolean>();
    for (const s of seen)
      sent.set(`${s.method} ${norm(s.url.split("?")[0] ?? s.url)}`, s.key !== undefined);
    expect([...sent.keys()].sort()).toEqual(publicOps.map((o) => o.key).sort());
    for (const o of publicOps) expect(sent.get(o.key), o.key).toBe(o.creates);
  });

  it("does not take the managed demo body, which is internal", () => {
    expectTypeOf<ProposeBody>().not.toHaveProperty("workflow_id");
    expectTypeOf<ProposeBody>().toHaveProperty("type");
  });
});
