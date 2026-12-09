// The flow store of the connect buttons (ADR-011 §2.5) over C1's functions of migration 0083
// (`packages/db/src/auth/oauth-connect.ts`). `begin` runs in the session's org (`withOrg` inside
// `oauthBeginConnect`); `find` and `complete` have no org context: the flow's state is the
// credential, and `complete` checks the flow's session, role and org lock in its one statement.
import { type Db, oauthBeginConnect, oauthCompleteConnect, oauthFindConnect } from "@levyrail/db";
import type { ConnectFlowStore } from "./routes/connect-oauth.js";

export function dbConnectFlowStore(db: Db): ConnectFlowStore {
  return {
    begin: ({ orgId, ...flow }) => oauthBeginConnect(db, orgId, flow),
    find: (stateHash, provider) => oauthFindConnect(db, stateHash, provider),
    complete: (input) => oauthCompleteConnect(db, input),
  };
}
