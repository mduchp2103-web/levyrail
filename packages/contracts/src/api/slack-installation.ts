import { z } from "zod";
import { OutRfc3339, Uuid } from "./common.js";

/**
 * The Slack installation of an org (docs/api-spec-v1.md §4.15, "Slack installation"; F2 §6): one
 * Levyrail app, installed once per org and workspace. Every route is a session route: the org and
 * the user come from the session, never from a body (hard rule 2), so no request here has a body.
 * The bot token stays sealed on the server and is never in an answer.
 */

/** `POST /v1/chat/slack/install`: Slack's consent page, for the dashboard to open. */
export const SlackInstallStartResponse = z
  .object({ authorize_url: z.string().regex(/^https:\/\/[^\s]{1,2040}$/) })
  .strict();
export type SlackInstallStartResponse = z.infer<typeof SlackInstallStartResponse>;

/** A workspace's team id as Slack gives it (an enterprise install is refused at the callback). */
const SlackTeamId = z.string().regex(/^T[A-Z0-9]{2,20}$/);

/** The org's live installation: which workspace, since when. */
const SlackInstallation = z
  .object({
    id: Uuid,
    team_id: SlackTeamId,
    installed_at: OutRfc3339,
  })
  .strict();

/**
 * `GET /v1/chat/slack/installation`: the org's live installation, or `null`. Also the answer of
 * `DELETE /v1/chat/slack/installation`, always `null` (a second revoke answers the same).
 */
export const SlackInstallationRead = z
  .object({ installation: SlackInstallation.nullable() })
  .strict();
export type SlackInstallationRead = z.infer<typeof SlackInstallationRead>;
