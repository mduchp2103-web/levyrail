// REAL POSTGRES + a local HTTPS server as Google: the Search Console read of the worker's
// `connector_read` port (ADR-011b §2.2–2.4, §5 tests 1–5; F1b §3.2). Two tenants, A and B, two
// sites each, every site with its own refresh token.
import { createHash, randomBytes } from "node:crypto";
import type { ConnectorRead, ConnectorReadRequest } from "@levyrail/connectors-verified";
import {
  connectorAccountEvents,
  connectorAccountFor,
  connectorSecretFor,
  executionTokens,
  oauthBeginConnect,
  oauthCompleteConnect,
  sealConnectorSecret,
  withOrg,
} from "@levyrail/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import {
  type DelegatedTenant,
  type StartedAction,
  delegatedTenant,
  startDelegated,
} from "../../../packages/db/test/delegated-fixtures.js";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import { checkConnector } from "../src/verify/connector-check.js";
import { CONNECTOR_READ_MAX_BYTES, connectorReadPort } from "../src/verify/connector-read.js";
import {
  GoogleConnectClientError,
  googleConnectClientFromEnv,
} from "../src/verify/google-client.js";
import {
  type Answer,
  PROVIDER_HOSTS,
  providerLookup,
  startConnectorSite,
} from "./connector-site.js";

const SITE_1 = "https://www.example.com/";
const SITE_2 = "sc-domain:example.org";
const FEED_1 = "https://www.example.com/sitemap.xml";
const FEED_2 = "https://shop.example.org/sitemap.xml";
const TOKEN = "oauth2.googleapis.com /token";
const enc = encodeURIComponent;
const sitemapRoute = (site: string, feed: string) =>
  `searchconsole.googleapis.com /webmasters/v3/sites/${enc(site)}/sitemaps/${enc(feed)}`;
const GOOGLE = { clientId: "client-id-of-levyrail", clientSecret: "CLIENT_SECRET_OF_LEVYRAIL" };

