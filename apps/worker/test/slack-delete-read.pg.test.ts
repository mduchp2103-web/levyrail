// REAL POSTGRES + a local HTTPS server as Slack: the worker read of `slack.delete_message`, the
// reverse of `slack.post_message` (ADR-020 §3.2, §6 item 4). Two tenants, each with its own
// read-only Slack account; the read is the channel at exactly the undo's `ts` (`latest`,
// `inclusive`, `limit=1`), the judge is the delete judge.
import { randomBytes } from "node:crypto";
import { ACTION_SNAPSHOT_SCHEMA } from "@levyrail/actions-core";
import {
  type ConnectorRead,
  type ConnectorReadRequest,
  SLACK_DELETE_MESSAGE_PAYLOAD_SCHEMA,
  slackDeleteMessageAdapter,
} from "@levyrail/connectors-verified";
import { connectConnectorAccount, sealConnectorSecret } from "@levyrail/db";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import {
  type DelegatedTenant,
  type StartedAction,
  delegatedTenant,
  startDelegated,
} from "../../../packages/db/test/delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { DEFAULT_REGISTRY } from "../src/run.js";
import { checkConnector, connectorRequest } from "../src/verify/connector-check.js";
import { connectorReadPort } from "../src/verify/connector-read.js";
import {
  type Answer,
  PROVIDER_HOSTS,
  providerLookup,
  startConnectorSite,
} from "./connector-site.js";

const CHANNEL = { a: "C0AAAAAAAA1", b: "C0BBBBBBBB2" };
const TS = "1780000000.000100";
/** The plan `slack.delete_message` writes for a message. */
const plan = (channel: string, ts = TS) => {
  const [c] = slackDeleteMessageAdapter.verification_plan({
    schema: ACTION_SNAPSHOT_SCHEMA,
    payload_schema: SLACK_DELETE_MESSAGE_PAYLOAD_SCHEMA,
    payload: { channel, ts },
  } as never);
  return c?.params;
};
const HISTORY = (channel: string, ts = TS) =>
  `/api/conversations.history?channel=${channel}&latest=${ts}&inclusive=true&limit=1`;

