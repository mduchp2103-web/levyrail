import type { Json } from "@levyrail/contracts";
import {
  type Adapter,
  AdapterPayloadError,
  type AnySnapshot,
  type ObserveResult,
  type PlannedCheck,
} from "../adapter.js";
import { ACTION_SNAPSHOT_SCHEMA, SnapshotError, checkedEstimate } from "../snapshot.js";

export const HTTP_REQUEST_PAYLOAD_SCHEMA = "levyrail.http_request.v1";
export const HTTP_CHECK = "http_check";
export const HTTP_REQUEST_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"] as const;

/** Closed list (docs/lev-013/spec.md §4). The API answers each with `422 invalid_payload`. */
export const HTTP_REQUEST_ERROR_CODES = [
  "unknown_field",
  "missing_field",
  "invalid_method",
  "invalid_url",
  "invalid_summary",
  "invalid_hash",
  "invalid_verification",
] as const;
export type HttpRequestErrorCode = (typeof HTTP_REQUEST_ERROR_CODES)[number];

const fail = (code: HttpRequestErrorCode, path: string): never => {
  throw new AdapterPayloadError(code, path);
};

type Obj = { readonly [key: string]: Json };
const isObj = (v: Json | undefined): v is Obj =>
  v !== null && typeof v === "object" && !Array.isArray(v);

function onlyKeys(o: Obj, allowed: readonly string[], path: string): void {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) fail("unknown_field", `${path}.${k}`);
}

const HEX64 = /^[0-9a-f]{64}$/;
/** Code points, not UTF-16 units: the limits of the spec count characters. */
const length = (s: string): number => {
  let n = 0;
  for (let i = 0; i < s.length; i++, n++) if ((s.codePointAt(i) ?? 0) > 0xffff) i++;
  return n;
};

/**
 * Characters the URL parser would silently drop or rewrite (controls, space, backslash) and the
 * fragment mark: a URL that needs repair is refused, never repaired.
 */
const needsRepair = (s: string): boolean => {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c <= 0x20 || c === 0x7f || c === 0x5c || c === 0x23) return true;
  }
  return false;
};

/**
 * An absolute https URL: no userinfo, no query, no fragment, at most 2 048 characters. Null when
 * the text is not one; nothing is repaired. Shared by the adapters that name a URL.
 */
export function parseHttpsUrl(v: unknown): URL | null {
  if (typeof v !== "string" || v.length > 2048 || needsRepair(v)) return null;
  // The parser accepts `https:x` and `https:///x` and invents a host: the authority must be written.
  if (!/^https:\/\/[^/?]/i.test(v)) return null;
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.username !== "" || u.password !== "" || u.hostname === "")
    return null;
  // No query string (spec §4, issue #298): a query is where API keys and signed tokens travel,
  // and this URL is hashed, shown to the approver and kept in append-only rows. A bare "?" is
  // refused too: the parser would drop it, and nothing is repaired.
  if (v.includes("?")) return null;
  return u;
}

function httpsUrl(v: Json | undefined, path: string, code: HttpRequestErrorCode): URL {
  return parseHttpsUrl(v) ?? fail(code, path);
}

/** A host Levyrail may read anonymously: a DNS name with a dot; no IP literal, no localhost. */
function isPublicDnsName(hostname: string): boolean {
  if (hostname.startsWith("[") || /^[0-9.]+$/.test(hostname)) return false;
  const name = hostname.endsWith(".") ? hostname.slice(0, -1) : hostname;
  const labels = name.split(".");
  if (labels.length < 2 || labels.some((l) => l === "")) return false;
  const tld = labels[labels.length - 1] ?? "";
  return !/^[0-9]+$/.test(tld) && tld !== "localhost" && tld !== "local" && tld !== "internal";
}

function verification(v: Json | undefined, path: string): Obj {
  if (!isObj(v)) return fail("invalid_verification", path);
  onlyKeys(v, ["check", "url", "expect"], path);
  if (v.check !== HTTP_CHECK) fail("invalid_verification", `${path}.check`);
  const url = httpsUrl(v.url, `${path}.url`, "invalid_verification");
  if (!isPublicDnsName(url.hostname)) fail("invalid_verification", `${path}.url`);
  const e = v.expect;
  if (!isObj(e)) return fail("invalid_verification", `${path}.expect`);
  onlyKeys(e, ["status", "body_contains", "body_sha256"], `${path}.expect`);
  const status = e.status;
  if (typeof status !== "number" || !Number.isInteger(status) || status < 200 || status > 299) {
    fail("invalid_verification", `${path}.expect.status`);
  }
  const expect: Record<string, Json> = { status: status as number };
  if (e.body_contains !== undefined) {
    const s = e.body_contains;
    if (typeof s !== "string" || s.length === 0 || length(s) > 256) {
      fail("invalid_verification", `${path}.expect.body_contains`);
    }
    expect.body_contains = s;
  }
  if (e.body_sha256 !== undefined) {
    if (typeof e.body_sha256 !== "string" || !HEX64.test(e.body_sha256)) {
      fail("invalid_verification", `${path}.expect.body_sha256`);
    }
    expect.body_sha256 = e.body_sha256;
  }
  return { check: HTTP_CHECK, url: url.href, expect };
}

/** F12-1 (ADR-006 §7.2 item 2): why a declared `http_check` cannot verify its action. */
export const CHECK_INELIGIBLE = ["check_not_on_target", "check_status_only"] as const;
export type CheckIneligible = (typeof CHECK_INELIGIBLE)[number];

/**
 * The host of a stored canonical https `href` as ADR-006 §7.2 item 1 compares it: one trailing dot
 * off, a non-default port kept. Read from the href as stored, with no length limit, so that
 * `http_check_eligible` (migration 0189) reads the same host.
 */
