// REAL POSTGRES: the ops command of record_anchor_manual (round 2 finding F14-6, ADR-023 §5.3
// items 4 and 7, §6.1; migration 0129). The database cannot check that a replacement's tx_id is
// the Keccak-256 hash of its raw bytes, so the command computes the hash itself and accepts only a
// signed anchor record of the chain from the attempt's own address to itself: a transaction of
// another signer, another chain or another shape is refused before anything is written. Every
// input is checked by its form first. The anchor tables are global and hold no tenant data; two
// batches on two wallets show that one step never touches the other's rows.
import { randomBytes, randomUUID } from "node:crypto";
import {
  type BaseAnchorFields,
  baseTransactionHash,
  signBaseAnchor,
} from "@levyrail/connectors-verified/chain";
import { sql } from "drizzle-orm";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import { baseRecordData } from "../src/anchor-base.js";
import {
  ANCHOR_MANUAL_USAGE,
  ManualRefused,
  parseManualStep,
  runManualStep,
} from "../src/anchor-manual.js";

const BASE = "eip155:8453";
const BASE_T = "eip155:84532";
const SOLANA = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
/** A fresh wallet key: an address has at most one live attempt (0124), so each batch has its own. */
const newKey = () => Uint8Array.from(randomBytes(32));
const DATA = `0x4c524131${(20261220).toString(16).padStart(8, "0")}${(16).toString(16).padStart(8, "0")}${"cd".repeat(32)}`; // prettier-ignore
const fields = (
  network: string,
  nonce: bigint,
  fee = 9_000_000n,
  data = DATA,
): BaseAnchorFields => ({
  network,
  nonce,
  maxPriorityFeePerGas: 1_000_000n,
  maxFeePerGas: fee,
  gasLimit: 26_000n,
  data,
});
const U = randomUUID();

describe("the command's inputs are checked by their form, before any database", () => {
  it("each step's arguments", () => {
    expect(parseManualStep([])).toBe(ANCHOR_MANUAL_USAGE);
    expect(parseManualStep(["list", U, BASE])).toEqual({ kind: "list", batch: U, chain: BASE });
    expect(parseManualStep(["list", U, BASE, "x"])).toBe(ANCHOR_MANUAL_USAGE);
    expect(parseManualStep(["drop", U, BASE, "Ann", U])).toBe(ANCHOR_MANUAL_USAGE);
    expect(parseManualStep(["toString", U, BASE, "Ann", U])).toBe(ANCHOR_MANUAL_USAGE);
    expect(parseManualStep(["rebroadcast", "1", BASE, "Ann", U])).toMatch(/BATCH/);
    expect(parseManualStep(["rebroadcast", U, "base", "Ann", U])).toMatch(/CHAIN/);
    expect(parseManualStep(["rebroadcast", U, BASE, "Ann'; drop", U])).toMatch(/PERSON/);
    expect(parseManualStep(["rebroadcast", U, BASE, "Ann", "x"])).toMatch(/ATTEMPT/);
    expect(parseManualStep(["rebroadcast", U, SOLANA, "Ann", U])).toMatchObject({ action: "rebroadcast" }); // prettier-ignore
    expect(parseManualStep(["replace", U, SOLANA, "Ann", U, "0x02"])).toMatch(/Base step only/);
    expect(parseManualStep(["clear-key-alert", U, BASE, "Ann", "0xAB"])).toMatch(/FROM_ADDRESS/);
    expect(parseManualStep(["replace", U, BASE, "Ann", U])).toBe(ANCHOR_MANUAL_USAGE);
    expect(parseManualStep(["replace", U, BASE, "Ann", U, "02ab"])).toMatch(/RAW_TX/);
    expect(parseManualStep(["replace", U, BASE, "Ann", U, "0x02AB"])).toMatch(/RAW_TX/);
    expect(parseManualStep(["replace", U, BASE, "Ann", U, "0x02ab"])).toMatchObject({
      action: "replace",
      attempt: U,
      raw: "0x02ab",
    });
  });
});

