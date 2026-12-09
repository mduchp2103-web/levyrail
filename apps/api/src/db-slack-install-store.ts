// The store of the Slack installation routes (api-spec §4.15) over C1's functions of migrations
// 0087 and 0091 (`packages/db/src/chat/slack.ts`). `begin`, `live` and `revoke` run in the
// session's org; `find` has no org context (the flow's state is the credential); `complete` runs
// in the flow's org and checks the flow's session again in its one statement.
import {
  type Db,
  completeSlackInstall,
  oauthBeginSlackInstall,
  oauthFindSlackInstall,
  revokeSlackInstallation,
  slackInstallationFor,
  withOrg,
} from "@levyrail/db";
import type { SlackInstallStore } from "./routes/slack-install.js";

export function dbSlackInstallStore(db: Db): SlackInstallStore {
  return {
    begin: (orgId, flow) => oauthBeginSlackInstall(db, orgId, flow),
    find: (stateHash) => oauthFindSlackInstall(db, stateHash),
    complete: (input) => completeSlackInstall(db, input),
    live: async (orgId) => {
      const live = await withOrg(db, orgId, (tx) => slackInstallationFor(tx, orgId));
      return live === null
        ? null
        : { id: live.id, teamId: live.teamId, installedAt: live.installedAt };
    },
    revoke: async (orgId, input) => {
      await revokeSlackInstallation(db, orgId, input);
    },
  };
}
