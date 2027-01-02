// Two tenants with a verified, signed, public action each, and the means to put its signature in a
// day's batch. Batches, leaves and chain events are written as the tables' owner: the worker's own
// writing of them is tested in packages/db and apps/worker. Shared by the tests of `anchors` on the
// public and on the private receipt (ADR-023 §4.1).
import { randomBytes, randomUUID } from "node:crypto";
import { createApiKey, setReceiptPublication, withOrg } from "@levyrail/db";
import { delegatedTenant } from "../../../packages/db/test/delegated-fixtures.js";
import type { FreshPostgres } from "../../../packages/db/test/pg.js";
import { createApp } from "../src/index.js";
import { PEPPER } from "./actions-harness.js";
import { verifiedAction } from "./verified-action.js";

export const ISS = "https://api.receipt-anchors.example";
export const KID = "lr-202612-02d449a3";
export const BASE = "eip155:8453";
export const TX = `0x${"ab".repeat(32)}`;
const hex = (b: Buffer) => b.toString("hex");

export async function receiptAnchorsWorld(pgx: FreshPostgres) {
  const logged: unknown[][] = [];
  const logger = { error: (...a: unknown[]) => void logged.push(a) };
  const appWith = (db: typeof pgx.app) =>
    createApp({ db, apiKey: { pepper: PEPPER }, receiptIssuer: ISS, logger });
  const app = appWith(pgx.app);
  const key = [KID, Buffer.alloc(32, 0x11), ISS];
  await pgx.adminPool.query("select add_receipt_signing_key($1, $2, $3)", key);

  const raw = async (
    f: (q: (text: string, v?: unknown[]) => Promise<unknown>) => Promise<void>,
  ) => {
    const c = await pgx.adminPool.connect();
    try {
      await c.query("set session_replication_role = replica");
      await f((text, v) => c.query(text, v));
    } finally {
      await c.query("reset session_replication_role");
      c.release();
    }
  };
  let day = 0;

  const world = async (name: string) => {
    const t = await delegatedTenant(pgx, name, 1_000_000n);
    const action = await verifiedAction(pgx, app, t, KID);
    const reader = await createApiKey(pgx.admin, t.org, ["receipts:read"], { pepper: PEPPER, userId: t.user }); // prettier-ignore
    const published = await withOrg(pgx.app, t.org, (tx) =>
      setReceiptPublication(tx, { actionId: action, userId: t.user, public: true }),
    );
    return { ...t, action, key: reader.key, publicId: published.publicId ?? "" };
  };
  type World = Awaited<ReturnType<typeof world>>;

  /** One more signature of the action, of `version`, by the same key. */
  const signAgain = (w: World, version: number) =>
    raw(async (q) => {
      await q(
        `insert into receipt_signatures (id, org_id, action_id, receipt_version, kid, payload,
           payload_sha256, signature, basis_event_seq, basis_report_count, signed_at)
         select gen_random_uuid(), org_id, action_id, $2, kid, payload, payload_sha256, $3,
                basis_event_seq, basis_report_count, signed_at + interval '1 second'
           from receipt_signatures where action_id = $1 and receipt_version = 1`,
        [w.action, version, randomBytes(64)],
      );
    });

  /** The signature of `version` in a new batch with one chain's `pending` event; what was stored. */
  const batch = async (w: World, version = 1) => {
    day += 1;
    const [id, job] = [randomUUID(), randomUUID()];
    const [salt, path, root] = [randomBytes(32), randomBytes(128), randomBytes(32)];
    const period = new Date(Date.UTC(2100, 0, day)).toISOString().slice(0, 10);
    await raw(async (q) => {
      await q(
        "insert into receipt_anchor_jobs (id, kind, status, run_after) values ($1, 'anchor_build', 'done', now())",
        [job],
      );
      await q(
        `insert into receipt_anchor_batches (id, period, cut_at, tree_size, root, build_job_id)
         values ($1, $2, $3, 16, $4, $5)`,
        [id, period, new Date(Date.UTC(2100, 0, 1 + day)), root, job],
      );
      await q(
        `insert into receipt_anchor_leaves (id, org_id, signature_id, action_id, batch_id, leaf_index, leaf_hash, salt, path)
         select gen_random_uuid(), org_id, id, action_id, $2, $3, $4, $5, $6
           from receipt_signatures where action_id = $1 and receipt_version = $7`,
        [w.action, id, day % 16, randomBytes(32), salt, path, version],
      );
      await q(
        `insert into receipt_anchor_events (id, batch_id, chain, seq, state, made_by)
         values (gen_random_uuid(), $1, $2, 1, 'pending', 'worker')`,
        [id, BASE],
      );
    });
    const entry = {
      schema: "levyrail.receipt_anchor.v1",
      receipt_version: version,
      kid: KID,
      period,
      tree_size: 16,
      leaf_index: day % 16,
      salt: hex(salt),
      path: hex(path).match(/.{64}/g),
      root: hex(root),
      chains: [{ chain: BASE, tx: null, status: "pending", block: null, block_time: null }],
    };
    return { id, entry };
  };
  /** The batch is final on the chain. */
  const anchored = (batchId: string) =>
    raw(async (q) => {
      const attempt = randomUUID();
      await q(
        `insert into receipt_anchor_attempts (id, batch_id, chain, attempt, from_address, raw_tx, tx_id, nonce, made_by)
         values ($1, $2, $3, 1, $4, '\\x01', $5, 1, 'worker')`,
        [attempt, batchId, BASE, `0x${"a".repeat(40)}`, TX],
      );
      await q(
        `insert into receipt_anchor_events (id, batch_id, chain, seq, state, attempt_id, evidence, made_by)
         values (gen_random_uuid(), $1, $2, 2, 'anchored', $3, $4, 'worker')`,
        [batchId, BASE, attempt, { block: 46_000_000, block_time: "2100-01-01T00:16:04Z", read_at: "2100-01-01T00:20:00Z" }], // prettier-ignore
      );
    });
  const ON_CHAIN = [{ chain: BASE, tx: TX, status: "anchored", block: "46000000", block_time: "2100-01-01T00:16:04.000Z" }]; // prettier-ignore

  return { app, appWith, logged, raw, world, signAgain, batch, anchored, ON_CHAIN };
}
