// The clients of an agency session on PostgreSQL (ADR-005 §12, ADR-005a §8; migration 0089). Every
// call takes the session's credential and the database resolves the person from it: this store
// passes no person, no org of the caller and no e-mail address (hard rule 2). The list is a read on
// the app pool (like `resolveSession`); the switch and the add write sessions, users and orgs, so
// they run on the auth pool (`levyrail_auth`), each as its own statement and its own transaction
// inside the function (hard rule 3). Idempotency of the add lives in the function, not here.
import { type Db, addClientOrg, listSessionClients, switchSessionClient } from "@levyrail/db";
import type { ClientsStore } from "./routes/clients.js";

export function dbClientsStore(db: Db, authDb: Db): ClientsStore {
  return {
    list: (s) => listSessionClients(db, s),
    // ADR-041 §3: `sign_in_again` is answered as a dead session until the route has its own answer.
    switch: async (s) => {
      const r = await switchSessionClient(authDb, s);
      return r.kind === "sign_in_again" ? { kind: "invalid_session" } : r;
    },
    add: (s) => addClientOrg(authDb, s),
  };
}
