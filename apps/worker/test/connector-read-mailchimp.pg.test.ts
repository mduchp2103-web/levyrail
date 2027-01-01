// REAL POSTGRES + a local HTTPS server as Mailchimp: the worker's `connector_read` of
// `mailchimp.create_campaign` (docs/connectors/mailchimp.md §1, §4, §5). Two tenants, A and B, each
// with its own account on its own data center and its own stored audiences; every action has a
// token as an agent's would, and the campaign id comes only from the agent's report.
import { randomBytes } from "node:crypto";
import {
  type ConnectorRead,
  type ConnectorReadRequest,
  type MailchimpCampaignObject,
  mailchimpCreateCampaignAdapter,
} from "@levyrail/connectors-verified";
import {
  connectConnectorAccount,
  executionTokens,
  reportExecutionResult,
  revokeConnectorAccount,
  sealConnectorSecret,
  withOrg,
} from "@levyrail/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { hex } from "../../../packages/db/test/action-fixtures.js";
import {
  type DelegatedTenant,
  type StartedAction,
  delegatedTenant,
  startDelegated,
} from "../../../packages/db/test/delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { DEFAULT_REGISTRY } from "../src/run.js";
import { connectorRequest, judgeConnectorRead } from "../src/verify/connector-check.js";
import { connectorReadPort } from "../src/verify/connector-read.js";
import { PROVIDER_HOSTS, providerLookup, startConnectorSite } from "./connector-site.js";

const FIELDS = "id,status,create_time,settings.subject_line,recipients.list_id";
const HOST = { a: "us19.api.mailchimp.com", b: "us2.api.mailchimp.com" };
const LISTS = { a: ["a1b2c3d4e5", "aaaa000001"], b: ["b1b2b3b4b5"] };
const SECRET = { a: "FAKE_MAILCHIMP_KEY_OF_A", b: "FAKE_MAILCHIMP_KEY_OF_B" };
const CANARY = "CANARY-7f3e";

describe("the worker registers mailchimp.create_campaign", () => {
  it("the registry knows the type, and its plan asks the connector_read port for one campaign", () => {
    expect(DEFAULT_REGISTRY.resolve("mailchimp.create_campaign", "delegated")).toBe(
      mailchimpCreateCampaignAdapter,
    );
    const params = { provider: "mailchimp", list_id: "a1b2c3d4e5", subject_line: "Hi" };
    expect(connectorRequest(params, "act-1")).toEqual({
      provider: "mailchimp",
      operation: "campaign",
      params,
      action_id: "act-1",
    });
  });
});

