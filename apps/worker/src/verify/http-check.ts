import { createHash } from "node:crypto";
import type { CheckOutcome } from "@levyrail/db";
import { type BoundedGetOptions, boundedGet } from "@levyrail/bounded-http";

/** `allowedHosts` is never taken from configuration: it is the host of the declared URL. */
export type HttpCheckOptions = Omit<BoundedGetOptions, "allowedHosts">;

interface Declared {
  readonly url: string;
  readonly status: number;
  readonly bodyContains: string | null;
  readonly bodySha256: string | null;
}

/** The `verification` object of an approved `http.request` snapshot, or null if it is not one. */
function declared(params: unknown): Declared | null {
  if (typeof params !== "object" || params === null) return null;
  const p = params as { url?: unknown; expect?: unknown };
  if (typeof p.url !== "string" || typeof p.expect !== "object" || p.expect === null) return null;
  const e = p.expect as { status?: unknown; body_contains?: unknown; body_sha256?: unknown };
  if (typeof e.status !== "number" || !Number.isInteger(e.status)) return null;
  if (e.body_contains !== undefined && typeof e.body_contains !== "string") return null;
  if (e.body_sha256 !== undefined && typeof e.body_sha256 !== "string") return null;
  return {
    url: p.url,
    status: e.status,
    bodyContains: e.body_contains ?? null,
    bodySha256: e.body_sha256 ?? null,
  };
}

/** F12-1: the `unknown` row of an `http_check` that `httpCheckRefusal` refuses; nothing is read. */
export function refusedHttpCheck(code: string, now: () => Date): CheckOutcome {
  return {
    check: "http_check",
    result: "unknown",
    evidence: {
      fetched_at: now().toISOString(),
      url: null,
      redirects: [],
      expected: null,
      checks: { status: null, body_contains: null, body_sha256: null },
      error: code,
    },
    checkedAt: now(),
  };
}

/**
 * `http_check` (docs/lev-013/spec.md §5): one bounded anonymous GET of the URL the approved
 * snapshot declares. Only that URL's own host may be read, redirects included.
 * pass = no error and every declared expectation holds; fail = the expected status, the whole
 * body read, and a declared body expectation does not hold; anything else is unknown (an error,
 * another status: the effect may not be visible yet). The evidence holds neither the body nor
 * the expected text.
 */
export async function checkHttp(
  params: unknown,
  opts: HttpCheckOptions,
  now: () => Date,
): Promise<CheckOutcome> {
  const d = declared(params);
  const none = { status: null, body_contains: null, body_sha256: null };
  if (d === null || !URL.canParse(d.url))
    return {
      check: "http_check",
      result: "unknown",
      evidence: {
        fetched_at: now().toISOString(),
        url: null,
        redirects: [],
        expected: null,
        checks: none,
        error: "invalid_url",
      },
      checkedAt: now(),
    };
  const host = new URL(d.url).hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const read = await boundedGet(d.url, { ...opts, allowedHosts: new Set([host]) }, "*/*");
  const base = {
    fetched_at: now().toISOString(),
    url: read.url,
    redirects: read.redirects,
    expected: {
      status: d.status,
      body_contains: d.bodyContains !== null,
      body_sha256: d.bodySha256 !== null,
    },
    ...(read.classified ? { address_class: read.addressClass } : {}),
  };
  const column = read.classified ? { addressClass: read.addressClass } : {};
  if (read.kind === "error")
    return {
      check: "http_check",
      result: "unknown",
      evidence: {
        ...base,
        ...(read.error === "http_error"
          ? { final_url: read.finalUrl, http_status: read.status }
          : {}),
        checks: read.error === "http_error" ? { ...none, status: false } : none,
        error: read.error,
      },
      checkedAt: now(),
      ...column,
    };
  const sha = createHash("sha256").update(read.body).digest("hex");
  const checks = {
    status: read.status === d.status,
    body_contains:
      d.bodyContains === null
        ? null
        : read.body.includes(Buffer.from(d.bodyContains.normalize("NFC"), "utf8")),
    body_sha256: d.bodySha256 === null ? null : sha === d.bodySha256.toLowerCase(),
  };
  const content = [checks.body_contains, checks.body_sha256];
  const result = !checks.status ? "unknown" : content.includes(false) ? "fail" : "pass";
  return {
    check: "http_check",
    result,
    evidence: {
      ...base,
      final_url: read.finalUrl,
      http_status: read.status,
      body_bytes: read.body.length,
      body_sha256: sha,
      checks,
      error: null,
    },
    checkedAt: now(),
    ...column,
  };
}
