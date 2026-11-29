// LEV-014: real responses of the implemented routes match the OpenAPI document — status code,
// content type and body schema — for success and for error answers. Two orgs, two sites each.
import { Ajv2020 } from "ajv/dist/2020.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HOUR, T0, call, setupActions } from "../../apps/api/test/actions-harness.js";
import { loadDoc, loadSpec, specTable } from "./doc.js";

const doc = loadDoc();
// zod writes a `pattern` next to every `format`, so formats themselves are not validated.
const ajv = new Ajv2020({ strict: false, allErrors: true, validateFormats: false });
ajv.addSchema(doc, "openapi");

const observed = new Set<string>();

/** Checks `res` against the operation `method template` and returns its parsed body. */
async function conform(res: Response, method: string, template: string, status: number) {
  const where = `${method} ${template} ${String(status)}`;
  const op = doc.paths[template]?.[method.toLowerCase()];
  expect(op, `${where} is documented`).toBeDefined();
  expect(res.status, where).toBe(status);
  const documented = op?.responses?.[String(status)];
  expect(documented, `${where} is a documented status`).toBeDefined();
  const media = status >= 400 ? "application/problem+json" : "application/json";
  expect(res.headers.get("Content-Type") ?? "", where).toMatch(
    new RegExp(`^${media.replace("+", "\\+")}`),
  );
  const ref = (documented?.content?.[media]?.schema as { $ref?: string } | undefined)?.$ref;
  const validate = ajv.getSchema(`openapi${ref ?? ""}`);
  expect(validate, `${where} has a schema`).toBeDefined();
  const body: unknown = await res.json();
  expect(validate?.(body), `${where}: ${JSON.stringify(validate?.errors)}`).toBe(true);
  if (status >= 400) observed.add((body as { code: string }).code);
  return body as Record<string, unknown>;
}

let t: Awaited<ReturnType<typeof setupActions>>;
let agent: string;
let human: string;
beforeAll(async () => {
  t = await setupActions();
  agent = await t.agentKey(t.A);
  human = await t.humanKey(t.A);
});
afterAll(async () => {
  await t.client.close();
});

const RANDOM = "01900000-0000-7000-8000-000000000000";
const expiresIn = (ms: number) => new Date(T0.getTime() + ms).toISOString();
const send = (method: string, path: string, key: string, body?: unknown, idem?: string) =>
  call(t.app, method, path, key, body, idem);

// Org A has two sites with three drafts each: six workflows in all, so the cases below share
// them. `site()` hands the sites out in turn.
let opened = 0;
const site = () => t.A.sites[opened++ % 2] ?? "";

async function open(idem: string) {
  const siteId = site();
  const res = await send("POST", "/v1/workflows", agent, { site_id: siteId }, idem);
  return { siteId, workflow: await conform(res, "POST", "/v1/workflows", 201) };
}

async function propose(idem: string) {
  const { siteId, workflow } = await open(`w-${idem}`);
  const body = { workflow_id: workflow.workflow_id, title: "T", content: "C" };
  const res = await send(
    "POST",
    "/v1/actions",
    agent,
    { ...body, expires_at: expiresIn(HOUR) },
    `a-${idem}`,
  );
  const action = await conform(res, "POST", "/v1/actions", 201);
  return { siteId, workflow, id: action.action_id as string, hash: action.snapshot_hash as string };
}