describePg("connector_read port: Mailchimp (real Postgres, fake Mailchimp)", () => {
  let pgx: FreshPostgres;
  let site: Awaited<ReturnType<typeof startConnectorSite>>;
  let a: DelegatedTenant;
  let b: DelegatedTenant;
  let accountA: string;
  const key = { id: "k1", key: randomBytes(32) };

  const deps = () => ({
    db: pgx.worker,
    key,
    devPort: site.port,
    read: {
      devPrivateHosts: new Set<string>(PROVIDER_HOSTS),
      ca: site.ca,
      lookup: providerLookup,
      env: { LEVYRAIL_ENV: "development" },
      timeoutMs: 1500,
    },
  });
  const connect = async (t: DelegatedTenant, host: string, secret: string, lists: string[]) => {
    const id = crypto.randomUUID();
    await connectConnectorAccount(pgx.app, t.org, {
      id,
      userId: t.user,
      provider: "mailchimp",
      label: "Main",
      host,
      providerAccountId: `acct${t.org.slice(0, 8)}`,
      allowedObjectIds: lists,
      sealed: sealConnectorSecret(
        key,
        { orgId: t.org, accountId: id, provider: "mailchimp", host },
        secret,
      ),
    });
    return id;
  };
  const call = (t: DelegatedTenant, req: ConnectorReadRequest) =>
    (connectorReadPort(deps(), t.org) as (r: ConnectorReadRequest) => Promise<ConnectorRead<MailchimpCampaignObject>>)(req); // prettier-ignore
  const req = (
    s: StartedAction,
    listId: string,
    subject = "Spring news",
  ): ConnectorReadRequest => ({
    provider: "mailchimp",
    operation: "campaign",
    params: { provider: "mailchimp", list_id: listId, subject_line: subject },
    action_id: s.action,
  });
  const report = (s: StartedAction, externalActionId: string) =>
    withOrg(pgx.app, s.org, (tx) =>
      reportExecutionResult(tx, {
        actionId: s.action,
        tokenId: s.tokenId,
        tokenHash: s.tokenHash,
        apiKeyId: s.key,
        outcome: "succeeded",
        externalActionId,
        cost: { state: "unknown" },
        idempotencyKey: `report:${s.action}`,
        fingerprint: hex(`body:${s.action}`),
      }),
    );
  const issuedAt = async (s: StartedAction) =>
    (
      await withOrg(pgx.app, s.org, (tx) =>
        tx
          .select({ at: executionTokens.issuedAt })
          .from(executionTokens)
          .where(eq(executionTokens.actionId, s.action)),
      )
    )[0]?.at as Date;
  /** A campaign as Mailchimp answers it, with things the port must not carry on. */
  const campaign = (id: string, listId: string | null, createdAt: Date, over = {}) => ({
    id,
    web_id: 1234,
    status: "save",
    create_time: createdAt.toISOString().replace(/\.\d{3}Z$/, "+00:00"),
    settings: { subject_line: "Spring news", from_name: CANARY, reply_to: `${CANARY}@x.test` },
    recipients: { list_id: listId, list_name: CANARY, segment_text: CANARY },
    archive_url: `https://${CANARY}.example`,
    ...over,
  });
  const later = (d: Date) => new Date(Math.floor(d.getTime() / 1000) * 1000 + 2000);
  const started = async (t: DelegatedTenant, id: string | null) => {
    const s = await startDelegated(pgx.app, t, t.keys[0]);
    if (id !== null) await report(s, id);
    return s;
  };

  beforeAll(async () => {
    pgx = await freshPostgres();
    site = await startConnectorSite();
    a = await delegatedTenant(pgx, "McA", 1_000_000n);
    b = await delegatedTenant(pgx, "McB", 1_000_000n);
    accountA = await connect(a, HOST.a, SECRET.a, LISTS.a);
    await connect(b, HOST.b, SECRET.b, LISTS.b);
  });
  afterAll(async () => {
    await site.close();
    await pgx.close();
  });
  beforeEach(() => {
    site.seen.length = 0;
    site.routes.clear();
  });

  it("A's reported campaign is read once, by GET, on A's own data center with A's key; only the five fields come back, and it passes", async () => {
    const s = await started(a, "c0ffee0001");
    const at = later(await issuedAt(s));
    site.routes.set(`${HOST.a} /3.0/campaigns/c0ffee0001?fields=${FIELDS}`, {
      status: 200,
      json: campaign("c0ffee0001", "a1b2c3d4e5", at),
    });
    const r = await call(a, req(s, "a1b2c3d4e5"));
    expect(r).toEqual({
      result: "ok",
      context: {
        token_issued_at: (await issuedAt(s)).toISOString(),
        reported_object_id: "c0ffee0001",
      },
      truncated: false,
      objects: [
        {
          id: "c0ffee0001",
          data_center: "us19",
          status: "save",
          create_time: at.toISOString().replace(/\.\d{3}Z$/, "+00:00"),
          subject_line: "Spring news",
          list_id: "a1b2c3d4e5",
        },
      ],
    });
    expect(site.seen).toHaveLength(1);
    expect(site.seen[0]).toMatchObject({
      method: "GET",
      host: HOST.a,
      path: `/3.0/campaigns/c0ffee0001?fields=${FIELDS}`,
      body: "",
    });
    const basic = Buffer.from(`levyrail:${SECRET.a}`, "utf8").toString("base64");
    expect(site.seen[0]?.headers.authorization).toBe(`Basic ${basic}`);
    expect(site.seen[0]?.headers.cookie).toBeUndefined();
    const text = JSON.stringify(r);
    for (const leak of [SECRET.a, SECRET.b, CANARY]) expect(text).not.toContain(leak);

    const params = req(s, "a1b2c3d4e5").params;
    const judged = judgeConnectorRead(params, r);
    expect(judged).toMatchObject({
      result: "pass",
      evidence: { provider: "mailchimp", object_id: "us19/campaign/c0ffee0001", verdict: "pass" },
    });
    expect(JSON.stringify(judged)).not.toContain("Spring news");
  });

  it("B reads on B's data center with B's key; the same campaign id under A's data center is never asked", async () => {
    const s = await started(b, "c0ffee0001");
    site.routes.set(`${HOST.b} /3.0/campaigns/c0ffee0001?fields=${FIELDS}`, {
      status: 200,
      json: campaign("c0ffee0001", "b1b2b3b4b5", later(await issuedAt(s))),
    });
    const r = await call(b, req(s, "b1b2b3b4b5"));
    expect(r).toMatchObject({
      result: "ok",
      objects: [{ data_center: "us2", list_id: "b1b2b3b4b5" }],
    });
    expect(site.seen.map((x) => x.host)).toEqual([HOST.b]);
    const basic = Buffer.from(`levyrail:${SECRET.b}`, "utf8").toString("base64");
    expect(site.seen[0]?.headers.authorization).toBe(`Basic ${basic}`);
  });

  // Spec §9's "a list removed between prepare and read" takes the same path: no function changes
  // a live account's stored list today (a person reconnects), so the read only ever sees the list
  // as stored, and an audience off it is refused here whatever the reason.
  it("an audience that is not on the org's stored list is account_mismatch, and nothing is sent (both orgs)", async () => {
    // B's audience named by A, A's by B, and one on no list at all.
    for (const [t, list] of [
      [a, "b1b2b3b4b5"],
      [b, "a1b2c3d4e5"],
      [a, "zzzz999999"],
    ] as const) {
      const s = await started(t, "c0ffee0002");
      expect(await call(t, req(s, list))).toEqual({
        result: "unavailable",
        code: "account_mismatch",
      });
    }
    expect(site.seen).toEqual([]);
  });

  it("no reported id, or one of another form: no URL is built and nothing is sent; the judge says why", async () => {
    const none = await started(a, null);
    const r0 = await call(a, req(none, "a1b2c3d4e5"));
    expect(r0).toMatchObject({ result: "ok", objects: [], context: { reported_object_id: null } });
    expect(judgeConnectorRead(req(none, "a1b2c3d4e5").params, r0)).toMatchObject({
      result: "unknown",
      evidence: { error: "reported_missing" },
    });
    for (const bad of ["../lists", "a b", "x".repeat(21), "a?fields=x"]) {
      const s = await started(a, bad);
      const r = await call(a, req(s, "a1b2c3d4e5"));
      expect(r).toMatchObject({ result: "ok", objects: [] });
      expect(judgeConnectorRead(req(s, "a1b2c3d4e5").params, r)).toMatchObject({
        result: "unknown",
        evidence: { error: "malformed" },
      });
    }
    expect(site.seen).toEqual([]);
  });

  it("a request of another operation is refused before anything is sent", async () => {
    const s = await started(a, "c0ffee0006");
    const other = { ...req(s, "a1b2c3d4e5"), operation: "list" } as unknown as ConnectorReadRequest;
    expect(await call(a, other)).toEqual({ result: "unavailable", code: "account_mismatch" });
    expect(site.seen).toEqual([]);
  });

  it("an action of the other org is read_failed with nothing sent: A's port never reads for B's action, nor B's for A's", async () => {
    const ofA = await started(a, "c0ffee0007");
    const ofB = await started(b, "c0ffee0007");
    expect(await call(a, req(ofB, "a1b2c3d4e5"))).toEqual({
      result: "unavailable",
      code: "read_failed",
    });
    expect(await call(b, req(ofA, "b1b2b3b4b5"))).toEqual({
      result: "unavailable",
      code: "read_failed",
    });
    expect(site.seen).toEqual([]);
  });

  // §4 asks for the error body; `boundedGet` does not read a non-2xx body, so the code is decided by
  // the status alone (to confirm, see the PR): the crossing bodies below pin that rule.
  it("404 is no campaign (item_not_found); 401 is the key (no_credential); 403 and a redirect are read_failed; 5xx is provider_unavailable", async () => {
    const path = `/3.0/campaigns/c0ffee0003?fields=${FIELDS}`;
    const s = await started(a, "c0ffee0003");
    const r404 = await call(a, req(s, "a1b2c3d4e5"));
    expect(r404).toMatchObject({ result: "ok", objects: [] });
    expect(judgeConnectorRead(req(s, "a1b2c3d4e5").params, r404)).toMatchObject({
      result: "unknown",
      evidence: { error: "item_not_found" },
    });
    const cases: [Parameters<typeof site.routes.set>[1], string][] = [
      [{ status: 401, json: { title: "API Key Invalid" } }, "no_credential"],
      [{ status: 401, json: { title: "Resource Not Found" } }, "no_credential"],
      [{ status: 403, json: { title: "Forbidden" } }, "read_failed"],
      [{ status: 403, json: { title: "API Key Invalid" } }, "read_failed"],
      [{ status: 503, json: {} }, "provider_unavailable"],
      [{ redirect: `https://${HOST.b}${path}` }, "read_failed"],
    ];
    for (const [answer, code] of cases) {
      site.routes.set(`${HOST.a} ${path}`, answer);
      expect(await call(a, req(s, "a1b2c3d4e5"))).toEqual({ result: "unavailable", code });
    }
    // The redirect was not followed: B's data center was never asked.
    expect(site.seen.every((x) => x.host === HOST.a && x.method === "GET")).toBe(true);
  });

  it("an answer missing its fields is malformed; a campaign with no audience is wrong_parent; one already sent is status", async () => {
    const s = await started(a, "c0ffee0004");
    const at = later(await issuedAt(s));
    const route = `${HOST.a} /3.0/campaigns/c0ffee0004?fields=${FIELDS}`;
    const judge = async () =>
      judgeConnectorRead(req(s, "a1b2c3d4e5").params, await call(a, req(s, "a1b2c3d4e5")));
    site.routes.set(route, { status: 200, json: { id: "c0ffee0004" } });
    expect(await judge()).toMatchObject({ result: "unknown", evidence: { error: "malformed" } });
    site.routes.set(route, { status: 200, json: campaign("c0ffee0004", null, at) });
    expect(await judge()).toMatchObject({ result: "fail", evidence: { failed: "wrong_parent" } });
    site.routes.set(route, { status: 200, json: campaign("c0ffee0004", "", at) });
    expect(await judge()).toMatchObject({ result: "fail", evidence: { failed: "wrong_parent" } });
    site.routes.set(route, {
      status: 200,
      json: campaign("c0ffee0004", "a1b2c3d4e5", at, { status: "SENT" }),
    });
    expect(await judge()).toMatchObject({ result: "fail", evidence: { failed: "status" } });
  });

  it("no live account is no_credential with nothing sent; A's revoked account does not reach B's", async () => {
    const s = await started(a, "c0ffee0005");
    await revokeConnectorAccount(pgx.app, a.org, { userId: a.user, accountId: accountA });
    try {
      expect(await call(a, req(s, "a1b2c3d4e5"))).toEqual({
        result: "unavailable",
        code: "no_credential",
      });
      expect(site.seen).toEqual([]);
    } finally {
      // A test added after this one finds A connected again.
      accountA = await connect(a, HOST.a, SECRET.a, LISTS.a);
    }
  });
});
