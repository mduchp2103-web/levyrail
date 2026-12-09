// The Slack installation of an org (api-spec §4.15; F2 §6). This file holds the store port the
// routes run against; the routes and the database adapter follow once C1's functions of issue
// #1123 exist (part b). The tenant is always the session's or the flow's, never a request value
// (hard rule 2); the bot token reaches the store only sealed.
import type { SealedSecret } from "@levyrail/db";

/** The org's live installation, as the read answers it (never the token). */
export interface SlackInstallationView {
  readonly id: string;
  readonly teamId: string;
  readonly installedAt: Date;
}

/** `start`: the flow is stored, or the session ended / the org is locked, or Slack is installed. */
export type SlackInstallBegin = "begun" | "not_allowed" | "org_has_installation";

/** The one call that consumes the flow and stores the installation (issue #1123 item 4). */
export type SlackInstallOutcome =
  "installed" | "flow_invalid" | "not_allowed" | "org_has_installation" | "team_taken";

/**
 * C1's functions behind one port (issue #1123; `slackInstallationFor` and
 * `revokeSlackInstallation` of 0087): the adapter comes with the routes, tests use a fake.
 */
export interface SlackInstallStore {
  /** Under the session's org: `oauth_connect_allowed`, then the flow (state hash, ≤ 10 minutes). */
  begin(
    orgId: string,
    flow: {
      readonly userId: string;
      readonly sessionId: string;
      readonly stateHash: string;
      readonly ttlSeconds: number;
    },
  ): Promise<SlackInstallBegin>;
  /** No org context: the state hash is the credential. Consumes nothing. */
  find(stateHash: string): Promise<{ readonly orgId: string } | null>;
  /** Consumes the flow first, checks its session again, then installs as the flow's user. */
  complete(input: {
    readonly stateHash: string;
    readonly id: string;
    readonly orgId: string;
    readonly teamId: string;
    readonly sealed: SealedSecret;
  }): Promise<SlackInstallOutcome>;
  /** The org's live installation, or null (under its row-level security). */
  live(orgId: string): Promise<SlackInstallationView | null>;
  /** Revokes the org's installation `installationId` as `userId` (idempotent by state). */
  revoke(
    orgId: string,
    input: { readonly userId: string; readonly installationId: string },
  ): Promise<void>;
}

/** A flow lives 10 minutes (§6.6b, as the connect buttons). */
export const SLACK_FLOW_TTL_SECONDS = 600;
