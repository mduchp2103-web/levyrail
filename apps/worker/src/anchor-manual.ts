// Round 2 finding F14-6 (ADR-023 §5.3 items 4 and 7, §6.1; docs/runbook/anchor-wallets.md §5, §8):
// the ops command a person runs for the steps of `record_anchor_manual` (migration 0129). It is a
// person's tool, never part of the worker: nothing imports it, and it runs as the tables' owner.
//
//   MIGRATION_DATABASE_URL=<owner url> pnpm --filter @levyrail/worker exec tsx src/anchor-manual.ts <step> ...
//
//   list BATCH CHAIN                                   the attempts and events of (batch, chain)
//   clear-key-alert BATCH CHAIN PERSON FROM_ADDRESS    Base: clear the key alert of an address
//   rebroadcast BATCH CHAIN PERSON ATTEMPT             the same recorded bytes went out again
//   replace BATCH CHAIN PERSON ATTEMPT RAW_TX          Base: record a replacement BEFORE sending it
//   replacement-sent BATCH CHAIN PERSON ATTEMPT        Base: the recorded replacement went out
//
// `replace` never takes a transaction hash: it computes it here, as Keccak-256 of RAW_TX, the one
// check the database cannot make (no Keccak in PostgreSQL, 0129). RAW_TX must be a signed anchor
// record of that chain from the attempt's own address to itself, as the worker sends it
// (`isBaseAnchorTransaction`); anything else (a transfer, a call, another signer or chain) is
// refused here, before the database is touched. The database checks the rest (the attempt is the
// batch's latest with an event, the person's name, a tx id used once). Put the owner URL in the
// environment with `read -rs MIGRATION_DATABASE_URL; export MIGRATION_DATABASE_URL`, never inline
// on the command line (shell history). The output holds public values only.
import { pathToFileURL } from "node:url";
import { baseTransactionHash, isBaseAnchorTransaction } from "@levyrail/connectors-verified/chain";
import pg from "pg";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ADDRESS = /^0x[0-9a-f]{40}$/;
const CHAIN = /^(eip155:[0-9]{1,10}|solana:[1-9A-HJ-NP-Za-km-z]{32})$/;
const PERSON = /^[A-Za-z0-9][A-Za-z0-9 ._@-]{0,199}$/;
const RAW = /^0x([0-9a-f]{2}){1,1024}$/;

export const ANCHOR_MANUAL_USAGE = [
  "Usage: anchor-manual list BATCH CHAIN",
  "       anchor-manual clear-key-alert BATCH CHAIN PERSON FROM_ADDRESS",
  "       anchor-manual rebroadcast BATCH CHAIN PERSON ATTEMPT",
  "       anchor-manual replace BATCH CHAIN PERSON ATTEMPT RAW_TX",
  "       anchor-manual replacement-sent BATCH CHAIN PERSON ATTEMPT",
  "  needs MIGRATION_DATABASE_URL (the owner of the database) in the environment",
].join("\n");

type Action = "clear_key_alert" | "rebroadcast" | "replace" | "replacement_sent";
const ACTIONS: Readonly<Record<string, Action>> = Object.freeze({
  "clear-key-alert": "clear_key_alert",
  rebroadcast: "rebroadcast",
  replace: "replace",
  "replacement-sent": "replacement_sent",
});

/** A step of `record_anchor_manual`, checked on this machine; or the reason it is refused. */
export type ManualStep =
  | { readonly kind: "list"; readonly batch: string; readonly chain: string }
  | {
      readonly kind: "step";
      readonly action: Action;
      readonly batch: string;
      readonly chain: string;
      readonly person: string;
      readonly attempt: string | null;
      readonly from: string | null;
      readonly raw: string | null;
    };

