// What every Slack interactivity request shares, read one way for all of Levyrail's Slack parsers
// (the approval press, the Connect press, the link submission): one fix here applies to each, so
// the identity rule cannot drift between them (hard rule 2). Read only after the signature check.

const TEAM_ID = /^T[A-Z0-9]{2,20}$/;
const USER_ID = /^[UW][A-Z0-9]{2,20}$/;

export const obj = (v: unknown): Record<string, unknown> | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;

/** The JSON object in the body's single `payload` form field; any other field: undefined. */
export function slackPayloadOf(rawBody: string): Record<string, unknown> | undefined {
  const form = new URLSearchParams(rawBody);
  const all = form.getAll("payload");
  if (all.length !== 1 || [...form.keys()].length !== 1) return undefined;
  try {
    return obj(JSON.parse(all[0] ?? ""));
  } catch {
    return undefined;
  }
}

/**
 * The workspace and the person, from Slack's own fields only: `team.id` (`T…`), `user.id` (`U…` or
 * `W…`), and `user.team_id` (the person's home workspace, always sent) equal to `team.id`. A Slack
 * Connect guest, a Grid user homed elsewhere and an org-wide Grid install (`team: null`) are
 * refused: the installation is per workspace (spec §6), and linking reads the team the same way.
 */
export function slackWhoOf(p: Record<string, unknown>): { teamId: string; userId: string } | null {
  const teamId = obj(p["team"])?.["id"];
  const user = obj(p["user"]);
  const userId = user?.["id"];
  if (typeof teamId !== "string" || !TEAM_ID.test(teamId)) return null;
  if (typeof userId !== "string" || !USER_ID.test(userId)) return null;
  if (user?.["team_id"] !== teamId) return null;
  return { teamId, userId };
}
