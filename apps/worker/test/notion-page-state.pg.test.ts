// REAL POSTGRES + a local HTTPS server as Notion: a page answer that does not say whether the page is
// archived proves nothing (hard rule 6). Two tenants, each with its own Notion account.
import { randomBytes } from "node:crypto";
import { ACTION_SNAPSHOT_SCHEMA } from "@levyrail/actions-core";
import {
  NOTION_ARCHIVE_PAGE_PAYLOAD_SCHEMA,
  notionArchivePageAdapter,
} from "@levyrail/connectors-verified";
import {
  connectConnectorAccount,
  executionTokens,
  reportExecutionResult,
  sealConnectorSecret,
  withOrg,
} from "@levyrail/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { hex } from "../../../packages/db/test/action-fixtures.js";
import {
  type DelegatedTenant,
  type StartedAction,
  delegatedTenant,
  startDelegated,
} from "../../../packages/db/test/delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { checkConnector } from "../src/verify/connector-check.js";
import { connectorReadPort } from "../src/verify/connector-read.js";
import { PROVIDER_HOSTS, providerLookup, startConnectorSite } from "./connector-site.js";

const PAGE = {
  a: "0f1e2d3c-4b5a-4978-8695-a4b3c2d1e0f9",
  b: "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
};
const NOW = new Date("2099-06-01T12:00:00.000Z");
const update = (page: string) => ({
  provider: "notion",
  page: { id: page },
  properties: { Notes: { kind: "string", value: "Done" } },
});
const archive = (page: string) =>
  notionArchivePageAdapter.verification_plan({
    schema: ACTION_SNAPSHOT_SCHEMA,
    payload_schema: NOTION_ARCHIVE_PAGE_PAYLOAD_SCHEMA,
    payload: { page_id: page },
  } as never)[0]?.params;