/** The step `args` name, with every input checked by its form; a message for the person otherwise. */
export const parseManualStep = (args: readonly string[]): ManualStep | string => {
  const [step, batch, chain, person, fourth, raw] = args;
  if (batch === undefined || chain === undefined) return ANCHOR_MANUAL_USAGE;
  if (!UUID.test(batch)) return "BATCH must be a batch id (a lower-case uuid).";
  if (!CHAIN.test(chain)) return "CHAIN must be a chain id like eip155:8453.";
  if (step === "list") return args.length === 3 ? { kind: "list", batch, chain } : ANCHOR_MANUAL_USAGE; // prettier-ignore
  const action = Object.hasOwn(ACTIONS, step ?? "") ? ACTIONS[step ?? ""] : undefined;
  if (action === undefined || person === undefined || fourth === undefined) return ANCHOR_MANUAL_USAGE; // prettier-ignore
  if (args.length !== (action === "replace" ? 6 : 5)) return ANCHOR_MANUAL_USAGE;
  if (!PERSON.test(person))
    return "PERSON must be a name of plain letters, digits, space, . _ @ - (at most 200).";
  if (action !== "rebroadcast" && !chain.startsWith("eip155:")) return `${String(step)} is a Base step only.`; // prettier-ignore
  if (action === "clear_key_alert") {
    if (!ADDRESS.test(fourth)) return "FROM_ADDRESS must be a lower-case 0x address.";
    return { kind: "step", action, batch, chain, person, attempt: null, from: fourth, raw: null };
  }
  if (!UUID.test(fourth)) return "ATTEMPT must be an attempt id (a lower-case uuid).";
  if (action === "replace" && (raw === undefined || !RAW.test(raw)))
    return "RAW_TX must be the signed transaction as lower-case 0x hex.";
  return { kind: "step", action, batch, chain, person, attempt: fourth, from: null, raw: action === "replace" ? (raw ?? null) : null }; // prettier-ignore
};

/** A query port: the owner's connection in use, or a test's. */
export interface Owner {
  query<R extends pg.QueryResultRow>(text: string, values?: unknown[]): Promise<pg.QueryResult<R>>;
}

/**
 * Runs `step` as the owner and returns what to print. A replacement is checked against the
 * attempt it replaces before anything is written: an anchor record of that chain from the
 * attempt's own address to itself, with the transaction hash computed here.
 */
export const runManualStep = async (db: Owner, step: ManualStep): Promise<string> => {
  if (step.kind === "list") {
    const attempts = await db.query<Record<string, unknown>>(
      `select a.id, a.from_address, a.nonce::text as nonce, a.tx_id, a.made_by, a.sent_at, a.fee_paid::text as fee_paid,
              public.anchor_attempt_final(a.id) as final
         from receipt_anchor_attempts a where a.batch_id = $1 and a.chain = $2 order by a.recorded_at, a.id`,
      [step.batch, step.chain],
    ); // prettier-ignore
    const events = await db.query<Record<string, unknown>>(
      `select seq, state, reason, from_address, attempt_id, made_by, recorded_at
         from receipt_anchor_events where batch_id = $1 and (chain = $2 or chain is null) order by seq`,
      [step.batch, step.chain],
    );
    return JSON.stringify({ attempts: attempts.rows, events: events.rows }, null, 2);
  }
  let txId: string | null = null;
  if (step.action === "replace") {
    const r = await db.query<{ from_address: string }>(
      "select from_address from receipt_anchor_attempts where id = $1 and batch_id = $2 and chain = $3",
      [step.attempt, step.batch, step.chain],
    );
    const from = r.rows[0]?.from_address;
    if (from === undefined)
      throw new ManualRefused("the attempt is not one of the batch and chain");
    if (step.raw === null || !isBaseAnchorTransaction(step.raw, step.chain, from))
      throw new ManualRefused(
        "RAW_TX is not a signed anchor record of this chain from the attempt's address to itself",
      );
    txId = baseTransactionHash(step.raw);
  }
  const r = await db.query<{ id: string | null }>(
    "select record_anchor_manual($1, $2, $3, $4, $5, $6, $7, $8)::text as id",
    [
      step.batch,
      step.chain,
      step.action,
      step.person,
      step.attempt,
      step.from,
      step.raw === null ? null : Buffer.from(step.raw.slice(2), "hex"),
      txId,
    ],
  );
  const id = r.rows[0]?.id ?? null;
  return txId === null ? `recorded ${step.action} (${String(id)})` : `recorded replace (${String(id)}), tx ${txId}: send these exact bytes, then run replacement-sent`; // prettier-ignore
};

/** A step refused on this machine, before anything is written. */
export class ManualRefused extends Error {
  override readonly name = "ManualRefused";
}

const main = async (): Promise<number> => {
  const step = parseManualStep(process.argv.slice(2));
  if (typeof step === "string") {
    process.stderr.write(`${step}\n`);
    return 2;
  }
  const url = process.env.MIGRATION_DATABASE_URL;
  if (url === undefined || url === "") {
    process.stderr.write("MIGRATION_DATABASE_URL (the owner of the database) is not set.\n");
    return 2;
  }
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    process.stdout.write(`${await runManualStep(client, step)}\n`);
    return 0;
  } catch (e) {
    process.stderr.write(`${e instanceof Error ? e.message : "refused"}\n`);
    return 1;
  } finally {
    await client.end();
  }
};

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
