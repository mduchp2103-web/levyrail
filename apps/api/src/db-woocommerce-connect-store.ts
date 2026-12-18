// The flow store of the WooCommerce connect (spec docs/connectors/woocommerce.md §5) over the
// functions of migration 0143. `begin`, `storePending`, `takePending` and `complete` run in the
// org of the flow (`withOrg`; the functions refuse any other org). `find` and `abort` have no org
// context: the state, already matched to the browser's cookie by the route, is the credential.
// An answer the port has no word for is a database error, never a guess (the route: 303).
import { sql } from "drizzle-orm";
import { type Db, withOrg } from "@levyrail/db";
import type { WoocommerceConnectStore } from "./woocommerce-connect/flow.js";

const rows = async <T>(db: Db, query: ReturnType<typeof sql>): Promise<T[]> => {
  const result: unknown = await db.execute(query);
  return Array.isArray(result) ? (result as T[]) : (result as { rows: T[] }).rows;
};
const bytes = (v: Uint8Array): Buffer => Buffer.from(v.buffer, v.byteOffset, v.byteLength);
const unknown = (fn: string, outcome: unknown): never => {
  throw new Error(`${fn} answered ${String(outcome)}`);
};

export function dbWoocommerceConnectStore(db: Db): WoocommerceConnectStore {
  return {
    begin: async (orgId, flow) => {
      const [r] = await withOrg(db, orgId, (tx) =>
        rows<{ outcome: string }>(
          tx,
          sql`select woocommerce_begin_connect(${flow.userId}::uuid, ${flow.sessionId}::uuid,
                ${flow.stateHash}, ${flow.host}, make_interval(secs => ${flow.ttlSeconds})) as outcome`,
        ),
      );
      const o = r?.outcome;
      if (o === "begun" || o === "not_allowed" || o === "connector_exists") return o;
      return unknown("woocommerce_begin_connect", o);
    },
    find: async (stateHash) => {
      const [r] = await rows<{ org_id: string; host: string; stage: string }>(
        db,
        sql`select org_id, host, stage from woocommerce_find_connect(${stateHash})`,
      );
      if (r === undefined) return null;
      if (r.stage !== "callback" && r.stage !== "return") {
        return unknown("woocommerce_find_connect", r.stage);
      }
      return { orgId: r.org_id, host: r.host, stage: r.stage };
    },
    storePending: async (orgId, input) => {
      const [r] = await withOrg(db, orgId, (tx) =>
        rows<{ outcome: string }>(
          tx,
          sql`select woocommerce_store_pending(${input.stateHash}, ${orgId}::uuid,
                ${input.sealed.keyId}, ${bytes(input.sealed.nonce)}::bytea,
                ${bytes(input.sealed.ciphertext)}::bytea) as outcome`,
        ),
      );
      const o = r?.outcome;
      if (o === "stored" || o === "flow_invalid") return o;
      return unknown("woocommerce_store_pending", o);
    },
    takePending: async (orgId, stateHash) => {
      const [r] = await withOrg(db, orgId, (tx) =>
        rows<{
          outcome: string;
          host: string | null;
          key_id: string | null;
          nonce: Uint8Array | null;
          ciphertext: Uint8Array | null;
        }>(
          tx,
          sql`select outcome, host, key_id, nonce, ciphertext from woocommerce_take_pending(${stateHash})`,
        ),
      );
      if (r === undefined) return unknown("woocommerce_take_pending", "no row");
      if (r.outcome === "not_allowed" || r.outcome === "flow_invalid") {
        return { outcome: r.outcome };
      }
      if (
        r.outcome === "take" &&
        r.host !== null &&
        r.key_id !== null &&
        r.nonce !== null &&
        r.ciphertext !== null
      ) {
        return {
          outcome: "take",
          host: r.host,
          sealed: { keyId: r.key_id, nonce: r.nonce, ciphertext: r.ciphertext },
        };
      }
      return unknown("woocommerce_take_pending", `${r.outcome} with a missing column`);
    },
    complete: async (orgId, input) => {
      const [r] = await withOrg(db, orgId, (tx) =>
        rows<{ outcome: string }>(
          tx,
          sql`select woocommerce_complete_connect(${input.stateHash}, ${input.accountId}::uuid,
                ${orgId}::uuid, ${input.label}, ${input.sealed.keyId},
                ${bytes(input.sealed.nonce)}::bytea, ${bytes(input.sealed.ciphertext)}::bytea) as outcome`,
        ),
      );
      const o = r?.outcome;
      if (
        o === "connected" ||
        o === "not_allowed" ||
        o === "connector_exists" ||
        o === "flow_invalid"
      ) {
        return o;
      }
      return unknown("woocommerce_complete_connect", o);
    },
    abort: async (stateHash) => {
      const [r] = await rows<{ aborted: boolean }>(
        db,
        sql`select woocommerce_abort_connect(${stateHash}) as aborted`,
      );
      return r?.aborted === true;
    },
  };
}
