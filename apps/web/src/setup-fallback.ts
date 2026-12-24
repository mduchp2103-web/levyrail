/**
 * The setup reads of an API without `GET /v1/onboarding` (spec §4.17), option A (#278 7604429261):
 * the org's own key, chat and policy reads. /start and the Overview both use them, so the two pages
 * tick the same steps for the same workspace.
 */
import { ApiProblem } from "./api.js";
import type { ChatApi } from "./notifications.js";
import { type AccountApi, listAllApiKeys } from "./planned-account.js";
import type { PolicyApi } from "./policy.js";

export type SetupFallbackApi = Pick<AccountApi, "listApiKeys"> &
  Pick<ChatApi, "listChatIdentities"> &
  PolicyApi;

/** What a step's own read said. "unknown" is a failed read: never shown as done or as not done. */
export type Check = "checking" | "done" | "todo" | "unknown";

export const fromRead = <T>(read: Promise<T>, done: (answer: T) => boolean): Promise<Check> =>
  read.then(
    (answer) => (done(answer) ? "done" : "todo"),
    () => "unknown",
  );

/** A 404 from the onboarding read: an API from before §4.17, not a failure. */
export const onboardingNotServed = (err: unknown): boolean =>
  err instanceof ApiProblem && err.problem.status === 404;

/** The three reads; each answers for the org of the session (hard rule 2). */
export function readSetupFallback(api: SetupFallbackApi): {
  readonly key: Promise<Check>;
  readonly chat: Promise<Check>;
  readonly policy: Promise<Check>;
} {
  return {
    key: fromRead(listAllApiKeys(api), (keys) =>
      keys.some((k) => k.kind === "agent" && k.revoked_at === null),
    ),
    chat: fromRead(api.listChatIdentities(), (list) =>
      list.identities.some((identity) => identity.state === "live"),
    ),
    // Every org starts with a default version 1 (C3 7618721116, spec §4.17): published means a
    // version the org made itself, 2 or later.
    policy: fromRead(api.getPolicy(), (policy) => policy.version !== null && policy.version >= 2),
  };
}