describePg("connector_read port: Search Console (real Postgres, fake Google)", () => {
  let pgx: FreshPostgres;
  let site: Awaited<ReturnType<typeof startConnectorSite>>;
  let a: DelegatedTenant;
  let b: DelegatedTenant;
  let sa: StartedAction;
  let sb: StartedAction;
  let logged: string[];
  let n = 0;
  const key = { id: "k1", key: randomBytes(32) };
  const REFRESH = {
    a1: "1//REFRESH_OF_A_SITE_1",
    a2: "1//REFRESH_OF_A_SITE_2",
    b1: "1//REFRESH_OF_B_SITE_1",
    b2: "1//REFRESH_OF_B_SITE_2",
  };
  const ACCESS = "ya29.ACCESS_TOKEN";
  const SECRETS = [...Object.values(REFRESH), ACCESS, GOOGLE.clientSecret];

  const deps = (over: Record<string, unknown> = {}) => ({
    db: pgx.worker,
    key,
    devPort: site.port,
    google: GOOGLE,
    log: (code: string) => {
      logged.push(code);
    },
    read: {
      devPrivateHosts: new Set<string>(PROVIDER_HOSTS),
      ca: site.ca,
      lookup: providerLookup,
      env: { LEVYRAIL_ENV: "development" },
      timeoutMs: 1500,
    },
    ...over,
  });
  /** A Search Console account as it is stored: through a Google connect flow of a signed-in owner. */
  const connect = async (t: DelegatedTenant, host: string, secret: string) => {
    const name = `${t.org}-${String(++n)}`;
    const fresh = () => createHash("sha256").update(randomBytes(16)).digest("hex");
    const [u] = await queryRows<{ id: string; person: string }>(
      pgx.admin,
      sql`with p as (insert into people (id, email) values (gen_random_uuid(), ${`${name}@example.com`}) returning id)
          insert into users (id, org_id, display_name, person_id)
          select gen_random_uuid(), ${t.org}::uuid, 'owner', p.id from p
          returning id, person_id as person`,
    );
    if (u === undefined) throw new Error("no user");
    const [session] = await queryRows<{ id: string }>(
      pgx.admin,
      sql`insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
          select gen_random_uuid(), ${t.org}::uuid, ${u.id}::uuid, ${u.person}::uuid, ${fresh()}, ${fresh()},
                 x.at, x.at + interval '1 hour' from (select clock_timestamp() as at) x
          returning id`,
    );
    if (session === undefined) throw new Error("no session");
    const stateHash = fresh();
    const begun = await oauthBeginConnect(pgx.app, t.org, {
      userId: u.id,
      sessionId: session.id,
      provider: "google",
      stateHash,
      host,
      ttlSeconds: 600,
    });
    const id = crypto.randomUUID();
    const provider = "search_console";
    const done = await oauthCompleteConnect(pgx.app, {
      stateHash,
      provider: "google",
      accountId: id,
      orgId: t.org,
      label: host,
      host,
      sealed: sealConnectorSecret(key, { orgId: t.org, accountId: id, provider, host }, secret),
    });
    if (begun !== "begun" || done !== "connected") throw new Error(`connect: ${begun} ${done}`);
    return id;
  };
  const req = (s: StartedAction, url = SITE_1, feedpath = FEED_1): ConnectorReadRequest => ({
    provider: "search_console",
    operation: "sitemap",
    params: { provider: "search_console", site: { url }, feedpath },
    action_id: s.action,
  });
  const call = (
    t: DelegatedTenant,
    r: ConnectorReadRequest,
    over: Record<string, unknown> = {},
  ): Promise<ConnectorRead<unknown>> =>
    (connectorReadPort(deps(over), t.org) as (r: ConnectorReadRequest) => Promise<ConnectorRead<unknown>>)(r); // prettier-ignore
  const code = async (t: DelegatedTenant, r: ConnectorReadRequest, over = {}) => {
    const out = await call(t, r, over);
    return out.result === "unavailable" ? out.code : "ok";
  };
  const account = (t: DelegatedTenant, host: string) =>
    withOrg(pgx.app, t.org, (tx) => connectorAccountFor(tx, t.org, "search_console", host));
  const events = (t: DelegatedTenant) =>
    withOrg(pgx.app, t.org, (tx) => tx.select().from(connectorAccountEvents));
  const granted = (extra: Record<string, unknown> = {}): Answer => ({
    status: 200,
    json: { access_token: ACCESS, expires_in: 3599, token_type: "Bearer", ...extra },
  });
  const sitemap = (path: string, over: Record<string, unknown> = {}) => ({
    path,
    lastSubmitted: "2099-01-15T08:00:00.000Z",
    lastDownloaded: "2099-01-15T08:05:00.000Z",
    isPending: false,
    isSitemapsIndex: false,
    type: "sitemap",
    warnings: "2",
    errors: "0",
    // What the port must not carry on.
    contents: [{ type: "web", submitted: "PRIVATE-COUNT", indexed: "7" }],
    ...over,
  });
  const form = (i: number) => Object.fromEntries(new URLSearchParams(site.seen[i]?.body ?? ""));

  beforeAll(async () => {
    pgx = await freshPostgres();
    site = await startConnectorSite();
    a = await delegatedTenant(pgx, "ScrA", 1_000_000n);
    b = await delegatedTenant(pgx, "ScrB", 1_000_000n);
    await connect(a, SITE_1, REFRESH.a1);
    await connect(a, SITE_2, REFRESH.a2);
    await connect(b, SITE_1, REFRESH.b1);
    await connect(b, SITE_2, REFRESH.b2);
    sa = await startDelegated(pgx.app, a, a.keys[0]);
    sb = await startDelegated(pgx.app, b, b.keys[0]);
  });
  afterAll(async () => {
    await site.close();
    await pgx.close();
  });
  beforeEach(() => {
    site.seen.length = 0;
    site.routes.clear();
    logged = [];
  });

  it("one POST to the token endpoint, then one GET with the access token; only the sitemap's record comes back", async () => {
    site.routes.set(TOKEN, granted());
    site.routes.set(sitemapRoute(SITE_1, FEED_1), { status: 200, json: sitemap(FEED_1) });
    const r = await call(a, req(sa));
    const [token] = await withOrg(pgx.app, a.org, (tx) =>
      tx
        .select({ at: executionTokens.issuedAt })
        .from(executionTokens)
        .where(eq(executionTokens.actionId, sa.action)),
    );
    expect(r).toEqual({
      result: "ok",
      context: { token_issued_at: token?.at.toISOString(), reported_object_id: null },
      truncated: false,
      objects: [
        {
          path: FEED_1,
          last_submitted: "2099-01-15T08:00:00.000Z",
          last_downloaded: "2099-01-15T08:05:00.000Z",
          is_pending: false,
          errors: "0",
          warnings: "2",
        },
      ],
    });
    expect(site.seen.map((x) => `${x.method} ${x.host} ${x.path}`)).toEqual([
      "POST oauth2.googleapis.com /token",
      `GET ${sitemapRoute(SITE_1, FEED_1)}`,
    ]);
    // The form, whole: A's token of THIS site and the app's pair, nothing else.
    expect(form(0)).toEqual({
      grant_type: "refresh_token",
      refresh_token: REFRESH.a1,
      client_id: GOOGLE.clientId,
      client_secret: GOOGLE.clientSecret,
    });
    expect(site.seen[0]?.headers["content-type"]).toBe("application/x-www-form-urlencoded");
    expect(site.seen[0]?.headers.authorization).toBeUndefined();
    // The read carries the access token only: no refresh token, no client secret, no cookie.
    expect(site.seen[1]?.headers.authorization).toBe(`Bearer ${ACCESS}`);
    expect(site.seen[1]?.body).toBe("");
    expect(site.seen[1]?.headers.cookie).toBeUndefined();
    const text = JSON.stringify([r, logged, site.seen[1]?.headers]).replace(`Bearer ${ACCESS}`, "");
    for (const leak of [...SECRETS, "PRIVATE-COUNT"]) expect(text).not.toContain(leak);
    expect(logged).toEqual([]);
  });

  it("each site and each tenant reads with its own refresh token; a site with no account of the org sends nothing", async () => {
    site.routes.set(TOKEN, granted());
    site.routes.set(sitemapRoute(SITE_2, FEED_2), { status: 200, json: sitemap(FEED_2) });
    expect(await code(a, req(sa, SITE_2, FEED_2))).toBe("ok");
    expect(await code(b, req(sb, SITE_2, FEED_2))).toBe("ok");
    expect(await code(b, req(sb))).toBe("ok"); // 404 at the fake: no sitemap, still a read
    expect([form(0).refresh_token, form(2).refresh_token, form(4).refresh_token]).toEqual([
      REFRESH.a2,
      REFRESH.b2,
      REFRESH.b1,
    ]);

    site.seen.length = 0;
    // A site nobody connected, for both tenants; and A's action through B's port.
    const other = "https://other.example.net/";
    for (const [t, s] of [
      [a, sa],
      [b, sb],
    ] as const)
      // prettier-ignore
      expect(await code(t, req(s, other, `${other}sitemap.xml`))).toBe("no_credential");
    expect(await code(b, req(sa))).toBe("read_failed");
    // A revoked or missing pair, key or account never reaches Google.
    expect(await code(a, req(sa), { google: null })).toBe("no_credential");
    expect(await code(a, req(sa), { google: undefined })).toBe("no_credential");
    expect(await code(a, req(sa), { key: null })).toBe("no_credential");
    expect(site.seen).toEqual([]);
  });

  it("a plan whose site or sitemap is not in its canonical form makes no call", async () => {
    site.routes.set(TOKEN, granted());
    for (const [url, feed] of [
      ["https://WWW.example.com/", FEED_1],
      ["https://www.example.com", FEED_1],
      ["https://www.example.com:443/", FEED_1],
      ["SC-DOMAIN:example.org", FEED_2],
      ["sc-domain:example.org.", FEED_2],
      ["http://www.example.com/", FEED_1],
      [SITE_1, "https://www.example.com/sitemap.xml#x"],
      [SITE_1, "https://evil.example.net/sitemap.xml"],
      [SITE_2, "https://example.org.evil.net/sitemap.xml"],
      [SITE_1, "https://WWW.example.com/sitemap.xml"],
    ] as const)
      expect(await code(a, req(sa, url, feed)), `${url} ${feed}`).toBe("read_failed");
    const wrongOperation = { ...req(sa), operation: "sites" } as unknown as ConnectorReadRequest;
    expect(await code(a, wrongOperation)).toBe("read_failed");
    expect(site.seen).toEqual([]);
  });

  it("the token endpoint's refusals other than invalid_grant: provider_unavailable, no GET, the account unchanged", async () => {
    const answers: Answer[] = [
      { status: 401, json: { error: "invalid_client" } },
      { status: 400, json: { error: "invalid_request" } },
      { status: 400, json: { error: "unauthorized_client" } },
      // `invalid_grant` only as Google says it: status 400 and that error code.
      { status: 401, json: { error: "invalid_grant" } },
      { status: 500, json: { error: "invalid_grant" } },
      { status: 400, json: { error_description: "invalid_grant" } },
      { status: 403, json: { error: "access_denied" } },
      { status: 429, json: { error: "rate_limited" } },
      { status: 500, text: "down" },
      { status: 503, json: { error: "backend" } },
      "hang",
      { redirect: `https://searchconsole.googleapis.com:${String(site.port)}/steal` },
      { redirect: "/token2" },
      { status: 200, text: "<html>not json</html>" },
      { status: 200, text: `{"access_token":"${ACCESS}","pad":"${"x".repeat(CONNECTOR_READ_MAX_BYTES)}"}` }, // prettier-ignore
      { status: 400, text: `{"error":"invalid_grant","pad":"${"x".repeat(CONNECTOR_READ_MAX_BYTES)}"}` }, // prettier-ignore
      { status: 200, json: [{ access_token: ACCESS }] },
      { status: 200, json: { token_type: "Bearer" } },
      { status: 200, json: { access_token: "" } },
      { status: 200, json: { access_token: 12345 } },
      { status: 200, json: { access_token: "two words" } },
      { status: 200, json: { access_token: "line\r\nx-injected: 1" } },
      { status: 201, json: { access_token: ACCESS } },
    ];
    site.routes.set(sitemapRoute(SITE_1, FEED_1), { status: 200, json: sitemap(FEED_1) });
    for (const answer of answers) {
      site.seen.length = 0;
      site.routes.set(TOKEN, answer);
      expect(await code(a, req(sa)), JSON.stringify(answer).slice(0, 80)).toBe(
        "provider_unavailable",
      );
      // One POST, never a second try, never the read, and no redirect followed.
      expect(site.seen.map((x) => `${x.method} ${x.host} ${x.path}`)).toEqual([
        "POST oauth2.googleapis.com /token",
      ]);
    }
    expect((await account(a, SITE_1))?.needsReconnectAt).toBeNull();
    expect(await events(a)).toEqual([]);
    expect(logged).toEqual([]);
  });

  it("a rotated refresh token is ignored and not stored; the log names the event only", async () => {
    const stored = () => withOrg(pgx.worker, a.org, (tx) => connectorSecretFor(tx, "search_console", SITE_1)); // prettier-ignore
    const before = await stored();
    site.routes.set(TOKEN, granted({ refresh_token: "1//ROTATED_REFRESH" }));
    site.routes.set(sitemapRoute(SITE_1, FEED_1), { status: 200, json: sitemap(FEED_1) });
    const r = await call(a, req(sa));
    expect(r.result).toBe("ok");
    expect(logged).toEqual(["google_refresh_rotated"]);
    expect(await stored()).toEqual(before);
    expect(JSON.stringify([r, logged])).not.toContain("ROTATED");
    // The next read still sends the stored token.
    site.seen.length = 0;
    await call(a, req(sa));
    expect(form(0).refresh_token).toBe(REFRESH.a1);
  });

  it("the read itself: 404 is no object, a refusal is no_credential without a mark, odd fields are left to the judge", async () => {
    site.routes.set(TOKEN, granted());
    expect(await call(a, req(sa))).toMatchObject({ result: "ok", objects: [], truncated: false });
    const route = sitemapRoute(SITE_1, FEED_1);
    const outcome = async (answer: Answer) => {
      site.routes.set(route, answer);
      return code(a, req(sa));
    };
    expect(await outcome({ status: 401, json: { error: { status: "UNAUTHENTICATED" } } })).toBe("no_credential"); // prettier-ignore
    expect(await outcome({ status: 403, json: { error: { status: "PERMISSION_DENIED" } } })).toBe("no_credential"); // prettier-ignore
    expect(await outcome({ status: 429, json: {} })).toBe("read_failed");
    expect(await outcome({ status: 503, text: "down" })).toBe("provider_unavailable");
    expect(await outcome("hang")).toBe("provider_unavailable");
    expect(await outcome({ redirect: "/elsewhere" })).toBe("read_failed");
    expect(await outcome({ status: 200, text: "not json" })).toBe("read_failed");
    expect(await outcome({ status: 200, json: [sitemap(FEED_1)] })).toBe("read_failed");
    expect(await outcome({ status: 200, json: sitemap(FEED_1, { path: 7 }) })).toBe("read_failed");
    expect(await outcome({ status: 200, json: sitemap(FEED_1, { isPending: "false" }) })).toBe("read_failed"); // prettier-ignore
    expect(await outcome({ status: 200, json: sitemap(FEED_1, { isPending: null }) })).toBe("read_failed"); // prettier-ignore
    // Only the token endpoint's invalid_grant marks the account.
    expect((await account(a, SITE_1))?.needsReconnectAt).toBeNull();

    site.routes.set(route, {
      status: 200,
      json: {
        path: "https://www.example.com/other.xml",
        isPending: true,
        errors: 3,
        warnings: { n: 1 },
      },
    });
    expect(await call(a, req(sa))).toMatchObject({
      result: "ok",
      objects: [
        {
          path: "https://www.example.com/other.xml",
          last_submitted: null,
          last_downloaded: null,
          is_pending: true,
          errors: "3",
          warnings: "",
        },
      ],
    });
    // A missing flag reads as not pending (the judge still needs a download after the submission).
    site.routes.set(route, { status: 200, json: { path: FEED_1 } });
    expect(await call(a, req(sa))).toMatchObject({ objects: [{ is_pending: false, errors: "" }] });
  });

  it("the check end to end: a sitemap submitted and downloaded after the token passes; a pending one is unknown", async () => {
    const now = () => new Date("2099-02-01T00:00:00.000Z");
    const port = connectorReadPort(deps(), a.org);
    const params = req(sa).params;
    site.routes.set(TOKEN, granted());
    site.routes.set(sitemapRoute(SITE_1, FEED_1), { status: 200, json: sitemap(FEED_1) });
    const pass = await checkConnector(params, sa.action, port, now);
    expect(pass).toMatchObject({
      check: "connector_read",
      result: "pass",
      evidence: {
        provider: "search_console",
        verdict: "pass",
        object_status: "downloaded",
        submitted_at: "2099-01-15T08:00:00.000Z",
        errors_count: "0",
        warnings_count: "2",
        error: null,
      },
    });
    // No customer URL and no token in the stored evidence.
    const text = JSON.stringify(pass.evidence);
    for (const leak of [...SECRETS, "example.com"]) expect(text).not.toContain(leak);

    site.routes.set(sitemapRoute(SITE_1, FEED_1), {
      status: 200,
      json: sitemap(FEED_1, { isPending: true }),
    });
    expect(await checkConnector(params, sa.action, port, now)).toMatchObject({
      result: "unknown",
      evidence: { error: "pending" },
    });
    site.routes.set(sitemapRoute(SITE_1, FEED_1), {
      status: 200,
      json: sitemap(FEED_1, { errors: "4" }),
    });
    expect(await checkConnector(params, sa.action, port, now)).toMatchObject({
      result: "fail",
      evidence: { verdict: "mismatch", failed: "status" },
    });
    site.routes.set(TOKEN, { status: 503, text: "down" });
    expect(await checkConnector(params, sa.action, port, now)).toMatchObject({
      result: "unknown",
      evidence: { error: "provider_unavailable" },
    });
  });

  // Last: it marks A's first site for good.
  it("invalid_grant: no_credential, that account alone is marked once with its event, and the next read makes no call", async () => {
    site.routes.set(TOKEN, { status: 400, json: { error: "invalid_grant", error_description: "Token has been expired or revoked." } }); // prettier-ignore
    site.routes.set(sitemapRoute(SITE_1, FEED_1), { status: 200, json: sitemap(FEED_1) });
    expect(await call(a, req(sa))).toEqual({ result: "unavailable", code: "no_credential" });
    expect(site.seen.map((x) => x.method)).toEqual(["POST"]);
    expect((await account(a, SITE_1))?.needsReconnectAt).toBeInstanceOf(Date);
    expect(await events(a)).toHaveLength(1);
    expect(logged).toEqual(["google_invalid_grant"]);
    const text = JSON.stringify([logged, await events(a)]);
    for (const leak of SECRETS) expect(text).not.toContain(leak);

    // The next read: nothing is sent, nothing is marked or written again.
    site.seen.length = 0;
    site.routes.set(TOKEN, granted());
    expect(await call(a, req(sa))).toEqual({ result: "unavailable", code: "no_credential" });
    expect(site.seen).toEqual([]);
    expect(await events(a)).toHaveLength(1);

    // A's other site and B's same site are untouched and still read.
    expect((await account(a, SITE_2))?.needsReconnectAt).toBeNull();
    expect((await account(b, SITE_1))?.needsReconnectAt).toBeNull();
    expect(await events(b)).toEqual([]);
    expect(await code(a, req(sa, SITE_2, FEED_2))).toBe("ok");
    expect(await code(b, req(sb))).toBe("ok");
    expect([form(0).refresh_token, form(2).refresh_token]).toEqual([REFRESH.a2, REFRESH.b1]);
  });
});

