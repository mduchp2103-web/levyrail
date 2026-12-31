/**
 * The client's link page, `/confirm#<token>` (ADR-034 §3.2, spec §6.6j). The token arrives in the URL fragment, which browsers never send to a server,
 * and leaves the browser only in a `POST` body. Opening the page reads the view; only a press
 * confirms (or withdraws). The answers are read as exact shapes (`ConfirmationViewV1`,
 * `ConfirmationConfirmedV1` of C3's contracts): anything else is not shown.
 */
import { ApiProblem, type ApiClient } from "./api.js";

export const CONFIRM_PATH = "/confirm";

/** 128 random bits in base64url without padding: 22 characters (spec §6.6j). */
const TOKEN = /^[A-Za-z0-9_-]{22}$/;

/**
 * The token of the fragment, or null. The fragment is then removed from the address bar, so it
 * is not kept in the history entry, shown on screen or copied with the address.
 */
export function takeToken(
  loc: Location = window.location,
  h: History = window.history,
): string | null {
  const raw = loc.hash.startsWith("#") ? loc.hash.slice(1) : "";
  if (raw !== "") h.replaceState(null, "", loc.pathname + loc.search);
  return TOKEN.test(raw) ? raw : null;
}

export interface ConfirmationView {
  readonly type: string;
  readonly verdict: "VERIFIED";
  readonly checks: readonly {
    readonly check: string;
    readonly result: "pass" | "fail" | "unknown";
    readonly checked_at: string;
  }[];
  readonly signature_status: "signed";
  readonly agency_display_name: string;
  readonly client_confirmed_version: number | null;
  /** The site a post was published on, as signed (ADR-034 §3.2). `cms.publish_post` only. */
  readonly target_host?: string | null;
}

export interface ConfirmationDone {
  readonly as: "client";
  readonly withdrawn: boolean;
  readonly confirmed_at: string;
}

const isObject = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x);
const exactly = (x: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(x).length === keys.length && keys.every((k) => Object.hasOwn(x, k));
const INSTANT_FORM = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
/** A real UTC instant, not only its form: `2026-13-45T99:99:99Z` is refused (C7 nit). */
const isInstant = (v: unknown): v is string =>
  typeof v === "string" &&
  INSTANT_FORM.test(v) &&
  !Number.isNaN(Date.parse(v)) &&
  new Date(Date.parse(v)).toISOString().slice(0, 19) === v.slice(0, 19);
const TYPE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;
const CHECK = /^[a-z][a-z0-9_]{0,63}$/;
/** A public host as the signed payload writes it: lower case, a dot or more, a port at most. */
const HOST =
  /^(?=.{1,253}(?::|$))[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+(?::[0-9]{1,5})?$/;
const VIEW_KEYS = [
  "type",
  "verdict",
  "checks",
  "signature_status",
  "agency_display_name",
  "client_confirmed_version",
];

/**
 * `ConfirmationViewV1`, exactly; anything else is null. `target_host` may be absent (every other
 * type, or an API older than the field) or null.
 */
export function readView(x: unknown): ConfirmationView | null {
  if (!isObject(x)) return null;
  if (!exactly(x, Object.hasOwn(x, "target_host") ? [...VIEW_KEYS, "target_host"] : VIEW_KEYS))
    return null;
  const { type, verdict, checks, signature_status, agency_display_name, client_confirmed_version } =
    x;
  if (typeof type !== "string" || !TYPE.test(type)) return null;
  const host = x["target_host"] ?? null;
  if (
    host !== null &&
    (type !== "cms.publish_post" || typeof host !== "string" || !HOST.test(host))
  )
    return null;
  if (verdict !== "VERIFIED" || signature_status !== "signed") return null;
  if (
    typeof agency_display_name !== "string" ||
    agency_display_name.trim() === "" ||
    agency_display_name.length > 200
  )
    return null;
  if (
    client_confirmed_version !== null &&
    !(Number.isSafeInteger(client_confirmed_version) && (client_confirmed_version as number) >= 1)
  )
    return null;
  if (!Array.isArray(checks) || checks.length < 1 || checks.length > 64) return null;
  for (const c of checks as unknown[]) {
    if (!isObject(c) || !exactly(c, ["check", "result", "checked_at"])) return null;
    if (typeof c["check"] !== "string" || !CHECK.test(c["check"])) return null;
    if (c["result"] !== "pass" && c["result"] !== "fail" && c["result"] !== "unknown") return null;
    if (!isInstant(c["checked_at"])) return null;
  }
  return x as unknown as ConfirmationView;
}

/** `ConfirmationConfirmedV1`, exactly; anything else is null. */
export function readDone(x: unknown): ConfirmationDone | null {
  if (!isObject(x) || !exactly(x, ["as", "withdrawn", "confirmed_at"])) return null;
  if (x["as"] !== "client" || typeof x["withdrawn"] !== "boolean") return null;
  if (!isInstant(x["confirmed_at"])) return null;
  return x as unknown as ConfirmationDone;
}

/**
 * Every way a call ends. `unusable` is the one answer for a foreign, used, expired or voided token
 * and for a receipt with a newer version (the same `404`, §3.2): the page says the same for all.
 */
export type LinkOutcome<T> =
  | { readonly kind: "ok"; readonly value: T }
  | { readonly kind: "unusable" }
  | { readonly kind: "unreachable"; readonly retryAfterSeconds: number | null }
  /**
   * A confirm (or withdrawal) with no definite answer: the click may have been recorded and the
   * token used up in the same transaction (ADR-034 §3.2 step 4). Never sent again (rule 5).
   */
  | { readonly kind: "unknown" };

function outcomeOf(err: unknown, write: boolean): LinkOutcome<never> {
  if (err instanceof ApiProblem) {
    const { status, retryAfterSeconds } = err.problem;
    if (status === 404) return { kind: "unusable" };
    // Refused by the rate limit before anything was done: the link still works.
    if (status === 429)
      return { kind: "unreachable", retryAfterSeconds: retryAfterSeconds ?? null };
  }
  // No answer, a 5xx, or an answer that is not the shape. A read: the link may still work. A
  // write: whether it was recorded is not known.
  return write ? { kind: "unknown" } : { kind: "unreachable", retryAfterSeconds: null };
}

export interface ConfirmLinkApi {
  /** Never rejects. */
  view: (token: string) => Promise<LinkOutcome<ConfirmationView>>;
  /** Never rejects. Confirms, or withdraws when the client's confirmation is active (§3.2). */
  confirm: (token: string) => Promise<LinkOutcome<ConfirmationDone>>;
}

/** Through the public pages' client, as /r: the two link routes read the token only, no credential. */
export function createConfirmLinkApi(client: ApiClient): ConfirmLinkApi {
  const call = async <T>(
    path: string,
    token: string,
    read: (x: unknown) => T | null,
    write: boolean,
  ): Promise<LinkOutcome<T>> => {
    if (!TOKEN.test(token)) return { kind: "unusable" };
    try {
      const value = read(await client.request<unknown>("POST", path, { token }));
      if (value !== null) return { kind: "ok", value };
      return write ? { kind: "unknown" } : { kind: "unreachable", retryAfterSeconds: null };
    } catch (err) {
      return outcomeOf(err, write);
    }
  };
  return {
    view: (token) => call("/public/confirmations/view", token, readView, false),
    confirm: (token) => call("/public/confirmations/confirm", token, readDone, true),
  };
}
