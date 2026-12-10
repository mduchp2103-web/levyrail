// The Slack workspace an org installed the Levyrail app into (docs/debut/f2-chat-approval-spec.md
// §6; issue #947): the installation row and its sealed bot token. The rules are the database's
// (migration 0087); this file calls them and reads rows.
import { and, eq, isNull, sql } from "drizzle-orm";
import type { SealedSecret } from "../actions/connectors.js";
import { ActionError } from "../actions/errors.js";
import type { Db } from "../db.js";
import { slackInstallations } from "../schema.js";
import { withOrg } from "../tenancy.js";

const rowsOf = async <T>(db: Db, query: ReturnType<typeof sql>): Promise<T[]> => {
  const result: unknown = await db.execute(query);
  return Array.isArray(result) ? (result as T[]) : (result as { rows: T[] }).rows;
};
const codeOf = (e: unknown): string | undefined => {
  for (let x: unknown = e; x instanceof Error; x = x.cause) {
    const c = (x as { code?: unknown }).code;
    if (typeof c === "string") return c;
  }
  return undefined;
};
const date = (v: string | Date): Date => (v instanceof Date ? v : new Date(v));
const bytes = (v: Uint8Array): Buffer => Buffer.from(v.buffer, v.byteOffset, v.byteLength);

/** A value is refused by the database (the shape of `teamId`, the sizes of the sealed token). */
export class SlackInstallationInvalid extends Error {
  override readonly name = "SlackInstallationInvalid";
}

export interface SlackInstallation {
  readonly id: string;
  readonly orgId: string;
  /** Slack's id of the workspace. */
  readonly teamId: string;
  /** A name, never a secret. */
  readonly credentialRef: string;
  readonly installedByUserId: string;
  readonly installedAt: Date;
  readonly revokedAt: Date | null;
}

type InstallationRow = {
  readonly id: string;
  readonly org_id: string;
  readonly team_id: string;
  readonly credential_ref: string;
  readonly installed_by_user_id: string;
  readonly installed_at: string | Date;
  readonly revoked_at: string | Date | null;
};
const installationOf = (r: InstallationRow): SlackInstallation => ({
  id: r.id,
  orgId: r.org_id,
  teamId: r.team_id,
  credentialRef: r.credential_ref,
  installedByUserId: r.installed_by_user_id,
  installedAt: date(r.installed_at),
  revokedAt: r.revoked_at === null ? null : date(r.revoked_at),
});

const mapped = (e: unknown): unknown => {
  switch (codeOf(e)) {
    case "42501":
      return new ActionError("forbidden", "slack installation: not a user of this organization");
    case "P0002":
      return new ActionError("not_found", "slack installation: not found");
    case "23514":
    case "22P02":
      return new SlackInstallationInvalid("slack installation: a value is refused");
    default:
      return e;
  }
};

/**
 * - `installed`: the installation and its sealed token exist.
 * - `org_has_installation`: this org has a live installation already (of this or another
 *   workspace); it is revoked first. Nothing was written.
 * - `team_taken`: another org has a live installation of this workspace. Nothing was written.
 */
export type SlackInstallOutcome = "installed" | "org_has_installation" | "team_taken";

/**
 * Installs the workspace `teamId` for `orgId` (from the session) as `userId`, a user of exactly
 * that org, with the bot token already sealed for this `id` (own transaction). `teamId` is what
 * Slack's OAuth answer says, never what a request body says.
 */
export async function installSlackWorkspace(
  db: Db,
  orgId: string,
  input: {
    readonly id: string;
    readonly userId: string;
    readonly teamId: string;
    readonly sealed: SealedSecret;
  },
): Promise<SlackInstallOutcome> {
  try {
    const [r] = await withOrg(db, orgId, (tx) =>
      rowsOf<{ outcome: string }>(
        tx,
        sql`select install_slack_workspace(${input.userId}::uuid, ${input.id}::uuid, ${input.teamId},
              ${input.sealed.keyId}, ${bytes(input.sealed.nonce)}::bytea,
              ${bytes(input.sealed.ciphertext)}::bytea) as outcome`,
      ),
    );
    const outcome = r?.outcome;
    if (outcome === "installed" || outcome === "org_has_installation" || outcome === "team_taken")
      return outcome;
    throw new Error("install_slack_workspace returned an unknown outcome");
  } catch (e) {
    throw mapped(e);
  }
}

/**
 * The install as an OAuth flow of a signed-in person (F2 §6, api-spec §4.15; migration 0091,
 * issue #1123). The flow belongs to the org of the session that started it; nothing Slack
 * answers chooses or changes that org (hard rule 2). `stateHash` is the hex SHA-256 of the
 * `state`; no state and no token reaches the database unsealed.
 *
 * `start`: stores the flow for `orgId` (from the session). `not_allowed`: `sessionId` is not a
 * live session of exactly this user and org, or the org is locked. `org_has_installation`: the
 * org has a live installation; it is revoked first. Nothing is stored in either case.
 */
export async function oauthBeginSlackInstall(
  db: Db,
  orgId: string,
  flow: {
    readonly userId: string;
    readonly sessionId: string;
    readonly stateHash: string;
    /** Lifetime of the flow in seconds: 1 to 600. */
    readonly ttlSeconds: number;
  },
): Promise<"begun" | "not_allowed" | "org_has_installation"> {
  const [r] = await withOrg(db, orgId, (tx) =>
    rowsOf<{ outcome: string }>(
      tx,
      sql`select slack_begin_install(${flow.userId}::uuid, ${flow.sessionId}::uuid,
            ${flow.stateHash}, make_interval(secs => ${flow.ttlSeconds})) as outcome`,
    ),
  );
  const outcome = r?.outcome;
  if (outcome === "begun" || outcome === "not_allowed" || outcome === "org_has_installation")
    return outcome;
  throw new Error("slack_begin_install returned an unknown outcome");
}