it("googleConnectClientFromEnv: both or neither, and a message never holds a value", () => {
  const ID = "LEVYRAIL_OAUTH_GOOGLE_CONNECT_CLIENT_ID";
  const SECRET = "LEVYRAIL_OAUTH_GOOGLE_CONNECT_CLIENT_SECRET";
  expect(googleConnectClientFromEnv({})).toBeNull();
  expect(googleConnectClientFromEnv({ [ID]: "", [SECRET]: "" })).toBeNull();
  expect(googleConnectClientFromEnv({ [ID]: " ", [SECRET]: "" })).toBeNull();
  expect(googleConnectClientFromEnv({ [ID]: "client-id-1", [SECRET]: "s3cret-value" })).toEqual({
    clientId: "client-id-1",
    clientSecret: "s3cret-value",
  });
  for (const env of [
    { [ID]: "client-id-1" },
    { [SECRET]: "s3cret-value" },
    { [ID]: "client-id-1", [SECRET]: "" },
    { [ID]: "", [SECRET]: "s3cret-value" },
    { [ID]: "short", [SECRET]: "s3cret-value" },
    { [ID]: "client-id-1", [SECRET]: "has a space in it" },
    { [ID]: "client-id-1", [SECRET]: "x".repeat(513) },
    { [ID]: "same-value-1", [SECRET]: "same-value-1" },
  ]) {
    let thrown: unknown;
    try {
      googleConnectClientFromEnv(env);
    } catch (e) {
      thrown = e;
    }
    expect(thrown, JSON.stringify(env)).toBeInstanceOf(GoogleConnectClientError);
    const message = (thrown as Error).message;
    expect(message).toMatch(/LEVYRAIL_OAUTH_GOOGLE_CONNECT_CLIENT_(ID|SECRET)/);
    for (const value of Object.values(env)) if (value.length >= 5) expect(message).not.toContain(value); // prettier-ignore
  }
});
