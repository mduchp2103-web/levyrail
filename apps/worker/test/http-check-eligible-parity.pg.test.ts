// REAL POSTGRES, ADR-006 §7.2 items 1 and 6 (migration 0189): the database's `http_check_eligible`
// and actions-core's `httpCheckIneligible` judge the same payloads alike. On the canonical hrefs
// `prepare` stores they agree exactly; on anything else the database may only be stricter, never
// more lenient (fail closed).
import {
  ACTION_SNAPSHOT_SCHEMA,
  HTTP_REQUEST_PAYLOAD_SCHEMA,
  httpCheckIneligible,
} from "@levyrail/actions-core";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";

type Payload = Record<string, unknown>;
const p = (url: unknown, checkUrl: unknown, expect: unknown): Payload => ({
  method: "POST",
  url,
  summary: "s",
  verification: { check: "http_check", url: checkUrl, expect },
});
const BODY = { status: 200, body_contains: "1234" };
const SHA = { status: 200, body_sha256: "ab".repeat(32) };

/** Hrefs as `prepare` stores them (`new URL(...).href`): both sides must agree exactly. */
const CANONICAL: readonly [string, Payload][] = [
  ["same host, body_contains", p("https://api.example.com/v1/orders", "https://api.example.com/orders/1", BODY)],
  ["same host, body_sha256", p("https://api.example.com/v1", "https://api.example.com/x", SHA)],
  ["same host, status only", p("https://api.example.com/v1", "https://api.example.com/x", { status: 200 })],
  ["another host", p("https://api.example.com/v1", "https://shop.example.com/x", BODY)],
  ["a subdomain", p("https://example.com/v1", "https://api.example.com/x", BODY)],
  ["the port is not compared", p("https://api.example.com:8443/v1", "https://api.example.com/x", BODY)],
  ["one trailing dot", p("https://api.example.com./v1", "https://api.example.com/x", BODY)],
  ["IPv6", p("https://[2001:db8::1]/v1", "https://[2001:db8::1]/x", BODY)],
  ["IPv6, another address", p("https://[2001:db8::1]/v1", "https://[2001:db8::2]/x", BODY)],
  ["a query on the host", p("https://api.example.com?a=1", "https://api.example.com/x", BODY)],
  ["http, not https", p("http://api.example.com/v1", "http://api.example.com/x", BODY)],
  ["expect is an array", p("https://api.example.com/v1", "https://api.example.com/x", [BODY])],
  ["body_contains null", p("https://api.example.com/v1", "https://api.example.com/x", { status: 200, body_contains: null })],
  ["the check url is not a string", p("https://api.example.com/v1", 7, BODY)],
  ["the url is not a string", p(7, "https://api.example.com/x", BODY)],
]; // prettier-ignore

/** Not what `prepare` stores: the database may refuse more, never accept more. */
const OTHER: readonly [string, Payload][] = [
  ["a space in the host, both sides", p("https://a b.com/v1", "https://a b.com/x", BODY)],
  ["a port past 65535, both sides", p("https://api.example.com:99999/v1", "https://api.example.com:99999/x", BODY)],
  ["upper case host", p("https://API.example.com/v1", "https://api.example.com/x", BODY)],
  ["userinfo", p("https://u:p@api.example.com/v1", "https://api.example.com/x", BODY)],
  ["an empty port", p("https://api.example.com:/v1", "https://api.example.com/x", BODY)],
  ["a unicode host and its punycode", p("https://bücher.example/v1", "https://xn--bcher-kva.example/x", BODY)],
  ["two trailing dots", p("https://api.example.com../v1", "https://api.example.com../x", BODY)],
  ["a percent in the host, both sides", p("https://a%41.com/v1", "https://a%41.com/x", BODY)],
]; // prettier-ignore

const ts = (payload: Payload) =>
  httpCheckIneligible({
    schema: ACTION_SNAPSHOT_SCHEMA,
    payload_schema: HTTP_REQUEST_PAYLOAD_SCHEMA,
    payload,
  } as Parameters<typeof httpCheckIneligible>[0]) === null;

describePg("http_check_eligible and httpCheckIneligible agree (0189, real Postgres)", () => {
  let pgx: FreshPostgres;
  beforeAll(async () => {
    pgx = await freshPostgres();
  });
  afterAll(async () => {
    await pgx.close();
  });
  const db = async (payload: Payload) =>
    (
      await queryRows<{ ok: boolean }>(
        pgx.admin,
        sql`select public.http_check_eligible(${JSON.stringify(payload)}::jsonb) as ok`,
      )
    )[0]?.ok;

  it.each(CANONICAL)("canonical: %s", async (_name, payload) => {
    expect(await db(payload)).toBe(ts(payload));
  });

  it.each(OTHER)(
    "not canonical, never more lenient than TypeScript: %s",
    async (_name, payload) => {
      if (await db(payload)) expect(ts(payload)).toBe(true);
    },
  );
});
