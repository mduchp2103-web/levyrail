/**
 * Verify only (ADR-032 §3.6, spec §4.20): the owner's page of one verification reads
 * `GET /v1/verifications/{id}`. The org is the session's; no org id is ever sent (hard rule 2).
 * The answer is read here by hand, field by field as `VerificationV1` gives it, so the dashboard
 * does not carry the contract package; an answer of another shape is `ApiProblem` 200
 * `invalid_response` and nothing is shown from it.
 */
import { ApiProblem, type ApiClient } from "./api.js";
import { fillPath } from "./levyrail-api.js";
import type { paths } from "./generated/openapi.js";

/** The owner's page (§3.5: `verification_url` is `<app>/v/<verification_id>`). */
export const VERIFICATION_PAGE = /^\/v\/([^/]+)$/;

/**
 * The verification id of a dashboard path, decoded, or `undefined` when the path is not
 * `/v/<id>` or its id carries a malformed escape (that page is "not found", as App's actions).
 */
export function verificationIdOf(path: string): string | undefined {
  const raw = VERIFICATION_PAGE.exec(path)?.[1];
  if (raw === undefined) return undefined;
  try {
    return decodeURIComponent(raw);
  } catch {
    return undefined;
  }
}

/**
 * The route is `planned` (spec §4.20): the page exists only when the build flag
 * `VITE_VERIFICATIONS` is "1", so the route is never asked while it is off. Read on each call.
 */
export const verificationsOn = (): boolean => import.meta.env.VITE_VERIFICATIONS === "1";

/** The five verdicts (§3.3). Only `VERIFIED` is a pass. */
export const VERDICTS = ["VERIFIED", "MISMATCH", "NOT_FOUND", "PENDING", "UNVERIFIABLE"] as const;
export type Verdict = (typeof VERDICTS)[number];

export interface Verification {
  readonly verification_id: string;
  readonly state: "reading" | "done";
  readonly type: string;
  readonly provider: string;
  readonly object_id: string | null;
  readonly since: string;
  readonly tier: "lite" | "full";
  readonly verdict: Verdict | null;
  readonly code: string | null;
  readonly failed: string | null;
  readonly counts: Readonly<Record<string, number>>;
  readonly hint?: "send an earlier since";
  readonly matched_by: "reported" | "search" | null;
  readonly duplicate_of: string | null;
  readonly rechecks_of: string | null;
  readonly signature: "pending" | { readonly kid: string; readonly jws: string } | null;
  readonly created_at: string;
  readonly decided_at: string | null;
}

export interface VerificationApi {
  getVerification(id: string): Promise<Verification>;
}

const unreadable = () => new ApiProblem({ status: 200, code: "invalid_response" });

const isObject = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CODE = /^[a-z][a-z0-9_]{0,63}$/;
const ASCII_ID = /^[\x21-\x7e]{1,256}$/;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;
const isInstant = (x: unknown): x is string =>
  typeof x === "string" && INSTANT.test(x) && !Number.isNaN(Date.parse(x));
const isUuid = (x: unknown): x is string => typeof x === "string" && UUID.test(x);
const orNull =
  <T>(f: (x: unknown) => x is T) =>
  (x: unknown): x is T | null =>
    x === null || f(x);
const isCode = (x: unknown): x is string => typeof x === "string" && CODE.test(x);

function isSignature(x: unknown): x is Verification["signature"] {
  if (x === null || x === "pending") return true;
  return (
    isObject(x) &&
    Object.keys(x).length === 2 &&
    typeof x["kid"] === "string" &&
    /^[A-Za-z0-9._-]{1,128}$/.test(x["kid"]) &&
    typeof x["jws"] === "string" &&
    /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(x["jws"])
  );
}

function isCounts(x: unknown): x is Readonly<Record<string, number>> {
  return (
    isObject(x) &&
    Object.entries(x).every(
      ([k, n]) => CODE.test(k) && Number.isSafeInteger(n) && (n as number) >= 0,
    )
  );
}

/**
 * One verification, with the invariants of §3.3: `reading` has no verdict, no decision time and no
 * signature; `done` has all three of verdict, code rule and decision time. A `VERIFIED` has no code
 * and no `failed` (rule 6: a pass is every read passing, nothing else).
 */
export function readVerification(x: unknown, id: string): Verification {
  if (!isObject(x)) throw unreadable();
  const v = x;
  const ok =
    v["verification_id"] === id &&
    (v["state"] === "reading" || v["state"] === "done") &&
    typeof v["type"] === "string" &&
    /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/.test(v["type"]) &&
    typeof v["provider"] === "string" &&
    /^[a-z][a-z0-9_]{0,31}$/.test(v["provider"]) &&
    orNull((s): s is string => typeof s === "string" && ASCII_ID.test(s))(v["object_id"]) &&
    isInstant(v["since"]) &&
    (v["tier"] === "lite" || v["tier"] === "full") &&
    (v["verdict"] === null || VERDICTS.includes(v["verdict"] as Verdict)) &&
    orNull(isCode)(v["code"]) &&
    orNull(isCode)(v["failed"]) &&
    isCounts(v["counts"]) &&
    (v["hint"] === undefined || v["hint"] === "send an earlier since") &&
    (v["matched_by"] === null || v["matched_by"] === "reported" || v["matched_by"] === "search") &&
    orNull(isUuid)(v["duplicate_of"]) &&
    orNull(isUuid)(v["rechecks_of"]) &&
    isSignature(v["signature"]) &&
    isInstant(v["created_at"]) &&
    orNull(isInstant)(v["decided_at"]);
  if (!ok) throw unreadable();
  const reading = v["state"] === "reading";
  if (reading && (v["verdict"] !== null || v["decided_at"] !== null || v["signature"] !== null))
    throw unreadable();
  if (!reading && (v["verdict"] === null || v["decided_at"] === null || v["signature"] === null))
    throw unreadable();
  // Spec §4.20: `code` is null while reading and for `VERIFIED` only; `failed` is set, equal to
  // `code`, on a `MISMATCH` and on `object_older_than_token`, and on no other record.
  if ((v["verdict"] === null || v["verdict"] === "VERIFIED") !== (v["code"] === null))
    throw unreadable();
  const carriesFailed = v["verdict"] === "MISMATCH" || v["code"] === "object_older_than_token";
  if (carriesFailed ? v["failed"] !== v["code"] : v["failed"] !== null) throw unreadable();
  return x as unknown as Verification;
}

/** A path template that must exist in the OpenAPI document. */
const route = <P extends keyof paths>(path: P): P => path;

export function createVerificationApi(client: ApiClient): VerificationApi {
  return {
    getVerification: async (id) =>
      readVerification(
        await client.request<unknown>("GET", fillPath(route("/v1/verifications/{id}"), { id })),
        id,
      ),
  };
}
