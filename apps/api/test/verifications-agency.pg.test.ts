// REAL POSTGRES, ADR-032 §3.2 (C4's condition on #1975, 8012172622): the parent agency of an org is
// not that org. A key of the agency finds nothing of its client's verifications: a read answers the
// 404 of an unknown id, byte for byte, and a create that names the client's connector account is the
// same 404 and stores nothing. Two clients of one agency, so a client's own key is not simply refused.
import { randomUUID } from "node:crypto";
import { notionCreatePageAdapter } from "@levyrail/connectors-verified";
import { createRegistry } from "@levyrail/actions-core";
import { type ApiKeyScope, createApiKey } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import { type Org, verificationWorld } from "../../../packages/db/test/verification-fixtures.js";
import { createOrg } from "../../../packages/db/test/fixtures.js";
import { createApp } from "../src/index.js";
import { PEPPER, call } from "./actions-harness.js";

const PAGE = "0190a1b2-c3d4-4e5f-8a6b-7c8d9e0f1a2b";
const OBJ = "0190a1b2-c3d4-4e5f-8a6b-7c8d9e0f1a30";

describePg("verifications: the parent agency is not the client (real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: ReturnType<typeof verificationWorld>;
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    pgx = await freshPostgres();
    w = verificationWorld(pgx, "Ag");
    app = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      now: () => new Date(),
      registry: createRegistry([notionCreatePageAdapter]),
      verifyWait: { syncWaitMs: 100, pollMs: 10 },
      verifyHashKey: new Uint8Array(32).fill(7),
    });
  });
  afterAll(async () => {
    await pgx.close();
  });

  const key = async (orgId: string, scopes: ApiKeyScope[], o: { agent?: string; user?: string }) =>
    (
      await createApiKey(pgx.admin, orgId, scopes, {
        pepper: PEPPER,
        ...(o.agent === undefined ? {} : { agentId: o.agent }),
        ...(o.user === undefined ? {} : { userId: o.user }),
      })
    ).key;
  const body = (o: Org) => ({
    type: "notion.create_page",
    account: o.notion,
    expected: { parent: { page_id: PAGE }, title: "Launch notes" },
    object: { id: OBJ },
    since: new Date(Date.now() - 5 * 60_000).toISOString(),
  });
  const stored = (orgId: string) =>
    queryRows<{ n: string }>(
      pgx.admin,
      sql`select count(*)::text as n from verifications where org_id = ${orgId}::uuid`,
    ).then((r) => Number(r[0]?.n));

  it("the agency's approver and agent keys read nothing of a client's, and create nothing for it", async () => {
    const [a, b] = await w.pair();
    const agency = await createOrg(pgx.admin, "Agency");
    // both clients belong to the agency (a direct admin update: the app role cannot do this)
    await pgx.admin.execute(
      sql`update organizations set parent_org_id = ${agency}::uuid where id in (${a.org}::uuid, ${b.org}::uuid)`,
    );
    const [agencyAgent] = await queryRows<{ id: string }>(
      pgx.admin,
      sql`insert into action_agents (id, org_id, name) values (gen_random_uuid(), ${agency}::uuid, 'agency') returning id`,
    );
    const agencyUser = await w.person({ org: agency } as Org, "owner");
    const keys = {
      "agency approver": await key(agency, ["approvals:decide", "actions:read"], {
        user: agencyUser,
      }),
      "agency agent": await key(agency, ["actions:write", "actions:read"], {
        agent: agencyAgent?.id ?? "",
      }),
    };
    const own = await key(a.org, ["actions:write", "actions:read"], { agent: a.agent });
    const made = await call(app, "POST", "/v1/verifications", own, body(a), `k-${randomUUID()}`);
    expect(made.status).toBe(202);
    const id = ((await made.json()) as { verification_id: string }).verification_id;

    for (const [who, k] of Object.entries(keys)) {
      const absentId = randomUUID();
      const absent = await call(app, "GET", `/v1/verifications/${absentId}`, k);
      const foreign = await call(app, "GET", `/v1/verifications/${id}`, k);
      expect(absent.status, who).toBe(404);
      expect(foreign.status, who).toBe(404);
      // the same answer but for its own `instance` (the path asked)
      const same = (text: string, asked: string) => text.replace(asked, "ID");
      expect(same(await foreign.text(), id), who).toBe(same(await absent.text(), absentId));
      // a create naming the client's own Notion account: not found, nothing stored for anyone
      const create = await call(app, "POST", "/v1/verifications", k, body(a), `k-${randomUUID()}`);
      expect(create.status, who).toBe(404);
      expect(((await create.json()) as { code?: string }).code, who).toBe("not_found");
    }
    expect(await stored(agency)).toBe(0);
    expect(await stored(a.org)).toBe(1);
    expect(await stored(b.org)).toBe(0);
    // the client's own key still reads its own record: the 404 is not a blanket refusal
    expect((await call(app, "GET", `/v1/verifications/${id}`, own)).status).toBe(200);
  });
});
