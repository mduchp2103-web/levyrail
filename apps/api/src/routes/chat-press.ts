// The press of a prompt's button, after the provider's vouching (F2 spec §4 steps 2 to 6), one path
// for every provider: the webhook names the pressing account from the provider's own signed
// fields; whose prompt it is comes from `resolve_chat_press`, never from the body (hard rule 2);
// the decision runs in that org as that user, in one transaction that locks the prompt first.
import {
  type ChatPressOutcomeName,
  type ChatProvider,
  decideByChatPress,
  resolveChatPress,
  withOrg,
} from "@levyrail/db";
import type { PressDecision, PressResult } from "@levyrail/notify";
import type { ApiDeps } from "../deps.js";

/**
 * The answer to a press (§4 steps 5, 6). A later press of either button answers the first
 * outcome: `already_decided` after a decision here, else the same refusal (expired, no longer
 * pending, changed).
 */
export function pressResult(outcome: ChatPressOutcomeName, first: boolean): PressResult {
  if (!first && (outcome === "approved" || outcome === "rejected")) return "already_decided";
  // The identity died between the two steps: as for a press of someone else.
  return outcome === "identity_not_live" ? "not_allowed" : outcome;
}

/** Decides one press; `not_allowed` when the account has no live identity for the prompt. */
export async function decideChatPress(
  deps: ApiDeps,
  press: {
    readonly provider: ChatProvider;
    /** Telegram: the account id; Slack: `<team_id>:<user_id>`. From the signed request only. */
    readonly externalId: string;
    readonly promptId: string;
    readonly decision: PressDecision;
  },
): Promise<PressResult> {
  const whose = await resolveChatPress(deps.db, {
    promptId: press.promptId,
    provider: press.provider,
    externalId: press.externalId,
  });
  if (whose === null) return "not_allowed";
  const decided = await withOrg(deps.db, whose.orgId, (tx) =>
    decideByChatPress(tx, {
      promptId: press.promptId,
      userId: whose.userId,
      decision: press.decision,
      channel: press.provider,
      now: (deps.now ?? (() => new Date()))(),
    }),
  );
  return pressResult(decided.outcome, decided.first);
}
