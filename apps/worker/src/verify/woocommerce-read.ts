// The WooCommerce read of the `connector_read` port (docs/connectors/woocommerce.md §1, §3, §4;
// ADR-011c). The store is the org's live account for the plan's `store`, selected by host under the
// job's org; the key goes only to that host, in an HTTP Basic header, by a bounded GET that follows
// no redirect. Every request names its fields, every refund read pins `dp=6`, and each object
// carries the store's `Date` header and Levyrail's own send and arrival times, which the judge needs
// to correct the store's clock (§4).
import { withReadAccount } from "./read-account.js";
import {
  type ConnectorRead,
  type ConnectorReadError,
  WOO_ORDER_ID,
  WOO_REFUND_ID,
  type WooProductObject,
  type WooProductReadRequest,
  type WooRefundObject,
  type ReadSubject,
  type WooRefundReadRequest,
  isWooStore,
} from "@levyrail/connectors-verified";
import { type Db, connectorSecretFor, openConnectorSecret, withOrg } from "@levyrail/db";
import { boundedGet } from "@levyrail/bounded-http";
import type { ConnectorReadDeps } from "./connector-read.js";

const API = "/wp-json/wc/v3";
const MAX_BYTES = 1024 * 1024;
/** What an error answer may hold to be read: a JSON code, nothing more. */
const ERROR_BODY_BYTES = 4096;
/** The key's one form (spec §5): `ck_` and `cs_`, each with 40 hex, as the store made them. */
const KEY = /^(ck_[0-9a-f]{40}):(cs_[0-9a-f]{40})$/;
/** The approved slug's form, as the adapter's plan holds it (spec §1). */
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/**
 * Levyrail's own hosts (spec §5, "every later read"): a store never names one. The connect route
 * refuses them too; this is the read's own check, before any lookup.
 */
const OWN = /(^|\.)levyrail\.com$|^levyrail-api\.onrender\.com$/;
/** The 404 code of "no such order", and of "no such refund of this order" (spec §3; to check). */
const NO_ORDER = "woocommerce_rest_shop_order_invalid_id";
const NO_REFUND = "woocommerce_rest_shop_order_refund_invalid_id";
/** The codes of a refused key (spec §4): anything else in a 401 or 403 is a firewall. */
const KEY_REFUSED = new Set([
  "woocommerce_rest_authentication_error",
  "woocommerce_rest_cannot_view",
]);

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type Obj = { [k: string]: Json };
const isObj = (v: Json | undefined): v is Obj =>
  typeof v === "object" && v !== null && !Array.isArray(v);
/** A WooCommerce id is a JSON number; as a string, or "" (the judge calls that `malformed`). */
const idOf = (v: Json | undefined): string =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? String(v) : "";
const text = (v: Json | undefined): string => (typeof v === "string" ? v : "");

class Unavailable extends Error {
  constructor(readonly code: ConnectorReadError) {
    super(code);
  }
}

type Facts = (
  tx: Db,
  orgId: string,
  provider: string,
  subject: ReadSubject,
) => Promise<{
  token: { issuedAt: Date } | undefined;
  reported: string | null;
  /** A verification's account; absent for an action (ADR-032 §3.4). */
  pin?: string | null;
}>;

interface Answer {
  readonly status: "ok" | "not_found";
  readonly body: Json;
  /** The store's `Date`, Levyrail's send and arrival times of this request (spec §4). */
  readonly stamp: { store_date: string | null; sent_at: string; fetched_at: string };
  /** `X-WP-TotalPages` as sent, or null. */
  readonly pages: string | null;
}

export async function readWooCommerce(
  deps: ConnectorReadDeps,
  orgId: string,
  req: WooRefundReadRequest | WooProductReadRequest,
  facts: Facts,
): Promise<ConnectorRead<unknown>> {
  try {
    return await read(deps, orgId, req, facts);
  } catch (e) {
    // Never the cause: an error text could hold a header.
    return { result: "unavailable", code: e instanceof Unavailable ? e.code : "read_failed" };
  }
}

