import { createHash } from "node:crypto";
import type { Json } from "@levyrail/contracts";
import {
  ACTION_SNAPSHOT_SCHEMA,
  type Adapter,
  AdapterPayloadError,
  type ObserveResult,
  type PlannedCheck,
} from "@levyrail/actions-core";
import { UUID, zeroCostEstimate } from "./common.js";
import {
  CONNECTOR_CHECK,
  CONNECTOR_READ_PORT,
  type ConnectorCheckRead,
  type ConnectorRead,
  type SearchConsoleReadRequest,
  type SearchConsoleSitemapObject,
  type SearchConsoleSitemapReadParams,
} from "./port.js";

export const SEARCH_CONSOLE_SUBMIT_SITEMAP_PAYLOAD_SCHEMA =
  "levyrail.search_console_submit_sitemap.v1";

/** Closed list (F1b §2). The API answers each with `422 invalid_payload`. */
export const SEARCH_CONSOLE_SUBMIT_SITEMAP_ERROR_CODES = [
  "unknown_field",
  "missing_field",
  "invalid_site_url",
  "invalid_feedpath",
  "invalid_account",
] as const;
export type SearchConsoleSubmitSitemapErrorCode =
  (typeof SEARCH_CONSOLE_SUBMIT_SITEMAP_ERROR_CODES)[number];

const fail = (code: SearchConsoleSubmitSitemapErrorCode, path: string): never => {
  throw new AdapterPayloadError(code, path);
};

const MAX_URL_BYTES = 2048;
const DOMAIN_PREFIX = "sc-domain:";
const IPV4 = /^[0-9]+(\.[0-9]+){3}$/;
// Whitespace and control characters may never appear in a URL this module accepts. They are
// checked on the raw text, before `URL` drops or encodes them.
const CONTROL_OR_SPACE = {
  test: (v: string): boolean => {
    for (let i = 0; i < v.length; i++) {
      const c = v.charCodeAt(i);
      if (c <= 0x20 || c === 0x7f) return true;
    }
    return false;
  },
};

const bytes = (s: string): number => Buffer.byteLength(s, "utf8");

/** A host Search Console can own: a DNS name (punycode, lower case), never an IP literal. */
const nameHost = (hostname: string): string | null => {
  const host = hostname.endsWith(".") ? hostname.slice(0, -1) : hostname;
  if (host === "" || host.startsWith("[") || IPV4.test(host) || host.includes("..")) return null;
  return host;
};

/**
 * The one form of a Search Console `site_url` (ADR-011b §2.1a). It is the account's `host`: part of
 * the sealing AAD, of the live-account uniqueness and of the secret lookup. So the connect route at
 * `start`, this adapter at propose and the worker's port all call this one function.
 *
 * - `sc-domain:<domain>`: the prefix in lower case, the domain lower-case ASCII (punycode), with
 *   no trailing dot.
 * - An `https` URL prefix: the host in lower case with no default port, the path as written with
 *   a `/` added at the end when it is missing.
 *
 * Returns null (`invalid_site_url`) for userinfo, a query, a fragment, another scheme, an IP
 * literal, an empty host, whitespace or anything over 2048 bytes.
 */
export function canonicalSearchConsoleSite(value: unknown): string | null {
  if (typeof value !== "string" || value === "" || bytes(value) > MAX_URL_BYTES) return null;
  if (CONTROL_OR_SPACE.test(value) || value.includes("#") || value.includes("?")) return null;
  if (value.slice(0, DOMAIN_PREFIX.length).toLowerCase() === DOMAIN_PREFIX) {
    const domain = value.slice(DOMAIN_PREFIX.length);
    if (!/^[^/:@\\%]+$/.test(domain)) return null;
    let parsed: URL;
    try {
      parsed = new URL(`https://${domain}/`);
    } catch {
      return null;
    }
    const host = nameHost(parsed.hostname);
    return host === null ? null : `${DOMAIN_PREFIX}${host}`;
  }
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.username !== "" || u.password !== "") return null;
  if (value.includes("@")) return null; // an empty userinfo (`https://@host/`) as well
  const host = nameHost(u.hostname);
  if (host === null) return null;
  const port = u.port === "" ? "" : `:${u.port}`; // `URL` already drops `:443`
  const path = u.pathname.endsWith("/") ? u.pathname : `${u.pathname}/`;
  const out = `https://${host}${port}${path}`;
  return bytes(out) > MAX_URL_BYTES ? null : out;
}

/**
 * The sitemap URL in one form (WHATWG `href`), when it is `https`, has no userinfo or fragment and
 * lies under the canonical `site`: for a domain property, on the domain or one of its subdomains;
 * for a URL prefix, starting with it. Null otherwise (`invalid_feedpath`).
 */
