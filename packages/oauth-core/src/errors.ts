/**
 * Why a callback failed, from the closed list of ADR-011 §2.1. The provider's own text is never in
 * it: it is not shown and not logged.
 */
export const OAUTH_FAILURES = [
  "oauth_failed",
  "email_not_verified",
  "provider_unavailable",
] as const;
export type OAuthFailure = (typeof OAUTH_FAILURES)[number];

export class OAuthError extends Error {
  constructor(readonly code: OAuthFailure) {
    super(code);
    this.name = "OAuthError";
  }
}

export type FetchLike = (
  url: string,
  init: { method: "GET" | "POST"; headers: Record<string, string>; body?: string },
) => Promise<{ status: number; text(): Promise<string> }>;

/** The longest answer of a provider that is read; the injected `fetch` stops there (`textUpTo`). */
export const MAX_PROVIDER_ANSWER = 64 * 1024;

/**
 * One call to a provider, answered as parsed JSON. The caller injects a `fetch` that already
 * bounds time and follows no redirect; here a network error, a 5xx, an oversized or a non-JSON
 * body is `provider_unavailable`, and any other non-2xx is `oauth_failed`.
 */
export async function providerJson(
  fetch: FetchLike,
  url: string,
  init: { method: "GET" | "POST"; headers: Record<string, string>; body?: string },
): Promise<unknown> {
  let status: number;
  let text: string;
  try {
    const res = await fetch(url, init);
    status = res.status;
    text = await res.text();
  } catch {
    throw new OAuthError("provider_unavailable");
  }
  if (status >= 500) throw new OAuthError("provider_unavailable");
  if (status < 200 || status >= 300) throw new OAuthError("oauth_failed");
  if (text.length > MAX_PROVIDER_ANSWER) throw new OAuthError("provider_unavailable");
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new OAuthError("provider_unavailable");
  }
}

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
