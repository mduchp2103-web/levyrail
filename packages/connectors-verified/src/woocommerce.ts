// What both WooCommerce types share (docs/connectors/woocommerce.md §1 and §4): the store's name and
// the time of an object on a self-hosted store, whose clock Levyrail does not trust.
import { parseTime } from "./common.js";

/** Plain digits, no leading zero, at most 20: as `shopify.refund_order`. */
export const WOO_ORDER_ID = /^[1-9][0-9]{0,19}$/;

/** A refund's id, as an order's: plain digits, no leading zero, at most 20 (the key holds no other form). */
export const WOO_REFUND_ID = /^[1-9][0-9]{0,19}$/;
/** A WordPress post id (a product): the same form as a refund's. */
export const WOO_POST_ID = WOO_REFUND_ID;

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * A store is its host name (spec §1): lower case, at most 200 characters, at least two labels, no
 * scheme, port, path, user info or IP literal. An international name is given in punycode: a
 * non-ASCII name is refused, not converted, so prepare stays a pure check. The last label must hold a
 * letter and not be a hex number, which keeps `10.0.0.1`, `127.1` and `0x7f.0x1` out.
 */
export function isWooStore(v: string): boolean {
  if (v.length === 0 || v.length > 200) return false;
  const labels = v.split(".");
  if (labels.length < 2) return false;
  if (!labels.every((l) => LABEL.test(l))) return false;
  // The WHATWG URL parser reads a host whose last label is a number (`127.1`, `0x7f.0x1`) as an IPv4
  // address: a letter in the last label is not enough, a hex number has one.
  const last = labels[labels.length - 1] ?? "";
  return /[a-z]/.test(last) && !/^0x[0-9a-f]*$/.test(last);
}

const CREATED_GMT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const IMF = /^([A-Z][a-z]{2}), (\d{2}) ([A-Z][a-z]{2}) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/;

/** The `Date` header (IMF-fixdate, RFC 9110) in milliseconds, else `NaN`: no other spelling is read. */
export function parseHttpDate(v: unknown): number {
  if (typeof v !== "string") return Number.NaN;
  const m = IMF.exec(v);
  if (m === null) return Number.NaN;
  const [, dow = "", d = "", mon = "", y = "", h = "", mi = "", s = ""] = m;
  const month = MONTHS.indexOf(mon);
  if (month < 0) return Number.NaN;
  // Through the one strict time reader, so a day that does not exist (31 Feb) is not rolled over.
  const iso = `${y}-${String(month + 1).padStart(2, "0")}-${d}T${h}:${mi}:${s}Z`;
  const t = parseTime(iso);
  if (!Number.isFinite(t) || DAYS[new Date(t).getUTCDay()] !== dow) return Number.NaN;
  return t;
}

/** The skew beyond which the store's `Date` is not trusted, and the window of the comparison (§4). */
export const WOO_MAX_SKEW_MS = 5000;
export const WOO_WINDOW_MS = 2000;

export type CorrectedTime =
  | { readonly kind: "after" }
  | { readonly kind: "older" }
  | {
      readonly kind: "unknown";
      readonly error: "malformed" | "clock_skew" | "same_second_as_token";
    };

/**
 * Whether an object stamped `createdGmt` by a store (WooCommerce's `date_created_gmt`, UTC without an
 * offset) was made after the execution token was issued (`issuedMs`, Levyrail's clock), spec §4
 * "Time on a self-hosted store". The store's offset is `Date − sent_at` (when the request was sent); the object's time on
 * Levyrail's clock is its own time less that offset. Both stamps have a whole-second resolution, so
 * the comparison has a window of two seconds each way: earlier than that is `older`, inside it is
 * `same_second_as_token`, later passes. A `Date` header that is missing, unreadable or more than five
 * seconds from `sent_at`, or a corrected time later than `fetched_at` plus the window, is
 * `clock_skew`: the store's clock proves nothing.
 */
export function correctedTime(
  createdGmt: string,
  storeDate: string | null,
  sentAt: string,
  fetchedAt: string,
  issuedMs: number,
): CorrectedTime {
  const created = CREATED_GMT.test(createdGmt) ? parseTime(`${createdGmt}Z`) : Number.NaN;
  const sent = parseTime(sentAt);
  const fetched = parseTime(fetchedAt);
  if (!Number.isFinite(created) || !Number.isFinite(sent) || !Number.isFinite(fetched))
    return { kind: "unknown", error: "malformed" };
  const date = parseHttpDate(storeDate);
  // The offset is read from when the request was SENT: the store wrote `Date` after that and before
  // the answer arrived, so the object's true time on our clock lies in [corrected, corrected + rtt],
  // rtt being the read's own latency. A slow read can therefore never make an object pass (the
  // lower end is used for a pass) and must not make a genuine one a mismatch (the upper end is used
  // for "older"). `fetched_at` also bounds the future.
  if (!Number.isFinite(date) || Math.abs(date - sent) > WOO_MAX_SKEW_MS)
    return { kind: "unknown", error: "clock_skew" };
  const corrected = created - (date - sent);
  if (corrected > fetched + WOO_WINDOW_MS) return { kind: "unknown", error: "clock_skew" };
  const rtt = Math.max(0, fetched - sent);
  if (corrected + rtt < issuedMs - WOO_WINDOW_MS) return { kind: "older" };
  if (corrected <= issuedMs + WOO_WINDOW_MS)
    return { kind: "unknown", error: "same_second_as_token" };
  return { kind: "after" };
}
