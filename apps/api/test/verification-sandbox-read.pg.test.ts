// REAL POSTGRES, ADR-032 §3.2 and ADR-014 §2.3 (finding C4-F2): a sandbox key never reads a real
// verification, not even its own agent's. `POST /v1/verifications` already refuses a sandbox key
// (`sandbox_not_verifiable`); the read follows the action read, which hides real rows from a
// sandbox key. Two tenants (A, B), each with a Notion account and an agent.
import { randomUUID } from "node:crypto";
import { createRegistry } from "@levyrail/actions-core";
import { notionCreatePageAdapter } from "@levyrail/connectors-verified";
import { type ApiKeyScope, createApiKey } from "@levyrail/db";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { type Org, verificationWorld } from "../../../packages/db/test/verification-fixtures.js";
import { createApp } from "../src/index.js";
import { PEPPER, call } from "./actions-harness.js";

const PAGE = "0190a1b2-c3d4-4e5f-8a6b-7c8d9e0f1a2b";
const OBJ = "0190a1b2-c3d4-4e5f-8a6b-7c8d9e0f1a30";

describePg("GET /v1/verifications/{id} and a sandbox key (real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: ReturnType<typeof verificationWorld>;
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    pgx = await freshPostgres();
    w = verificationWorld(pgx, "Sb");
    app = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      registry: createRegistry([notionCreatePageAdapter]),
      verifyWait: { syncWaitMs: 100, pollMs: 10 },
      session: { sessionSecret: "s".repeat(40) },
      verifyHashKey: new Uint8Array(32).fill(7),
    });
  });
  afterAll(async () => {
    await pgx.close();
  });

  const key = async (o: Org, sandbox: boolean, scopes: ApiKeyScope[] = ["actions:write", "actions:read"]) =>
    (await createApiKey(pgx.admin, o.org, scopes, { pepper: PEPPER, agentId: o.agent, ...(sandbox ? { sandbox: true } : {}) })).key; // prettier-ignore
  const make = async (o: Org): Promise<string> => {
    const r = await call(app, "POST", "/v1/verifications", await key(o, false), {
      type: "notion.create_page",
      account: o.notion,
      expected: { parent: { page_id: PAGE }, title: "Launch notes" },
      object: { id: OBJ },
      since: new Date(Date.now() - 5 * 60_000).toISOString(),
    }, `k-${randomUUID()}`); // prettier-ignore
    expect([200, 201, 202]).toContain(r.status);
    return ((await r.json()) as { verification_id: string }).verification_id;
  };
  const get = (k: string, id: string) => call(app, "GET", `/v1/verifications/${id}`, k);

  it("a sandbox key of the same agent gets the generic 404 for a real verification; the agent's real key reads it", async () => {
    const [a, b] = await w.pair();
    const idA = await make(a);
    const idB = await make(b);
    const real = await get(await key(a, false), idA);
    expect(real.status).toBe(200);
    const sandbox = await get(await key(a, true), idA);
    expect(sandbox.status).toBe(404);
    const unknown = await get(await key(a, true), randomUUID());
    expect(unknown.status).toBe(404);
    // The same status, headers and body as for an id that does not exist.
    // A problem body names the requested path (`instance`); everything else is equal.
    const strip = async (r: Response) => {
      const body = (await r.json()) as Record<string, unknown>;
      return { ...body, instance: undefined };
    };
    expect(await strip(sandbox)).toEqual(await strip(unknown));
    for (const h of ["Content-Type", "Cache-Control"])
      expect(sandbox.headers.get(h)).toBe(unknown.headers.get(h));
    // Org B: its sandbox key is refused for its own real record, and cannot see A's either.
    expect((await get(await key(b, true), idB)).status).toBe(404);
    expect((await get(await key(b, true), idA)).status).toBe(404);
    // Org B's real key still reads its own and never A's.
    expect((await get(await key(b, false), idB)).status).toBe(200);
    expect((await get(await key(b, false), idA)).status).toBe(404);
  });
});
