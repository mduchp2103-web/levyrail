/**
 * The browser's cookie can become another user's without this tab knowing (a sign-in in another
 * tab). While the tab is asking the API who is signed in, nothing may be shown that could belong
 * to someone else: requests are not sent, and answers that already arrived are held, until the
 * session answer says "same" (they go through) or "changed" (they are discarded as stale).
 * Review of C6 on #319: rows of tenant B must never appear under tenant A's name.
 */
import {
  ApiProblem,
  SessionTagMismatch,
  StaleResponse,
  type ApiClient,
  type RequestOptions,
} from "./api.js";

export type Outcome = "same" | "changed";

export interface SessionGuard {
  /** Every request of the signed-in screens goes through this client. */
  readonly client: ApiClient;
  /** A session check starts now. Call the returned function once, with what it found. */
  begin(): (outcome: Outcome) => void;
  /** The session may have changed and nobody has asked yet: the next request asks first. */
  distrust(): void;
}

/** The session's own requests are never held: they are how the question is asked. */
const OWN = /^\/v1\/(session(\?|$)|auth\/)/;

export function createSessionGuard(
  client: ApiClient,
  on: {
    /** A 401: the session ended (expired, revoked, signed out). */
    ended: () => void;
    /** A 403 `account_locked` (ADR-005 §2.4) on any request: the org is locked mid-session. */
    locked?: () => void;
    /** Start a session check; it must call `begin()` before it returns. */
    check: () => void;
  },
): SessionGuard {
  let pending: Promise<Outcome> | null = null;
  let distrusted = false;

  /** Waits for every check in flight; throws if one of them found another session. */
  async function settled(path: string): Promise<void> {
    for (let check = pending; check !== null; check = pending) {
      if ((await check) === "changed") throw new StaleResponse(path);
      if (pending === check) return; // cannot spin on a check that has already answered
    }
  }

  return {
    begin() {
      distrusted = false;
      let settle: (outcome: Outcome) => void = () => undefined;
      const mine = new Promise<Outcome>((resolve) => {
        settle = resolve;
      });
      pending = mine;
      return (outcome) => {
        if (pending === mine) pending = null;
        settle(outcome);
      };
    },
    distrust() {
      distrusted = true;
    },
    client: {
      resetScope: () => {
        client.resetScope();
      },
      request: async <T>(
        method: string,
        path: string,
        body?: unknown,
        options?: RequestOptions,
      ): Promise<T> => {
        const own = OWN.test(path);
        if (!own) {
          if (distrusted && pending === null) on.check();
          await settled(path);
        }
        try {
          const answer = await client.request<T>(method, path, body, options);
          if (!own) await settled(path);
          return answer;
        } catch (err) {
          // The cookie is another session's (ADR-005 §9): ask who is signed in before anything else.
          if (
            (err instanceof SessionTagMismatch ||
              (err instanceof ApiProblem && err.problem.code === "session_changed")) &&
            pending === null
          )
            on.check();
          if (!own && !(err instanceof StaleResponse)) await settled(path);
          if (err instanceof ApiProblem && err.problem.status === 401) on.ended();
          else if (
            err instanceof ApiProblem &&
            err.problem.status === 403 &&
            err.problem.code === "account_locked"
          )
            on.locked?.();
          throw err;
        }
      },
    },
  };
}
