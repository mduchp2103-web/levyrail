// REAL POSTGRES + a local HTTPS server as Notion: the worker read of `notion.archive_page`, the
// reverse of `notion.create_page` (ADR-020 §3.2, §6 item 4). Two tenants, each with its own
// read-only Notion account; the read is the page by its id, the judge is the archive judge.
import { randomBytes } from "node:crypto";
import { ACTION_SNAPSHOT_SCHEMA } from "@levyrail/actions-core";
import {
  NOTION_ARCHIVE_PAGE_PAYLOAD_SCHEMA,
  notionArchivePageAdapter,
} from "@levyrail/connectors-verified";
import {
  connectConnectorAccount,
  executionTokens,
  sealConnectorSecret,
  withOrg,
} from "@levyrail/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import {
  type DelegatedTenant,
  type StartedAction,
  delegatedTenant,
  startDelegated,
} from "../../../packages/db/test/delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { DEFAULT_REGISTRY } from "../src/run.js";
import {
  checkConnector,
  connectorRequest,
  judgeConnectorRead,
} from "../src/verify/connector-check.js";
import { connectorReadPort } from "../src/verify/connector-read.js";
import { PROVIDER_HOSTS, providerLookup, startConnectorSite } from "./connector-site.js";

const PAGE_A = "0f1e2d3c-4b5a-4978-8695-a4b3c2d1e0f9";
const PAGE_B = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
const NOW = new Date("2099-06-01T12:00:00.000Z");
/** The plan `notion.archive_page` writes for a page (no property named). */
const plan = (page: string) => {
  const [c] = notionArchivePageAdapter.verification_plan({
    schema: ACTION_SNAPSHOT_SCHEMA,
    payload_schema: NOTION_ARCHIVE_PAGE_PAYLOAD_SCHEMA,
    payload: { page_id: page },
  } as never);
  return c?.params;
};

describePg("connector_read: notion.archive_page read-back (real Postgres, fake Notion)", () => {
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
    in_trash: true,
    parent: { type: "database_id", database_id: "11111111-2222-4333-8444-555555555555" },
    properties: {
      Name: { type: "title", title: [{ plain_text: "PRIVATE TITLE" }] },
      Notes: { type: "rich_text", rich_text: [{ plain_text: "PRIVATE NOTE" }] },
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

  it("the worker knows the reverse type, delegated only; its plan is the page read, judged by the archive judge", () => {
    const found = DEFAULT_REGISTRY.resolve("notion.archive_page", "delegated");
    expect(found).toBe(notionArchivePageAdapter);
    expect("refused" in DEFAULT_REGISTRY.resolve("notion.archive_page", "managed")).toBe(true);
    expect(connectorRequest(plan(PAGE_A), "action")?.operation).toBe("page");
    // A read that the update judge would refuse as `invalid_plan` (no property named).
    const read = {
      result: "ok" as const,
      context: { token_issued_at: "2099-06-01T11:59:10.000Z", reported_object_id: null },
      objects: [
        {
          id: PAGE_A,
          last_edited_time: "2099-06-01T12:00:00.000Z",
          archived: true,
          properties: {},
        },
      ],
      truncated: false,
    };
    expect(judgeConnectorRead(plan(PAGE_A), read)).toMatchObject({
      result: "pass",
      evidence: { provider: "notion", verdict: "pass", object_status: "archived" },
    });
  });

  it("each org reads its own page with its own token; a page in the trash edited after the token passes, and no property is kept", async () => {
    for (const [t, id, secret] of [
      [a, PAGE_A, SECRET.a],
      [b, PAGE_B, SECRET.b],
    ] as const) {
      site.seen.length = 0;
      const s = await startDelegated(pgx.app, t, t.keys[0]);
      const at = await edited(s, 1);
      site.routes.set(`api.notion.com /v1/pages/${id}`, { status: 200, json: page(id, at) });
      const out = await checkConnector(plan(id), s.action, connectorReadPort(deps(), t.org), () => NOW); // prettier-ignore
      expect(out).toMatchObject({
        check: "connector_read",
        result: "pass",
        evidence: {
          provider: "notion",
          verdict: "pass",
          object_id: `${id}@${at}`,
          object_status: "archived",
          failed: null,
          error: null,
        },
      });
      expect(JSON.stringify(out.evidence)).not.toMatch(/PRIVATE/);
      expect(site.seen.map((x) => [x.method, x.host, x.path, x.headers.authorization])).toEqual([
        ["GET", "api.notion.com", `/v1/pages/${id}`, `Bearer ${secret}`],
      ]);
    }
  });

  it("a page not in the trash is a mismatch; one edited before the token's minute proves nothing about this undo; no page is unknown", async () => {
    const s = await startDelegated(pgx.app, a, a.keys[0]);
    const port = connectorReadPort(deps(), a.org);
    const route = `api.notion.com /v1/pages/${PAGE_A}`;
    const check = () => checkConnector(plan(PAGE_A), s.action, port, () => NOW);

    site.routes.set(route, { status: 200, json: page(PAGE_A, await edited(s, 1), { in_trash: false }) }); // prettier-ignore
    expect(await check()).toMatchObject({ result: "fail", evidence: { failed: "status" } });

    site.routes.set(route, { status: 200, json: page(PAGE_A, await edited(s, -2)) });
    expect(await check()).toMatchObject({
      result: "fail",
      evidence: { failed: "object_older_than_token" },
    });

    site.routes.set(route, { status: 404, json: { object: "error", code: "object_not_found" } });
    expect(await check()).toMatchObject({
      result: "unknown",
      evidence: { error: "page_not_found" },
    });
  });
});