describePg("a Notion page whose state is not in the answer (real Postgres, fake Notion)", () => {
  let pgx: FreshPostgres;
  let site: Awaited<ReturnType<typeof startConnectorSite>>;
  let a: DelegatedTenant;
  let b: DelegatedTenant;
  const key = { id: "k1", key: randomBytes(32) };
  const SECRET = { a: "NOTION_READ_OF_A", b: "NOTION_READ_OF_B" };

  const deps = () => ({
    db: pgx.worker,
    key,
    devPort: site.port,
    now: () => NOW,
    read: {
      devPrivateHosts: new Set<string>(PROVIDER_HOSTS),
      ca: site.ca,
      lookup: providerLookup,
      env: { LEVYRAIL_ENV: "development" },
      timeoutMs: 1500,
    },
  });
  const connect = (t: DelegatedTenant, secret: string) => {
    const id = crypto.randomUUID();
    return connectConnectorAccount(pgx.app, t.org, {
      id,
      userId: t.user,
      provider: "notion",
      label: "Main",
      host: null,
      readScopes: null,
      sealed: sealConnectorSecret(
        key,
        { orgId: t.org, accountId: id, provider: "notion", host: null },
        secret,
      ),
    });
  };
  /** The minute after the token, as Notion stamps an edit (whole minutes). */
  const edited = async (s: StartedAction, minutes: number) => {
    const [t] = await withOrg(pgx.app, s.org, (tx) =>
      tx
        .select({ at: executionTokens.issuedAt })
        .from(executionTokens)
        .where(eq(executionTokens.actionId, s.action)),
    );
    const at = new Date((t?.at as Date).getTime() + minutes * 60_000);
    at.setUTCSeconds(0, 0);
    return at.toISOString();
  };
  const page = (id: string, lastEdited: string, over: Record<string, unknown> = {}) => ({
    object: "page",
    id,
    created_time: "2026-01-01T10:00:00.000Z",
    last_edited_time: lastEdited,
    archived: false,
    in_trash: false,
    parent: { type: "database_id", database_id: "11111111-2222-4333-8444-555555555555" },
    properties: {
      Name: { type: "title", title: [{ plain_text: "PRIVATE TITLE" }] },
      Notes: { type: "rich_text", rich_text: [{ plain_text: "Done" }] },
    },
    ...over,
  });

  beforeAll(async () => {
    pgx = await freshPostgres();
    site = await startConnectorSite();
    a = await delegatedTenant(pgx, "ArchA", 1_000_000n);
    b = await delegatedTenant(pgx, "ArchB", 1_000_000n);
    await connect(a, SECRET.a);
    await connect(b, SECRET.b);
  });
  afterAll(async () => {
    await site.close();
    await pgx.close();
  });
  beforeEach(() => {
    site.seen.length = 0;
    site.routes.clear();
  });

  const both = [
    ["a", () => a],
    ["b", () => b],
  ] as const;
  const read = async (
    t: DelegatedTenant,
    id: string,
    plan: unknown,
    over: Record<string, unknown>,
  ) => {
    const s = await startDelegated(pgx.app, t, t.keys[0]);
    const json = page(id, await edited(s, 1), over);
    site.routes.set(`api.notion.com /v1/pages/${id}`, { status: 200, json });
    return checkConnector(plan, s.action, connectorReadPort(deps(), t.org), () => NOW);
  };

  it.each(both)(
    "org %s: an update is not proved by a page that does not say it is live",
    async (k, t) => {
      const id = PAGE[k];
      expect(await read(t(), id, update(id), {})).toMatchObject({ result: "pass" });
      for (const archived of [undefined, null, "false", 0])
        expect(await read(t(), id, update(id), { archived }), String(archived)).toMatchObject({
          result: "unknown",
          evidence: { error: "read_failed" },
        });
    },
  );

  it.each(both)("org %s: nor by a trash state or properties it cannot read", async (k, t) => {
    const id = PAGE[k];
    for (const over of [
      { in_trash: null },
      { in_trash: "true" },
      { properties: undefined },
      { properties: null },
      { properties: [] },
    ])
      expect(await read(t(), id, update(id), over), JSON.stringify(over)).toMatchObject({
        result: "unknown",
        evidence: { error: "read_failed" },
      });
    // The older form of the answer has no trash state; a property it does not have is an answer.
    expect(await read(t(), id, update(id), { in_trash: undefined })).toMatchObject({
      result: "pass",
    });
    expect(await read(t(), id, update(id), { properties: {} })).toMatchObject({
      result: "fail",
      evidence: { failed: "properties" },
    });
  });

  it.each(both)(
    "org %s: an undo is not disproved by it either; the trash says enough",
    async (k, t) => {
      const id = PAGE[k];
      expect(await read(t(), id, archive(id), {})).toMatchObject({
        result: "fail",
        evidence: { failed: "status" },
      });
      expect(await read(t(), id, archive(id), { archived: undefined })).toMatchObject({
        result: "unknown",
        evidence: { error: "read_failed" },
      });
      expect(
        await read(t(), id, archive(id), { archived: undefined, in_trash: true }),
      ).toMatchObject({
        result: "pass",
      });
    },
  );

  it.each(both)("org %s: a page that was made is not read as live either", async (k, t) => {
    const id = PAGE[k];
    const s = await startDelegated(pgx.app, t(), t().keys[0]);
    await withOrg(pgx.app, s.org, (tx) =>
      reportExecutionResult(tx, {
        actionId: s.action,
        tokenId: s.tokenId,
        tokenHash: s.tokenHash,
        apiKeyId: s.key,
        outcome: "succeeded",
        externalActionId: id,
        cost: { state: "unknown" },
        idempotencyKey: `report:${s.action}`,
        fingerprint: hex(`body:${s.action}`),
      }),
    );
    const port = connectorReadPort(deps(), s.org) as (r: unknown) => Promise<unknown>;
    const made = (over: Record<string, unknown>) => {
      const json = page(id, "2026-01-01T10:00:00.000Z", over);
      site.routes.set(`api.notion.com /v1/pages/${id}`, { status: 200, json });
      const parent = { kind: "database", id: "11111111-2222-4333-8444-555555555555" };
      const params = { provider: "notion", parent, title: "PRIVATE TITLE", properties: {} };
      return port({ provider: "notion", operation: "created_page", params, action_id: s.action });
    };
    for (const in_trash of [null, "true", 1])
      expect(await made({ in_trash }), String(in_trash)).toMatchObject({ code: "read_failed" });
    for (const [in_trash, seen] of [
      [undefined, false],
      [false, false],
      [true, true],
    ] as const)
      expect(await made({ in_trash })).toMatchObject({
        result: "ok",
        objects: [{ in_trash: seen }],
      });
  });
});