function comparedHost(href: unknown): string | null {
  if (typeof href !== "string" || !href.startsWith("https://")) return null;
  let u: URL;
  try {
    u = new URL(href);
  } catch {
    return null;
  }
  if (u.hostname === "") return null;
  const name = u.hostname.endsWith(".") ? u.hostname.slice(0, -1) : u.hostname;
  return u.port === "" ? name : `${name}:${u.port}`;
}

/**
 * F12-1 (ADR-006 §7.2): null when the snapshot declares no `http_check` or an eligible one (on the
 * host of `payload.url`, naming content); otherwise the reason. An ineligible check is planned as
 * nothing: never read, never verified, never observed.
 */
export function httpCheckIneligible(snapshot: AnySnapshot): CheckIneligible | null {
  if (snapshot.schema !== ACTION_SNAPSHOT_SCHEMA) return null;
  if (snapshot.payload_schema !== HTTP_REQUEST_PAYLOAD_SCHEMA) return null;
  const v = snapshot.payload.verification;
  if (!isObj(v) || v.check !== HTTP_CHECK) return null;
  const own = comparedHost(snapshot.payload.url);
  if (own === null || comparedHost(v.url) !== own) return "check_not_on_target";
  const e = v.expect;
  if (!isObj(e) || (e.body_contains === undefined && e.body_sha256 === undefined))
    return "check_status_only";
  return null;
}

/** The port the worker supplies to `observe_result`: the bounded read of `http_check`. */
export const HTTP_CHECK_PORT = "http_check";
export interface HttpCheckRead {
  readonly result: "pass" | "fail" | "unknown";
  /** The stored evidence of the check (spec §5): `error` is null or a closed code. */
  readonly evidence: Json;
}
export type HttpCheckPort = (params: Json) => Promise<HttpCheckRead>;

/**
 * `http.request` (docs/lev-013/spec.md §4): the customer performs the request, Levyrail never
 * sends it. The shape is closed — no header, cookie, token or body field — so a secret has no
 * place to go. `observe_result` is the read of `http_check` (spec §5): the worker supplies it as
 * the port `http_check`; this package has no network code.
 */
export const httpRequestAdapter: Adapter = {
  types: ["http.request"],
  modes: ["delegated"],
  capabilities: { execute: false, observe: true, verify: true, report_cost: false },
  prepare(payload) {
    onlyKeys(payload, ["method", "url", "summary", "body_sha256", "verification"], "$");
    for (const k of ["method", "url", "summary"])
      if (payload[k] === undefined) fail("missing_field", `$.${k}`);
    const method = payload.method;
    if (
      typeof method !== "string" ||
      !(HTTP_REQUEST_METHODS as readonly string[]).includes(method)
    ) {
      fail("invalid_method", "$.method");
    }
    const url = httpsUrl(payload.url, "$.url", "invalid_url");
    const summary = payload.summary;
    if (typeof summary !== "string" || summary.trim() === "" || length(summary) > 500) {
      fail("invalid_summary", "$.summary");
    }
    const out: Record<string, Json> = {
      method: method as string,
      url: url.href,
      summary: summary as string,
    };
    if (payload.body_sha256 !== undefined) {
      if (typeof payload.body_sha256 !== "string" || !HEX64.test(payload.body_sha256)) {
        fail("invalid_hash", "$.body_sha256");
      }
      out.body_sha256 = payload.body_sha256;
    }
    if (payload.verification !== undefined) {
      out.verification = verification(payload.verification, "$.verification");
    }
    return {
      payload_schema: HTTP_REQUEST_PAYLOAD_SCHEMA,
      payload: out,
      // `host` keeps a non-default port: policy conditions read it (ADR-008 §2.3).
      target: { host: url.host, url: url.href },
    };
  },
  estimate(_prepared, declared) {
    if (declared === null) throw new SnapshotError("estimate_required", "estimate");
    const e = checkedEstimate(declared);
    if (e.state !== "known") throw new SnapshotError("estimate_required", "estimate");
    return { ...e, basis: "customer_estimate" };
  },
  verification_plan(snapshot): readonly PlannedCheck[] {
    if (snapshot.schema !== ACTION_SNAPSHOT_SCHEMA) return [];
    if (snapshot.payload_schema !== HTTP_REQUEST_PAYLOAD_SCHEMA) return [];
    const v = snapshot.payload.verification;
    if (!isObj(v) || v.check !== HTTP_CHECK || httpCheckIneligible(snapshot) !== null) return [];
    return [{ check: HTTP_CHECK, params: v }];
  },
  /**
   * Leaving `UNKNOWN` (ADR-007 §2.4 item 1): the same read as the verifier. `present` only on
   * `pass`; a proven mismatch or another status is `not_seen` (it proves nothing); an error of
   * the read, or nothing to read, is `inconclusive`.
   */
  async observe_result(ctx): Promise<ObserveResult> {
    const [planned] = httpRequestAdapter.verification_plan(ctx.snapshot);
    if (planned === undefined) return { kind: "inconclusive", code: "no_plan" };
    const port = ctx.ports[HTTP_CHECK_PORT];
    if (typeof port !== "function") return { kind: "inconclusive", code: "no_port" };
    const read = (await (port as HttpCheckPort)(planned.params)) as Partial<HttpCheckRead> | null;
    if (read === null || typeof read !== "object" || !isObj(read.evidence))
      return { kind: "inconclusive", code: "invalid_read" };
    const evidence = read.evidence;
    if (read.result === "pass") return { kind: "present", evidence };
    const error = evidence.error;
    if (typeof error === "string") return { kind: "inconclusive", code: error };
    if (read.result === "fail" || read.result === "unknown") return { kind: "not_seen", evidence };
    return { kind: "inconclusive", code: "invalid_read" };
  },
};
