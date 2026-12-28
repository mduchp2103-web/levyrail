import { MAX_PROVIDER_ANSWER, textUpTo } from "@levyrail/oauth-core";

/**
 * "Is a person there?" for sign-up and the magic-link request (ADR-005 §2.6). Checked on the
 * server; every failure, timeout or unexpected answer is a refusal (fail closed).
 */
export interface HumanCheck {
  /**
   * True only when the token is valid for this site and action. Never throws. `action` is the one
   * the route expects (ADR-011 §2.6: `oauth_start`); omitted, the configured one (`magic_link`).
   */
  verify(token: string, clientIp: string, action?: string): Promise<boolean>;
}

/** Tests and development: accepts exactly one fixed token. Refused at start-up in production. */
export function fakeHumanCheck(accepted = "fake-human-token"): HumanCheck {
  return { verify: (token) => Promise.resolve(token === accepted) };
}

export interface TurnstileOptions {
  readonly secret: string;
  /** Host of the dashboard origin: a token solved on another site is refused. */
  readonly hostname: string;
  readonly action?: string;
  readonly timeoutMs?: number;
  readonly fetch?: typeof fetch;
}

const SITEVERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

/**
 * Cloudflare Turnstile. One POST with a bounded timeout, never retried (a token is single use
 * on Cloudflare's side, and the call is a read for us). Accepted only when `success` is true and
 * both `hostname` and `action` are the expected ones.
 */
export function turnstileHumanCheck(options: TurnstileOptions): HumanCheck {
  const doFetch = options.fetch ?? fetch;
  const defaultAction = options.action ?? "magic_link";
  return {
    async verify(token, clientIp, action = defaultAction) {
      // Cloudflare's limit is 2048; an empty or oversized token is never sent.
      if (token.length === 0 || token.length > 2048) return false;
      try {
        const res = await doFetch(SITEVERIFY, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            secret: options.secret,
            response: token,
            remoteip: clientIp,
          }),
          signal: AbortSignal.timeout(options.timeoutMs ?? 3_000),
          redirect: "error",
        });
        if (!res.ok) return false;
        const text = await textUpTo(res, MAX_PROVIDER_ANSWER);
        if (text.length > MAX_PROVIDER_ANSWER) return false;
        const body: unknown = JSON.parse(text);
        if (typeof body !== "object" || body === null) return false;
        const b = body as { success?: unknown; hostname?: unknown; action?: unknown };
        return b.success === true && b.hostname === options.hostname && b.action === action;
      } catch {
        return false;
      }
    },
  };
}