async function read(
  deps: ConnectorReadDeps,
  orgId: string,
  req: WooRefundReadRequest | WooProductReadRequest,
  facts: Facts,
): Promise<ConnectorRead<unknown>> {
  const store = req.params.store;
  // The plan's form again: the store is a host and the order id or slug a part of a URL. A request
  // whose operation is not its type's (a plan from elsewhere) is refused, not narrowed.
  if (typeof store !== "string" || !isWooStore(store) || OWN.test(store))
    throw new Unavailable("read_failed");
  if (req.operation === "refunds_for_order") {
    if (!WOO_ORDER_ID.test(req.params.order.id)) throw new Unavailable("read_failed");
  } else if ((req.operation as string) === "product_by_slug") {
    const slug = req.params.slug;
    if (typeof slug !== "string" || slug.length > 200 || !SLUG.test(slug))
      throw new Unavailable("read_failed");
  } else throw new Unavailable("read_failed");

  const found = await withOrg(deps.db, orgId, async (tx) => ({
    ...(await facts(tx, orgId, "woocommerce", req)),
    secret: await connectorSecretFor(tx, "woocommerce", store),
  }));
  // No token: the action (or verification) is not one of this org that may be read.
  if (found.token === undefined) throw new Unavailable("read_failed");
  const account = found.secret;
  // No live account for this store in this org: nothing is sent (spec §1).
  if (account === null || deps.key === null || account.orgId !== orgId)
    throw new Unavailable("no_credential");
  // The key goes to the account's own host, and the plan's store must be that host.
  if (account.host !== store) throw new Unavailable("account_mismatch");
  // A verification's read uses its own account and no other (ADR-032 §3.4).
  if (found.pin === null) throw new Unavailable("no_credential");
  if (found.pin !== undefined && found.pin !== account.accountId)
    throw new Unavailable("account_mismatch");
  const opened = openConnectorSecret(
    deps.key,
    { orgId, accountId: account.accountId, provider: "woocommerce", host: account.host },
    account.sealed,
  );
  const key = opened === null ? null : KEY.exec(opened);
  if (key === null) throw new Unavailable("no_credential");
  // Basic over HTTPS only, never a query string (spec §5 item 5).
  const authorization = `Basic ${Buffer.from(`${key[1] ?? ""}:${key[2] ?? ""}`).toString("base64")}`;
  const now = deps.now ?? (() => new Date());
  const origin = `https://${store}${deps.devPort === undefined ? "" : `:${String(deps.devPort)}`}`;

  /** One GET; `notFound` is the one 404 code that means "no such object" for this read. */
  const get = async (path: string, notFound: string | null = null): Promise<Answer> => {
    const sent = now().toISOString();
    const r = await boundedGet(
      `${origin}${API}${path}`,
      {
        ...deps.read,
        allowedHosts: new Set([store]),
        maxRedirects: 0,
        maxBytes: MAX_BYTES,
        headers: { authorization },
        keepHeaders: ["date", "x-wp-totalpages"],
        errorBodyBytes: ERROR_BODY_BYTES,
      },
      "application/json",
    );
    const fetched = now().toISOString();
    if (r.kind === "error") {
      if (r.error !== "http_error") {
        const down = r.error === "timeout" || r.error === "transport";
        throw new Unavailable(down ? "provider_unavailable" : "read_failed");
      }
      if (r.status >= 500) throw new Unavailable("provider_unavailable");
      // The error's code, never stored: it only tells one answer from another.
      let code: Json | undefined;
      try {
        const b = JSON.parse(r.body?.toString("utf8") ?? "") as Json;
        code = isObj(b) ? b.code : undefined;
      } catch {
        code = undefined;
      }
      // Only WooCommerce's own "no such object": a 404 of a deactivated plugin or a firewall
      // (`rest_no_route`, HTML) is not an answer about the order.
      if (r.status === 404 && notFound !== null && code === notFound)
        return {
          status: "not_found",
          body: null,
          stamp: { store_date: null, sent_at: sent, fetched_at: fetched },
          pages: null,
        };
      // Only the store's own refusal of the key is one a person fixes by reconnecting.
      if (
        (r.status === 401 || r.status === 403) &&
        typeof code === "string" &&
        KEY_REFUSED.has(code)
      )
        throw new Unavailable("no_credential");
      throw new Unavailable("read_failed");
    }
    let body: Json;
    try {
      body = JSON.parse(r.body.toString("utf8")) as Json;
    } catch {
      throw new Unavailable("read_failed");
    }
    return {
      status: "ok",
      body,
      stamp: { store_date: r.headers?.date ?? null, sent_at: sent, fetched_at: fetched },
      pages: r.headers?.["x-wp-totalpages"] ?? null,
    };
  };
  /** A list is whole only if the store says it is one page (`X-WP-TotalPages` 0 or 1). */
  const whole = (a: Answer) => a.pages === "0" || a.pages === "1";
  const context = {
    token_issued_at: found.token.issuedAt.toISOString(),
    reported_object_id: found.reported,
  };
  const ok = (objects: unknown[], truncated: boolean): ConnectorRead<unknown> =>
    withReadAccount({ result: "ok", context, objects, truncated }, account.accountId);

  if (req.operation === "product_by_slug") {
    const slug = encodeURIComponent(req.params.slug);
    const a = await get(
      `/products?slug=${slug}&status=any&_fields=id,slug,name,status,type,date_created_gmt`,
    );
    if (a.status === "not_found" || !Array.isArray(a.body)) throw new Unavailable("read_failed");
    const objects: WooProductObject[] = a.body.map((x) => {
      if (!isObj(x)) throw new Unavailable("read_failed");
      return {
        id: idOf(x.id),
        slug: text(x.slug),
        // As sent: the judge calls a name, status or type of the wrong type `malformed`.
        name: x.name as string,
        status: x.status as string,
        type: x.type as string,
        created_gmt: text(x.date_created_gmt),
        ...a.stamp,
      };
    });
    return ok(objects, !whole(a));
  }

  // The agent's id is a path segment: another form sends nothing at all, and the judge, which
  // refuses the same form, says `malformed`.
  const reported = found.reported;
  if (reported !== null && !WOO_REFUND_ID.test(reported)) return ok([], false);
  // The order first: its currency is the refunds' (they carry none, spec §3).
  const orderId = req.params.order.id;
  const order = await get(`/orders/${orderId}?_fields=id,currency`, NO_ORDER);
  // No such order: nothing can be looked up, with or without a reported refund id; never `ok([])`,
  // which the judge would read as "the reported refund is not this order's" (spec §3, issue #1697).
  if (order.status === "not_found") throw new Unavailable("item_not_found");
  if (!isObj(order.body) || idOf(order.body.id) !== orderId) throw new Unavailable("read_failed");
  const currency = order.body.currency;
  if (typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency))
    throw new Unavailable("read_failed");
  const refund = (x: Json, a: Answer): WooRefundObject => {
    if (!isObj(x) || typeof x.refunded_payment !== "boolean") throw new Unavailable("read_failed");
    return {
      id: idOf(x.id),
      // Read by the order's own path; the refund object does not name its order.
      order_id: orderId,
      order_currency: currency,
      amount: text(x.amount),
      refunded_payment: x.refunded_payment,
      created_gmt: text(x.date_created_gmt),
      ...a.stamp,
    };
  };
  const fields = "dp=6&_fields=id,amount,refunded_payment,date_created_gmt";
  let named: WooRefundObject | null = null;
  if (reported !== null) {
    const a = await get(`/orders/${orderId}/refunds/${reported}?${fields}`, NO_REFUND);
    // A refund of another order, or none: the judge says `reported_not_in_payment`.
    if (a.status === "not_found") return ok([], false);
    named = refund(a.body, a);
  }
  // The order's list also beside a reported refund: a second equal one is seen there (ADR-032 §3.7).
  const a = await get(`/orders/${orderId}/refunds?per_page=100&${fields}`);
  if (a.status === "not_found" || !Array.isArray(a.body)) throw new Unavailable("read_failed");
  const list = a.body.map((x) => refund(x, a));
  return ok(
    named === null ? list : [named, ...list.filter((o) => o.id !== reported)],
    !whole(a) || list.length > 100,
  );
}