/**
 * The org of the live, unconsumed install flow of this state, or null (unknown, expired, used,
 * a flow of another kind: one answer). It consumes nothing and needs no org: the callback has
 * no session, and the token is sealed for this org before the flow is completed.
 */
export async function oauthFindSlackInstall(
  db: Db,
  stateHash: string,
): Promise<{ readonly orgId: string } | null> {
  const [r] = await rowsOf<{ org_id: string }>(
    db,
    sql`select org_id from slack_find_install(${stateHash})`,
  );
  return r === undefined ? null : { orgId: r.org_id };
}

/**
 * - `installed`, `org_has_installation`, `team_taken`: as `installSlackWorkspace`, with the
 *   flow's user as the installer; the flow is used up.
 * - `flow_invalid`: the state is unknown, expired, already used or not an install flow. Nothing
 *   changed.
 * - `not_allowed`: the flow's session is no longer live, its user is no longer of the org, or
 *   the org is locked. The flow is used up; nothing is stored.
 * An `orgId` that is not the flow's throws `forbidden` and changes nothing (the flow stays good).
 */
export type SlackInstallFlowOutcome = SlackInstallOutcome | "flow_invalid" | "not_allowed";

/** The callback's one database statement: consumes the flow, checks, installs the workspace. */
export async function completeSlackInstall(
  db: Db,
  input: {
    readonly stateHash: string;
    /** The new installation's id: the caller chooses it because the seal binds it. */
    readonly id: string;
    /** The org the token was sealed for: the one `oauthFindSlackInstall` returned. */
    readonly orgId: string;
    readonly teamId: string;
    readonly sealed: SealedSecret;
  },
): Promise<SlackInstallFlowOutcome> {
  try {
    const [r] = await withOrg(db, input.orgId, (tx) =>
      rowsOf<{ outcome: string }>(
        tx,
        sql`select slack_complete_install(${input.stateHash}, ${input.id}::uuid,
              ${input.orgId}::uuid, ${input.teamId}, ${input.sealed.keyId},
              ${bytes(input.sealed.nonce)}::bytea, ${bytes(input.sealed.ciphertext)}::bytea) as outcome`,
      ),
    );
    const outcome = r?.outcome;
    if (
      outcome === "installed" ||
      outcome === "org_has_installation" ||
      outcome === "team_taken" ||
      outcome === "flow_invalid" ||
      outcome === "not_allowed"
    )
      return outcome;
    throw new Error("slack_complete_install returned an unknown outcome");
  } catch (e) {
    throw mapped(e);
  }
}

/**
 * Revokes an installation of `orgId` as `userId`, deletes its token and revokes the org's pending
 * and live Slack identities of that workspace (own transaction). Revoking a revoked installation
 * changes nothing; an installation of another org is `not_found`.
 */
export async function revokeSlackInstallation(
  db: Db,
  orgId: string,
  input: { readonly userId: string; readonly installationId: string },
): Promise<SlackInstallation> {
  try {
    return await withOrg(db, orgId, async (tx) => {
      const [r] = await rowsOf<InstallationRow>(
        tx,
        sql`select * from revoke_slack_installation(${input.userId}::uuid, ${input.installationId}::uuid)`,
      );
      if (r === undefined) throw new Error("revoke_slack_installation returned no row");
      return installationOf(r);
    });
  } catch (e) {
    throw mapped(e);
  }
}

/** The live installation of `orgId`, or null. `tx` is inside `withOrg(orgId)`. */
export async function slackInstallationFor(
  tx: Db,
  orgId: string,
): Promise<SlackInstallation | null> {
  const [r] = await tx
    .select({
      id: slackInstallations.id,
      org_id: slackInstallations.orgId,
      team_id: slackInstallations.teamId,
      credential_ref: slackInstallations.credentialRef,
      installed_by_user_id: slackInstallations.installedByUserId,
      installed_at: slackInstallations.installedAt,
      revoked_at: slackInstallations.revokedAt,
    })
    .from(slackInstallations)
    .where(and(eq(slackInstallations.orgId, orgId), isNull(slackInstallations.revokedAt)));
  return r === undefined ? null : installationOf(r);
}

export interface SlackInstallationSecretRead {
  readonly installationId: string;
  readonly orgId: string;
  readonly teamId: string;
  readonly sealed: SealedSecret;
}

/**
 * The sealed bot token of the live installation of the org of `tx` (inside `withOrg`: the
 * worker's sender), or null: no installation, a revoked one. Only the server opens it.
 */
export async function slackInstallationSecretFor(
  tx: Db,
): Promise<SlackInstallationSecretRead | null> {
  const [r] = await rowsOf<{
    installation_id: string;
    org_id: string;
    team_id: string;
    key_id: string;
    nonce: Uint8Array;
    ciphertext: Uint8Array;
  }>(tx, sql`select * from slack_installation_secret_for()`);
  if (r === undefined) return null;
  return {
    installationId: r.installation_id,
    orgId: r.org_id,
    teamId: r.team_id,
    sealed: { keyId: r.key_id, nonce: r.nonce, ciphertext: r.ciphertext },
  };
}
