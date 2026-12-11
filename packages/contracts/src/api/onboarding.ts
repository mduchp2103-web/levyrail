// `GET /v1/onboarding` (docs/api-spec-v1.md §4.17): the first-run checklist of the dashboard, read
// from the data of the session's org when asked. No step is a stored flag; each is `true` once the
// thing it names exists, and none goes back to `false` except when that thing is removed.
import { z } from "zod";

export const OnboardingSteps = z
  .object({
    /** A live agent key of the org (real or sandbox). */
    agent_key: z.boolean(),
    /** At least one action of the org, in any state, real or sandbox. */
    agent_called: z.boolean(),
    /** At least one sandbox action of the org (ADR-014). */
    sandbox_action: z.boolean(),
    /** At least one action approved or rejected by a person; an automatic policy ALLOW is not one. */
    person_decided: z.boolean(),
    /** The caller has a live chat identity, or the org has a live Slack installation (§4.15). */
    chat_connected: z.boolean(),
    /** The org has published a policy version (§4.5). */
    policy_published: z.boolean(),
  })
  .strict();
export type OnboardingSteps = z.infer<typeof OnboardingSteps>;

export const OnboardingResponse = z.object({ steps: OnboardingSteps }).strict();
export type OnboardingResponse = z.infer<typeof OnboardingResponse>;