export function canonicalFeedpath(value: unknown, site: string): string | null {
  if (typeof value !== "string" || value === "" || bytes(value) > MAX_URL_BYTES) return null;
  if (CONTROL_OR_SPACE.test(value) || value.includes("#") || value.includes("@")) return null;
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.username !== "" || u.password !== "") return null;
  const host = nameHost(u.hostname);
  if (host === null) return null;
  const href = u.href;
  if (bytes(href) > MAX_URL_BYTES) return null;
  if (site.startsWith(DOMAIN_PREFIX)) {
    const domain = site.slice(DOMAIN_PREFIX.length);
    return host === domain || host.endsWith(`.${domain}`) ? href : null;
  }
  return href.startsWith(site) ? href : null;
}

/**
 * `search_console.submit_sitemap` (F1b §2): the agent submits a sitemap with its own Google
 * access; Levyrail reads the sitemap's record back with the customer's read-only grant
 * (ADR-011b) and stores the evidence. The estimate is a declared `0` (F1 §2a).
 */
export const searchConsoleSubmitSitemapAdapter: Adapter = {
  types: ["search_console.submit_sitemap"],
  modes: ["delegated"],
  capabilities: { execute: false, observe: true, verify: true, report_cost: false },
  prepare(payload) {
    const allowed = ["site_url", "feedpath", "account"];
    for (const k of Object.keys(payload)) if (!allowed.includes(k)) fail("unknown_field", `$.${k}`);
    for (const k of ["site_url", "feedpath"])
      if (payload[k] === undefined) fail("missing_field", `$.${k}`);
    const site = canonicalSearchConsoleSite(payload.site_url);
    if (site === null) return fail("invalid_site_url", "$.site_url");
    const feedpath = canonicalFeedpath(payload.feedpath, site);
    if (feedpath === null) return fail("invalid_feedpath", "$.feedpath");
    const out: Record<string, Json> = { site_url: site, feedpath };
    if (payload.account !== undefined) {
      if (typeof payload.account !== "string" || !UUID.test(payload.account))
        fail("invalid_account", "$.account");
      out.account = payload.account;
    }
    const enc = encodeURIComponent;
    return {
      payload_schema: SEARCH_CONSOLE_SUBMIT_SITEMAP_PAYLOAD_SCHEMA,
      payload: out,
      target: {
        host: "searchconsole.googleapis.com",
        url: `https://searchconsole.googleapis.com/webmasters/v3/sites/${enc(site)}/sitemaps/${enc(feedpath)}`,
      },
    };
  },
  estimate: (_prepared, declared) => zeroCostEstimate(declared),
  verification_plan(snapshot): readonly PlannedCheck[] {
    if (snapshot.schema !== ACTION_SNAPSHOT_SCHEMA) return [];
    if (snapshot.payload_schema !== SEARCH_CONSOLE_SUBMIT_SITEMAP_PAYLOAD_SCHEMA) return [];
    const p = snapshot.payload;
    // The snapshot holds the canonical forms prepare wrote; anything else plans no read.
    const site = canonicalSearchConsoleSite(p.site_url);
    if (site === null || site !== p.site_url) return [];
    const feedpath = canonicalFeedpath(p.feedpath, site);
    if (feedpath === null || feedpath !== p.feedpath) return [];
    const params: SearchConsoleSitemapReadParams = {
      provider: "search_console",
      site: { url: site },
      feedpath,
    };
    return [{ check: CONNECTOR_CHECK, params: params as unknown as Json }];
  },
  /** Leaving `UNKNOWN` (ADR-007 §2.4): the same read as the verifier; see `stripeRefundAdapter`. */
  async observe_result(ctx): Promise<ObserveResult> {
    const [planned] = searchConsoleSubmitSitemapAdapter.verification_plan(ctx.snapshot);
    if (planned === undefined) return { kind: "inconclusive", code: "no_plan" };
    const port = ctx.ports[CONNECTOR_READ_PORT];
    if (typeof port !== "function") return { kind: "inconclusive", code: "no_port" };
    const params = planned.params as unknown as SearchConsoleSitemapReadParams;
    const read = await (
      port as (req: SearchConsoleReadRequest) => Promise<ConnectorRead<SearchConsoleSitemapObject>>
    )({ provider: "search_console", operation: "sitemap", params, action_id: ctx.action_id });
    const judged = judgeSearchConsoleSitemap(params, read);
    if (judged.result === "pass")
      return {
        kind: "present",
        evidence: judged.evidence,
        ...(judged.evidence.object_id === null
          ? {}
          : { external_action_id: judged.evidence.object_id }),
      };
    const error = judged.evidence.error;
    if (judged.result === "unknown" && error !== null)
      return { kind: "inconclusive", code: error as string };
    return { kind: "not_seen", evidence: judged.evidence };
  },
};

const ms = (iso: string): number => Date.parse(iso);
/** RFC 3339 in one spelling (`toISOString`), or null when it is not a time. */
const canonicalTime = (iso: string | null): string | null => {
  if (iso === null) return null;
  const t = ms(iso);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
};
const second = (iso: string): number => Math.floor(ms(iso) / 1000);
/** Google's int64 count, parsed strictly (F1b §3.2): digits only, at most 19. */
const count = (v: string): bigint | null => (/^[0-9]{1,19}$/.test(v) ? BigInt(v) : null);

