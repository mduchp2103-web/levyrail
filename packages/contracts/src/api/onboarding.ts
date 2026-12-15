// `GET /v1/onboarding` (docs/api-spec-v1.md §4.17): the first-run checklist of the dashboard, read
// from the rows of the session's org only (`org_id = <session org>`, never a client's) when asked.
// No step is a stored flag; each is `true` while the thing it names exists.
import { z } from "zod";

export const OnboardingSteps = z
  .object({
    /** A live agent key: not revoked and, for a trial key, not expired (real or sandbox). */
    agent_key: z.boolean(),
    /** At least one action of the org, in any state, real or sandbox. */
    agent_called: z.boolean(),
    /** At least one sandbox action of the org (ADR-014). */
    sandbox_action: z.boolean(),
    /** At least one `approvals` row: only a person's decision writes one, never a policy ALLOW. */
    person_decided: z.boolean(),
    /** A live chat identity of the caller in this org, or a Slack installation of the org (§4.15). */
    chat_connected: z.boolean(),
    /** A policy version 2 or later: version 1 is the default every org starts with (§4.5). */
    policy_published: z.boolean(),
  })
  .strict();
export type OnboardingSteps = z.infer<typeof OnboardingSteps>;

export const OnboardingResponse = z.object({ steps: OnboardingSteps }).strict();
export type OnboardingResponse = z.infer<typeof OnboardingResponse>;
