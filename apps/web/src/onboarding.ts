/**
 * `GET /v1/onboarding` (docs/api-spec-v1.md §4.17): the first-run checklist of the session's org in
 * one read. Session only; the org comes from the session, never from the page (hard rule 2). Each
 * step is computed by the server when asked, so a revoked key or a removed chat account reads as
 * not done again. A step the client does not know is ignored (an additive change, §1.9); an answer
 * without one of the six known steps as a boolean is unreadable: `ApiProblem` 200
 * `invalid_response`, and no step is shown from it.
 */
import { ApiProblem, type ApiClient } from "./api.js";
import type { components, paths } from "./generated/openapi.js";

export type OnboardingSteps = components["schemas"]["OnboardingSteps"];

export interface OnboardingApi {
  getOnboarding(): Promise<OnboardingSteps>;
}

/** A path that must exist in the OpenAPI document. */
const route = <P extends keyof paths>(path: P): P => path;

const STEPS = [
  "agent_key",
  "agent_called",
  "sandbox_action",
  "person_decided",
  "chat_connected",
  "policy_published",
] as const satisfies readonly (keyof OnboardingSteps)[];

const isObject = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x);

export function readSteps(answer: unknown): OnboardingSteps {
  const steps = isObject(answer) ? answer["steps"] : undefined;
  if (!isObject(steps) || !STEPS.every((name) => typeof steps[name] === "boolean"))
    throw new ApiProblem({ status: 200, code: "invalid_response" });
  return Object.fromEntries(STEPS.map((name) => [name, steps[name]])) as OnboardingSteps;
}

export function createOnboardingApi(client: ApiClient): OnboardingApi {
  return {
    getOnboarding: async () => readSteps(await client.request("GET", route("/v1/onboarding"))),
  };
}
