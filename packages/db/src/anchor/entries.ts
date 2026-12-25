import { sql, type SQL } from "drizzle-orm";
import { ANCHOR_TEST_CHAINS } from "@levyrail/contracts/api";
import type { Db } from "../db.js";

/** One chain's record of a batch, as a reader is told of it (ADR-023 §4.1). */
export interface AnchorChainRecord {
  readonly chain: string;
  readonly tx: string | null;
  readonly status: "pending" | "anchored" | "unknown";
  readonly block: string | null;
  readonly block_time: string | null;
}
/** The day's RFC 3161 timestamp (ADR-035 §3.4). */
export interface AnchorStamp {
  readonly status: "pending" | "stamped" | "failed";
  readonly gen_time: string | null;
  readonly tsa: string | null;
  readonly token_sha256: string | null;
}
interface Place {
  readonly kid: string;
  readonly period: string;
  readonly tree_size: number;
  readonly leaf_index: number;
  readonly salt: string;
  readonly path: readonly string[];
  readonly root: string;
  readonly chains: readonly AnchorChainRecord[];
  /** Absent while the authority is off. */
  readonly timestamp?: AnchorStamp;
}
/** One signature's entry, in the schema of its kind (ADR-023 §4.1): the same keys but its labels. */
export type AnchorEntry =
  | ({ readonly schema: "levyrail.receipt_anchor.v1"; readonly receipt_version: number } & Place)
  | ({ readonly schema: "levyrail.verification_anchor.v1" } & Place)
  | ({
      readonly schema: "levyrail.confirmation_anchor.v1";
      readonly confirmation_id: string;
    } & Place);

/**
 * Whose entries. An answer never has an entry without its signature (ADR-023 §4.1), and the API serves one
 * signature of a verification, so a route names its key (`verificationSignature`), or null when there is none.
 * A pack says that it is one: its `receipt.jws` holds every signature.
 */
export type AnchorsOf =
  | { readonly kind: "action"; readonly receiptId: string }
  | { readonly kind: "verification"; readonly receiptId: string; readonly servedKid: string | null }
  | { readonly kind: "verification"; readonly receiptId: string; readonly forPack: true };
/** The entries of a receipt of the session's org, and the days that they are in. */
export interface StoredAnchors {
  /** Those of the receipt's own signatures, in their order (ADR-018 §4). */
  readonly receipt: readonly AnchorEntry[];
  /** Those of its confirmations' signatures, by confirmation id, then as signed. */
  readonly confirmations: readonly Extract<AnchorEntry, { readonly confirmation_id: string }>[];
  /**
   * Each day once, oldest first: its root's 32 bytes, once stamped the token's DER, and whether a main
   * network holds it finally, which is when a page may say "anchored".
   */
  readonly days: readonly {
    readonly period: string;
    readonly root: Uint8Array;
    readonly token: Uint8Array | null;
    readonly mainnet: boolean;
  }[];
}

const TEST_CHAINS: readonly string[] = ANCHOR_TEST_CHAINS;
type Row = Record<string, unknown>;
const hex = (v: unknown): string => Buffer.from(v as Uint8Array).toString("hex");
/** RFC 3339 UTC with milliseconds, as every time of a receipt (ADR-018 §2). */
const time = (v: unknown): string | null =>
  typeof v === "string" ? new Date(v).toISOString() : null;

/**
 * The anchor entries of a receipt's signatures and of its confirmations' (ADR-023 §4.1). None is no error:
 * a signature waits for its day's batch, and a batch with no chain's record gives none. `tx` is a `withOrg` of the receipt's org, best a snapshot; whoever
 * serves the entries has checked who may read the receipt, and leaves them out of a public answer that shows
 * no signature (ADR-037 §4).
 */
export async function anchorEntries(tx: Db, of: AnchorsOf): Promise<StoredAnchors> {
  const read = async (q: SQL): Promise<Row[]> =>
    ((await tx.execute<Row>(q)) as { rows: Row[] }).rows;
  const id = sql`${of.receiptId}::uuid`;
  const own =
    of.kind === "action"
      ? sql`select l.batch_id, l.leaf_index, l.salt, l.path, s.kid, s.receipt_version as version, null as confirmation
              from receipt_anchor_leaves l join receipt_signatures s on s.id = l.signature_id
             where l.action_id = ${id} and l.org_id = app_current_org_id()
             order by s.receipt_version desc, s.signed_at, s.kid`
      : sql`select l.batch_id, l.leaf_index, l.salt, l.path, s.kid, null as version, null as confirmation
              from verification_anchor_leaves l join verification_signatures s on s.id = l.verification_signature_id
             where l.verification_id = ${id} and l.org_id = app_current_org_id()
               and ${"forPack" in of ? sql`true` : sql`s.kid = ${of.servedKid}`}
             order by s.signed_at, s.kid`;
  const receipt = of.kind === "action" ? sql`c.action_id` : sql`c.verification_id`;
  const mine = await read(own);
  const theirs = await read(sql`
    select l.batch_id, l.leaf_index, l.salt, l.path, s.kid, null as version, c.id as confirmation
      from receipt_confirmations c
      join confirmation_anchor_leaves l on l.confirmation_id = c.id
      join confirmation_signatures s on s.id = l.confirmation_signature_id
     where ${receipt} = ${id} and c.org_id = app_current_org_id()
     order by c.id, s.signed_at, s.kid`);
  const batches = [...new Set([...mine, ...theirs].map((r) => r["batch_id"] as string))];
  if (batches.length === 0) return { receipt: [], confirmations: [], days: [] };
  const days = await read(
    sql`select * from anchor_records(${`{${batches.join(",")}}`}::uuid[]) order by period`,
  );
  const dayOf = new Map(days.map((d) => [d["batch_id"], d]));
  const inBatch = (r: Row): boolean => dayOf.has(r["batch_id"]);
  const place = (r: Row): Place => {
    const d = dayOf.get(r["batch_id"]);
    if (d === undefined) throw new Error("anchor_records: no such batch");
    const stamp = d["stamp"] as AnchorStamp | null;
    return {
      kid: r["kid"] as string,
      period: d["period"] as string,
      tree_size: d["tree_size"] as number,
      leaf_index: r["leaf_index"] as number,
      salt: hex(r["salt"]),
      path: hex(r["path"]).match(/.{64}/g) ?? [],
      root: hex(d["root"]),
      chains: (d["chains"] as AnchorChainRecord[]).map((c) => ({ ...c, block_time: time(c.block_time) })), // prettier-ignore
      ...(stamp === null ? {} : { timestamp: { ...stamp, gen_time: time(stamp.gen_time) } }),
    };
  };
  return {
    receipt: mine.filter(inBatch).map((r) =>
      of.kind === "action"
        ? { schema: "levyrail.receipt_anchor.v1", receipt_version: r["version"] as number, ...place(r) } // prettier-ignore
        : { schema: "levyrail.verification_anchor.v1", ...place(r) },
    ),
    confirmations: theirs.filter(inBatch).map((r) => ({
      schema: "levyrail.confirmation_anchor.v1",
      confirmation_id: r["confirmation"] as string,
      ...place(r),
    })),
    days: days.map((d) => ({
      period: d["period"] as string,
      root: d["root"] as Uint8Array,
      token: d["token"] as Uint8Array | null,
      mainnet: (d["chains"] as AnchorChainRecord[]).some((c) => c.status === "anchored" && !TEST_CHAINS.includes(c.chain)), // prettier-ignore
    })),
  };
}
