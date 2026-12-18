// A fake of C1's six `woocommerce_*` functions (0143) as the connect port, with their rules: the state
// works once, the key is taken once, a flow lives its ten minutes, and who may connect is a set of live
// sessions the test controls. Shared by the flow and the route tests; not the database.
import type { ConnectorKey, SealedSecret } from "@levyrail/db";
import type { WoocommerceConnectStore } from "../src/woocommerce-connect/flow.js";

export const ORG_A = "0190c0de-0000-7000-8000-00000000000a";
export const ORG_B = "0190c0de-0000-7000-8000-00000000000b";
export const USER_A = "0190c0de-0000-7000-8000-0000000000a1";
export const USER_B = "0190c0de-0000-7000-8000-0000000000b1";
export const SESSION_A = "0190c0de-0000-7000-8000-0000000000a2";
export const SESSION_B = "0190c0de-0000-7000-8000-0000000000b2";
export const SEALING: ConnectorKey = { id: "k1", key: Buffer.alloc(32, 7) };
export const APP = "https://app.levyrail.test";

interface Flow {
  orgId: string;
  userId: string;
  sessionId: string;
  host: string;
  expiresAt: number;
  consumed: boolean;
  pending: SealedSecret | null;
}
interface Account {
  id: string;
  orgId: string;
  host: string;
  label: string;
  sealed: SealedSecret;
  createdBy: string;
}

/** C1's functions of 0143 as a port, with their rules: the state works once, the key is taken once. */
export class FakeStore implements WoocommerceConnectStore {
  flows = new Map<string, Flow>();
  accounts: Account[] = [];
  live = new Set<string>();
  now = Date.now();
  calls: string[] = [];
  failOn: string | null = null;

  allow(orgId: string, userId: string, sessionId: string) {
    this.live.add(`${orgId}|${userId}|${sessionId}`);
  }
  revoke(orgId: string, userId: string, sessionId: string) {
    this.live.delete(`${orgId}|${userId}|${sessionId}`);
  }
  private allowed(f: Flow) {
    return this.live.has(`${f.orgId}|${f.userId}|${f.sessionId}`);
  }
  private enter(name: string) {
    this.calls.push(name);
    if (this.failOn === name) throw new Error(`database ${name} failed`);
  }
  private liveAccount(orgId: string, host: string) {
    return this.accounts.some((a) => a.orgId === orgId && a.host === host);
  }

  begin: WoocommerceConnectStore["begin"] = (orgId, f) => {
    this.enter("begin");
    // The SQL refuses a lifetime over ten minutes.
    if (f.ttlSeconds > 600) throw new Error("woocommerce_begin_connect: invalid argument");
    if (!this.live.has(`${orgId}|${f.userId}|${f.sessionId}`))
      return Promise.resolve("not_allowed");
    if (this.liveAccount(orgId, f.host)) return Promise.resolve("connector_exists");
    this.flows.set(f.stateHash, {
      orgId,
      userId: f.userId,
      sessionId: f.sessionId,
      host: f.host,
      expiresAt: this.now + f.ttlSeconds * 1000,
      consumed: false,
      pending: null,
    });
    return Promise.resolve("begun");
  };
  find: WoocommerceConnectStore["find"] = (stateHash) => {
    this.enter("find");
    const f = this.flows.get(stateHash);
    if (f === undefined || f.expiresAt <= this.now) return Promise.resolve(null);
    if (f.consumed && f.pending === null) return Promise.resolve(null);
    return Promise.resolve({
      orgId: f.orgId,
      host: f.host,
      stage: f.consumed ? "return" : "callback",
    });
  };
  storePending: WoocommerceConnectStore["storePending"] = (orgId, { stateHash, sealed }) => {
    this.enter("storePending");
    const f = this.flows.get(stateHash);
    if (f === undefined || f.consumed || f.expiresAt <= this.now)
      return Promise.resolve("flow_invalid");
    // A statement that raises rolls everything back: check first, then change.
    if (orgId !== f.orgId) throw new Error("the key is not for the org of the flow");
    f.consumed = true;
    f.pending = sealed;
    return Promise.resolve("stored");
  };
  takePending: WoocommerceConnectStore["takePending"] = (orgId, stateHash) => {
    this.enter("takePending");
    const f = this.flows.get(stateHash);
    if (f === undefined || !f.consumed) return Promise.resolve({ outcome: "flow_invalid" });
    if (f.expiresAt <= this.now) {
      this.flows.delete(stateHash);
      return Promise.resolve({ outcome: "flow_invalid" });
    }
    if (orgId !== f.orgId) throw new Error("the session is not in the org of the flow");
    const sealed = f.pending;
    f.pending = null;
    if (sealed === null) return Promise.resolve({ outcome: "flow_invalid" });
    if (!this.allowed(f)) {
      this.flows.delete(stateHash);
      return Promise.resolve({ outcome: "not_allowed" });
    }
    return Promise.resolve({ outcome: "take", host: f.host, sealed });
  };
  complete: WoocommerceConnectStore["complete"] = (orgId, input) => {
    this.enter("complete");
    const f = this.flows.get(input.stateHash);
    if (f === undefined || !f.consumed || f.pending !== null || f.expiresAt <= this.now - 60_000)
      return Promise.resolve("flow_invalid");
    if (orgId !== f.orgId) throw new Error("the account is not for the org of the flow");
    this.flows.delete(input.stateHash);
    if (!this.allowed(f)) return Promise.resolve("not_allowed");
    // connector_accounts_label (0059): 1 to 80 characters.
    if (input.label.length < 1 || input.label.length > 80) throw new Error("label check");
    if (this.liveAccount(f.orgId, f.host)) return Promise.resolve("connector_exists");
    this.accounts.push({
      id: input.accountId,
      orgId: f.orgId,
      host: f.host,
      label: input.label,
      sealed: input.sealed,
      createdBy: f.userId,
    });
    return Promise.resolve("connected");
  };
  abort: WoocommerceConnectStore["abort"] = (stateHash) => {
    this.enter("abort");
    return Promise.resolve(this.flows.delete(stateHash));
  };
}