describePg("connector_read: slack.delete_message read-back (real Postgres, fake Slack)", () => {
  let pgx: FreshPostgres;
  let site: Awaited<ReturnType<typeof startConnectorSite>>;
  let a: DelegatedTenant;
  let b: DelegatedTenant;
  const key = { id: "k1", key: randomBytes(32) };
  const SECRET = { a: "SLACK_READ_OF_A", b: "SLACK_READ_OF_B" };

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
  const connect = (t: DelegatedTenant, secret: string) => {
    const id = crypto.randomUUID();
    return connectConnectorAccount(pgx.app, t.org, {
      id,
      userId: t.user,
      provider: "slack",
      label: "Main",
      host: null,
      readScopes: null,
      sealed: sealConnectorSecret(
        key,
        { orgId: t.org, accountId: id, provider: "slack", host: null },
        secret,
      ),
    });
  };
  const req = (s: StartedAction, channel: string, ts = TS): ConnectorReadRequest => ({
    provider: "slack",
    operation: "message_at",
    params: { provider: "slack", channel, ts },
    action_id: s.action,
  });
  const call = (t: DelegatedTenant, r: ConnectorReadRequest): Promise<ConnectorRead<unknown>> =>
    (connectorReadPort(deps(), t.org) as (x: ConnectorReadRequest) => Promise<ConnectorRead<unknown>>)(r); // prettier-ignore
  const code = async (t: DelegatedTenant, r: ConnectorReadRequest) => {
    const out = await call(t, r);
    return out.result === "unavailable" ? out.code : "ok";
  };
  const message = (ts: string, over: Record<string, unknown> = {}) => ({
    type: "message",
    ts,
    user: "UPRIVATE",
    text: "PRIVATE TEXT",
    files: [{ name: "PRIVATE FILE" }],
    ...over,
  });
  const answer = (messages: unknown[], over: Record<string, unknown> = {}): Answer => ({
    status: 200,
    json: { ok: true, messages, has_more: false, ...over },
  });

  beforeAll(async () => {
    pgx = await freshPostgres();
    site = await startConnectorSite();
    a = await delegatedTenant(pgx, "SlackDelA", 1_000_000n);
    b = await delegatedTenant(pgx, "SlackDelB", 1_000_000n);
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

  it("the worker knows the reverse type, delegated and undo only; its plan reads message_at, the post plan channel_history", () => {
    expect(DEFAULT_REGISTRY.resolve("slack.delete_message", "delegated")).toBe(slackDeleteMessageAdapter); // prettier-ignore
    expect("refused" in DEFAULT_REGISTRY.resolve("slack.delete_message", "managed")).toBe(true);
    expect(DEFAULT_REGISTRY.undoOnly("slack.delete_message")).toBe(true);
    const post = { provider: "slack", channel: CHANNEL.a, text_sha256: "a".repeat(64) };
    expect([post, plan(CHANNEL.a)].map((p) => connectorRequest(p, "x")?.operation)).toEqual([
      "channel_history",
      "message_at",
    ]);
  });

  it("the channel at exactly that ts, with the org's own token; only id, channel, ts and tombstone come back", async () => {
    const s = await startDelegated(pgx.app, a, a.keys[0]);
    site.routes.set(`slack.com ${HISTORY(CHANNEL.a)}`, answer([message(TS, { subtype: "tombstone" })])); // prettier-ignore
    const r = await call(a, req(s, CHANNEL.a));
    expect(r).toMatchObject({ result: "ok", truncated: false });
    expect(r.result === "ok" ? r.objects : null).toEqual([
      { id: `${CHANNEL.a}:${TS}`, channel: CHANNEL.a, ts: TS, tombstone: true },
    ]);
    expect(site.seen.map((x) => `${x.method} ${x.host} ${x.path}`)).toEqual([
      `GET slack.com ${HISTORY(CHANNEL.a)}`,
    ]);
    expect(site.seen[0]?.headers.authorization).toBe(`Bearer ${SECRET.a}`);
    expect(JSON.stringify(r)).not.toMatch(/PRIVATE/);
    // Any other subtype is not a tombstone: the message is still there.
    for (const subtype of ["thread_broadcast", "Tombstone", undefined]) {
      site.routes.set(`slack.com ${HISTORY(CHANNEL.a)}`, answer([message(TS, { subtype })]));
      expect(await call(a, req(s, CHANNEL.a))).toMatchObject({ objects: [{ tombstone: false }] });
    }

    // B's action is read with B's token in B's channel; A's action through B's port is not B's.
    const sb = await startDelegated(pgx.app, b, b.keys[0]);
    site.routes.set(`slack.com ${HISTORY(CHANNEL.b)}`, answer([]));
    expect(await call(b, req(sb, CHANNEL.b))).toMatchObject({ result: "ok", objects: [] });
    expect(site.seen.at(-1)?.headers.authorization).toBe(`Bearer ${SECRET.b}`);
    site.seen.length = 0;
    expect(await code(b, req(s, CHANNEL.a))).toBe("read_failed");
    expect(site.seen).toEqual([]);
  });

  it("an empty list only from a plain ok answer: a limited history, an error or a broken answer is never an absence", async () => {
    const s = await startDelegated(pgx.app, a, a.keys[0]);
    const outcome = async (x: Answer) => {
      site.routes.set(`slack.com ${HISTORY(CHANNEL.a)}`, x);
      return code(a, req(s, CHANNEL.a));
    };
    expect(await outcome(answer([]))).toBe("ok");
    expect(await outcome(answer([], { is_limited: true }))).toBe("read_failed");
    expect(await outcome(answer([], { is_limited: false }))).toBe("ok");
    // An older message with more behind it is normal; an empty list that says more exists is not.
    expect(await outcome(answer([message("1780000000.000099")], { has_more: true }))).toBe("ok");
    expect(await outcome(answer([], { has_more: true }))).toBe("read_failed");
    expect(await outcome(answer([], { response_metadata: { next_cursor: "bmV4dA==" } }))).toBe("read_failed"); // prettier-ignore
    expect(await outcome(answer([], { response_metadata: { next_cursor: "" } }))).toBe("ok");
    expect(await outcome(answer([message(TS), message("1780000000.000099")]))).toBe("read_failed");
    expect(await outcome({ status: 404, json: {} })).toBe("read_failed");
    expect(await outcome({ status: 200, json: [] })).toBe("read_failed");
    expect(await outcome({ status: 200, json: { ok: false, error: "not_in_channel" } })).toBe("read_failed"); // prettier-ignore
    expect(await outcome({ status: 200, json: { ok: true } })).toBe("read_failed");
    expect(await outcome({ status: 200, json: { ok: "true", messages: [] } })).toBe("read_failed");
    expect(await outcome(answer([message("1780000000.1")]))).toBe("read_failed");
    expect(await outcome(answer([message(TS, { ts: 1780000000.0001 })]))).toBe("read_failed");
    expect(await outcome(answer(["text"]))).toBe("read_failed");
    expect(await outcome({ status: 401, json: {} })).toBe("no_credential");
    expect(await outcome({ status: 503, text: "down" })).toBe("provider_unavailable");
    expect(await outcome({ redirect: "/api/other" })).toBe("read_failed");
    // A plan whose channel or ts is not in the judge's form sends nothing.
    site.seen.length = 0;
    for (const [channel, ts] of [
      ["general", TS],
      [`${CHANNEL.a}&latest=9`, TS],
      [CHANNEL.a, "0780000000.000100"],
      [CHANNEL.a, `${TS}&inclusive=false`],
    ] as const)
      expect(await code(a, req(s, channel, ts))).toBe("read_failed");
    expect(site.seen).toEqual([]);
  });

  it("the check: no message or an older one passes, a tombstone passes, the message itself fails", async () => {
    const s = await startDelegated(pgx.app, a, a.keys[0]);
    const port = connectorReadPort(deps(), a.org);
    const now = () => new Date();
    const judged = async (messages: unknown[]) => {
      site.routes.set(`slack.com ${HISTORY(CHANNEL.a)}`, answer(messages));
      return checkConnector(plan(CHANNEL.a), s.action, port, now);
    };
    expect(await judged([])).toMatchObject({ check: "connector_read", result: "pass", evidence: { provider: "slack", verdict: "pass" } }); // prettier-ignore
    expect(await judged([message("1780000000.000099")])).toMatchObject({ result: "pass" });
    expect(await judged([message(TS, { subtype: "tombstone" })])).toMatchObject({ result: "pass" }); // prettier-ignore
    expect(await judged([message(TS)])).toMatchObject({ result: "fail", evidence: { failed: "status" } }); // prettier-ignore
    site.routes.set(`slack.com ${HISTORY(CHANNEL.a)}`, answer([], { is_limited: true }));
    expect(await checkConnector(plan(CHANNEL.a), s.action, port, now)).toMatchObject({ result: "unknown" }); // prettier-ignore
  });
});
