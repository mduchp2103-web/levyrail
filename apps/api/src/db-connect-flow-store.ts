// The flow store of the connect buttons (ADR-011 §2.5) over C1's functions of migrations 0083 and
// 0084 (`packages/db/src/auth/oauth-connect.ts`). `begin` runs in the session's org (`withOrg`
// inside `oauthBeginConnect`); `find` and `complete` have no org context: the flow's state is the
// credential, and `complete` checks the flow's session, role and org lock in its one statement.
// `hasLiveAccount` reads the org's own accounts under its row-level security (hard rule 2).
import {
  type Db,
  connectorAccountFor,
  oauthBeginConnect,
  oauthCompleteConnect,
  oauthFindConnect,
  withOrg,
} from "@levyrail/db";
import type { ConnectFlowStore, ConnectOutcome } from "./routes/connect-oauth.js";

/** An answer the port has no word for is a database error, never a guess (the route: 303). */
const unknown = (fn: string, outcome: string): never => {
  throw new Error(`${fn} answered ${outcome}`);
};

export function dbConnectFlowStore(db: Db): ConnectFlowStore {
  return {
    hasLiveAccount: async (orgId, provider) =>
      (await withOrg(db, orgId, (tx) => connectorAccountFor(tx, orgId, provider))) !== null,
    begin: async (orgId, flow) => {
      const outcome: string = await oauthBeginConnect(db, orgId, flow);
      if (outcome === "begun" || outcome === "not_allowed") return outcome;
      return unknown("oauth_begin_connect", outcome);
    },
    find: (stateHash, provider) => oauthFindConnect(db, stateHash, provider),
    complete: async (input) => {
      const outcome: string = await oauthCompleteConnect(db, input);
      switch (outcome) {
        case "connected":
        case "flow_invalid":
        case "connector_exists":
        case "not_allowed":
          return outcome satisfies ConnectOutcome;
        default:
          return unknown("oauth_complete_connect", outcome);
      }
    },
  };
}