describePg("record_anchor_manual through the ops command (real Postgres)", () => {
  let pgx: FreshPostgres;
  let day = 0;
  const q = <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
    pgx.adminPool.query<T>(text, values);
  const owner = { query: q };

  beforeAll(async () => {
    pgx = await freshPostgres();
  });
  afterAll(async () => {
    await pgx.close();
  });

  /** A batch with the worker's sent attempt of `key` on `chain`, nonce 0, recorded by the worker's own steps. */
  const sentBatch = async (chain: string, key = newKey()) => {
    day += 1;
    const cut = new Date(Date.UTC(2025, 0, 1 + day));
    const period = new Date(cut.getTime() - 86_400_000).toISOString().slice(0, 10);
    const root = Uint8Array.from(randomBytes(32));
    const data = baseRecordData({ period, treeSize: 16, root });
    const b =
      (
        await q<{ id: string }>(
          `with j as (insert into receipt_anchor_jobs (id, kind, status, run_after)
                    values (gen_random_uuid(), 'anchor_build', 'done', now()) returning id)
         insert into receipt_anchor_batches (id, period, cut_at, tree_size, root, build_job_id)
         select gen_random_uuid(), $1::date, $2, 16, $3, j.id from j returning id`,
          [period, cut, Buffer.from(root)],
        )
      ).rows[0]?.id ?? "";
    const token = randomUUID();
    const job =
      (
        await q<{ id: string }>(
          `insert into receipt_anchor_jobs (id, kind, batch_id, chain, status, run_after, lease_until, claim_token, claims)
         values (gen_random_uuid(), 'anchor_send', $1, $2, 'claimed', now(), now() + interval '10 minutes', $3, 1)
         returning id`,
          [b, chain, token],
        )
      ).rows[0]?.id ?? "";
    const signed = signBaseAnchor(fields(chain, 0n, 9_000_000n, data), key);
    const attempt =
      (
        await queryRows<{ id: string }>(
          pgx.worker,
          sql`select record_anchor_attempt(${job}::uuid, ${token}::uuid, ${signed.from},
              ${Buffer.from(signed.raw.slice(2), "hex")}, ${signed.hash}, ${"0"}::bigint,
              ${"0"}::bigint, ${null}, ${null}::bigint) as id`,
        )
      )[0]?.id ?? "";
    await queryRows(
      pgx.worker,
      sql`select record_anchor_state(${job}::uuid, ${token}::uuid, 'sent', null, ${attempt}::uuid,
            null, true, null, null)`,
    );
    return { b, attempt, from: signed.from, key, data };
  };
  const rows = async (b: string) =>
    (
      await q<{ made_by: string; tx_id: string; raw: string; nonce: string }>(
        "select made_by, tx_id, encode(raw_tx, 'hex') as raw, nonce::text as nonce from receipt_anchor_attempts where batch_id = $1 order by recorded_at, id",
        [b],
      )
    ).rows;
  const step = (args: string[]) => {
    const s = parseManualStep(args);
    if (typeof s === "string") throw new Error(s);
    return runManualStep(owner, s);
  };

  it("replace: the hash is computed here from the bytes; the replacement is recorded on the attempt's nonce", async () => {
    const a = await sentBatch(BASE);
    const other = await sentBatch(BASE);
    const raw = signBaseAnchor(fields(BASE, 0n, 12_000_000n, a.data), a.key).raw;
    const out = await step(["replace", a.b, BASE, "Ann Ops", a.attempt, raw]);
    expect(out).toContain(baseTransactionHash(raw));
    expect((await rows(a.b)).map((r) => [r.made_by, r.tx_id, `0x${r.raw}`, r.nonce])).toEqual([
      ["worker", expect.any(String), expect.any(String), "0"],
      ["Ann Ops", baseTransactionHash(raw), raw, "0"],
    ]);
    // The other wallet's batch is untouched.
    expect((await rows(other.b)).map((r) => r.made_by)).toEqual(["worker"]);
    expect(JSON.parse(await step(["list", a.b, BASE])) as unknown).toMatchObject({
      attempts: [{ made_by: "worker" }, { made_by: "Ann Ops", tx_id: baseTransactionHash(raw) }],
    });
  });

  it("replace: another signer, another chain or bytes that are not an anchor record are refused before anything is written", async () => {
    const a = await sentBatch(BASE);
    const refused = async (raw: string) => {
      await expect(step(["replace", a.b, BASE, "Ann Ops", a.attempt, raw])).rejects.toBeInstanceOf(ManualRefused); // prettier-ignore
      expect(await rows(a.b)).toHaveLength(1);
    };
    await refused(signBaseAnchor(fields(BASE, 0n, 12_000_000n, a.data), newKey()).raw);
    await refused(signBaseAnchor(fields(BASE_T, 0n, 12_000_000n, a.data), a.key).raw);
    // Another batch's record, signed by the right key on the right nonce.
    await refused(signBaseAnchor(fields(BASE, 0n, 12_000_000n, DATA), a.key).raw);
    // The batch's record on another nonce than the attempt's: it could land besides the original.
    await refused(signBaseAnchor(fields(BASE, 1n, 12_000_000n, a.data), a.key).raw);
    await refused(`0x02${"ab".repeat(60)}`);
    // An attempt of another batch.
    const b = await sentBatch(BASE);
    await expect(step(["replace", a.b, BASE, "Ann Ops", b.attempt, signBaseAnchor(fields(BASE, 0n, 12_000_000n, b.data), b.key).raw])).rejects.toBeInstanceOf(ManualRefused); // prettier-ignore
    expect(await rows(a.b)).toHaveLength(1);
    expect(await rows(b.b)).toHaveLength(1);
  });

  it("rebroadcast and replacement-sent reach the database's own checks", async () => {
    const a = await sentBatch(BASE);
    expect(await step(["rebroadcast", a.b, BASE, "Ann Ops", a.attempt])).toMatch(/^recorded rebroadcast/); // prettier-ignore
    const raw = signBaseAnchor(fields(BASE, 0n, 12_000_000n, a.data), a.key).raw;
    await step(["replace", a.b, BASE, "Ann Ops", a.attempt, raw]);
    const mine =
      (
        await q<{ id: string }>(
          "select id from receipt_anchor_attempts where batch_id = $1 and made_by = 'Ann Ops'",
          [a.b],
        )
      ).rows[0]?.id ?? "";
    expect(await step(["replacement-sent", a.b, BASE, "Ann Ops", mine])).toMatch(/^recorded replacement_sent/); // prettier-ignore
    // The database refuses what its rules refuse: no key alert is open for this address.
    await expect(step(["clear-key-alert", a.b, BASE, "Ann Ops", a.from])).rejects.toThrow(/no key alert/); // prettier-ignore
  });
});