/**
 * The used-once key (F1b §3.2): a hash of the site and the sitemap, so no customer domain is in
 * the key or the receipt, and no `|` or `@` of a URL can confuse it; then the submission time.
 */
const objectId = (site: string, feedpath: string, submitted: string): string =>
  `${createHash("sha256").update(`${site}\u0000${feedpath}`, "utf8").digest("hex")}@${submitted}`;

const evidence = (
  verdict: "pass" | "mismatch" | "unknown",
  p: SearchConsoleSitemapReadParams | null,
  o: SearchConsoleSitemapObject | null,
  extra: { failed?: string; error?: string } = {},
) => {
  const submitted = o === null ? null : canonicalTime(o.last_submitted);
  const errors = o === null ? null : count(o.errors);
  const warnings = o === null ? null : count(o.warnings);
  return {
    provider: "search_console",
    verdict,
    object_id:
      p === null || submitted === null ? null : objectId(p.site.url, p.feedpath, submitted),
    object_status: o === null ? null : o.is_pending ? "pending" : "downloaded",
    // The three times, the pending flag (as the status) and the two counts; never the URL.
    submitted_at: submitted,
    downloaded_at: o === null ? null : canonicalTime(o.last_downloaded),
    errors_count: errors === null ? null : errors.toString(),
    warnings_count: warnings === null ? null : warnings.toString(),
    failed: extra.failed ?? null,
    error: extra.error ?? null,
  };
};

const validPlan = (
  p: Partial<SearchConsoleSitemapReadParams> | null,
): p is SearchConsoleSitemapReadParams =>
  p !== null &&
  typeof p === "object" &&
  p.provider === "search_console" &&
  typeof p.site?.url === "string" &&
  canonicalSearchConsoleSite(p.site.url) === p.site.url &&
  typeof p.feedpath === "string" &&
  canonicalFeedpath(p.feedpath, p.site.url) === p.feedpath;

/**
 * What the sitemap's record proves about THIS action (F1b §3.2, hard rule 6):
 * - it is the payload's sitemap (`path`, compared in its canonical form: `wrong_parent`);
 * - it was submitted at or after the moment the token was issued (`object_older_than_token`; a
 *   submission just before the token within its own second is `same_second_as_token`, unknown);
 * - Google has downloaded it since that submission (else `pending`, unknown: the next observe
 *   reads again);
 * - and found no error (`status`).
 *
 * The counts are parsed strictly; a count that is not one is `malformed`, unknown. A sitemap Google
 * does not list (`404`) is `item_not_found`, unknown: a read that finds nothing never proves "not
 * written". Stated limit (F1b §3.2): a person resubmitting the same sitemap after the token passes;
 * Google keeps one record per sitemap.
 */
export function judgeSearchConsoleSitemap(
  params: unknown,
  read: ConnectorRead<SearchConsoleSitemapObject>,
): ConnectorCheckRead {
  const p = params as Partial<SearchConsoleSitemapReadParams> | null;
  if (!validPlan(p))
    return {
      result: "unknown",
      evidence: evidence("unknown", null, null, { error: "invalid_plan" }),
    };
  const unknown = (error: string, o: SearchConsoleSitemapObject | null = null) =>
    ({ result: "unknown", evidence: evidence("unknown", p, o, { error }) }) as const;
  if (read.result === "unavailable") return unknown(read.code);
  if (read.truncated) return unknown("read_truncated");
  if (read.objects.length === 0) return unknown("item_not_found");
  const [o] = read.objects;
  if (o === undefined || read.objects.length > 1) return unknown("ambiguous");
  // Before any verdict: a mismatch names its object, so the stamp must be a time.
  if (o.last_submitted === null || canonicalTime(o.last_submitted) === null)
    return unknown("read_failed", o);
  const submittedMs = ms(o.last_submitted);
  const issuedMs = ms(read.context.token_issued_at);
  if (!Number.isFinite(issuedMs)) return unknown("invalid_plan", o);
  const errors = count(o.errors);
  if (errors === null || count(o.warnings) === null) return unknown("malformed", o);
  const downloaded = o.last_downloaded === null ? null : canonicalTime(o.last_downloaded);
  if (o.last_downloaded !== null && downloaded === null) return unknown("read_failed", o);
  const mismatch = (failed: string): ConnectorCheckRead => ({
    result: "fail",
    evidence: evidence("mismatch", p, o, { failed }),
  });
  if (canonicalFeedpath(o.path, p.site.url) !== p.feedpath) return mismatch("wrong_parent");
  if (submittedMs < issuedMs) {
    if (second(o.last_submitted) < Math.floor(issuedMs / 1000))
      return mismatch("object_older_than_token");
    return unknown("same_second_as_token", o);
  }
  // The status describes an older download until Google downloads this submission.
  if (o.is_pending || downloaded === null || ms(downloaded) < submittedMs)
    return unknown("pending", o);
  if (errors > 0n) return mismatch("status");
  return { result: "pass", evidence: evidence("pass", p, o) };
}