describe("implemented routes answer as documented", () => {
  it("open, propose and replay", async () => {
    const a = await propose("one");
    const replay = await send("POST", "/v1/workflows", agent, { site_id: a.siteId }, "w-one");
    expect(await conform(replay, "POST", "/v1/workflows", 200)).toEqual(a.workflow);
  });

  it("status, receipt and decision for an agent key and a human key", async () => {
    const a = await propose("two");
    for (const key of [agent, human]) {
      await conform(await send("GET", `/v1/actions/${a.id}`, key), "GET", "/v1/actions/{id}", 200);
      const receipt = await send("GET", `/v1/actions/${a.id}/receipt`, key);
      await conform(receipt, "GET", "/v1/actions/{id}/receipt", 200);
    }
    const body = { decision: "approve", snapshot_hash: a.hash };
    const path = `/v1/approvals/${a.id}/decision`;
    const template = "/v1/approvals/{action_id}/decision";
    const first = await conform(await send("POST", path, human, body), "POST", template, 201);
    const replay = await conform(await send("POST", path, human, body), "POST", template, 200);
    expect(replay).toEqual(first);
  });

  it("cancel, and cancel again", async () => {
    const a = await propose("three");
    const path = `/v1/actions/${a.id}/cancel`;
    const first = await send("POST", path, agent, { reason: "changed my mind" });
    const again = await send("POST", path, agent);
    expect(await conform(again, "POST", "/v1/actions/{id}/cancel", 200)).toEqual(
      await conform(first, "POST", "/v1/actions/{id}/cancel", 200),
    );
  });
});

describe("error answers are documented problem+json", () => {
  it("401, 403, the generic 404 and 409 snapshot_mismatch", async () => {
    const a = await propose("four");
    const get = (key: string, id = a.id) => send("GET", `/v1/actions/${id}`, key);
    await conform(await get("nope"), "GET", "/v1/actions/{id}", 401);
    const readOnly = await t.key(t.A.org, ["receipts:read"], { agentId: t.A.agent });
    await conform(await get(readOnly), "GET", "/v1/actions/{id}", 403);
    const otherTenant = await conform(
      await get(await t.agentKey(t.B)),
      "GET",
      "/v1/actions/{id}",
      404,
    );
    expect(await conform(await get(agent, RANDOM), "GET", "/v1/actions/{id}", 404)).toEqual(
      otherTenant,
    );
    const stale = { decision: "approve", snapshot_hash: "0".repeat(64) };
    const decide = await send("POST", `/v1/approvals/${a.id}/decision`, human, stale);
    await conform(decide, "POST", "/v1/approvals/{action_id}/decision", 409);
    // The same Idempotency-Key with another site is a mismatch, and takes no draft.
    const other = a.siteId === t.A.sites[0] ? t.A.sites[1] : t.A.sites[0];
    const reuse = await send("POST", "/v1/workflows", agent, { site_id: other }, "w-four");
    await conform(reuse, "POST", "/v1/workflows", 409);
  });

  it("400, 403 wrong kind, 409 too_late and 422", async () => {
    const siteId = t.A.sites[0];
    const withOrg = await send(
      "POST",
      "/v1/workflows",
      agent,
      { site_id: siteId, org_id: t.B.org },
      "x1",
    );
    await conform(withOrg, "POST", "/v1/workflows", 400);
    const noKey = await send("POST", "/v1/workflows", agent, { site_id: siteId });
    await conform(noKey, "POST", "/v1/workflows", 400);
    const humanWriter = await t.key(t.A.org, ["workflows:write"], { userId: t.A.user });
    const wrongKind = await send("POST", "/v1/workflows", humanWriter, { site_id: siteId }, "x2");
    await conform(wrongKind, "POST", "/v1/workflows", 403);

    const a = await propose("six");
    const reject = { decision: "reject", snapshot_hash: a.hash };
    await send("POST", `/v1/approvals/${a.id}/decision`, human, reject);
    const cancel = await send("POST", `/v1/actions/${a.id}/cancel`, agent);
    await conform(cancel, "POST", "/v1/actions/{id}/cancel", 409);

    const { workflow } = await open("w-seven");
    const past = {
      workflow_id: workflow.workflow_id,
      title: "T",
      content: "C",
      expires_at: expiresIn(-HOUR),
    };
    await conform(
      await send("POST", "/v1/actions", agent, past, "a-seven"),
      "POST",
      "/v1/actions",
      422,
    );
  });

  it("uses only problem codes that docs/api-spec-v1.md §1.7 lists", () => {
    const rows = specTable(loadSpec(), "### 1.7 Errors");
    const listed = rows.map((c) => (c[0] ?? "").replaceAll("`", ""));
    expect(observed.size).toBeGreaterThan(5);
    for (const code of observed) expect(listed, code).toContain(code);
  });
});
