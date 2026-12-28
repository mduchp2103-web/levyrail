// The two-tenant world of the anchor leaf tests of both kinds (ADR-023 §2.1 amended): tenants A and
// B, each an org with its site, agent and keys (verification-fixtures), an action, and a person
// with a user row (for erase_account); one receipt signing key. Signatures are written on past days
// as the owner with triggers off for that insert only (signed_at is otherwise the time of the
// write). Shared by the tests of migrations 0179 and 0180.
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import { withOrg } from "../src/index.js";
import { action, workflow } from "./action-fixtures.js";
import type { FreshPostgres } from "./pg.js";
import { type Org, verificationWorld } from "./verification-fixtures.js";

const DAY = 86_400_000;

export type AnchorTenant = Org & { action: string; person: string };

export async function anchorLeafWorld(pgx: FreshPostgres, label: string) {
  const w = verificationWorld(pgx, label);
  const ten = {} as Record<"A" | "B", AnchorTenant>;
  let version = 0;
  let day = 0;
  const q = <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
    pgx.adminPool.query<T>(text, values);
  /** Runs `f` as the owner with triggers off (session_replication_role replica), then on again. */
  const raw = async (f: (c: pg.PoolClient) => Promise<unknown>) => {
    const c = await pgx.adminPool.connect();
    try {
      await c.query("set session_replication_role = replica");
      await f(c);
    } finally {
      await c.query("reset session_replication_role");
      c.release();
    }
  };
  const count = async (text: string, values: unknown[] = []) =>
    Number((await q<{ n: string }>(text, values)).rows[0]?.n);

  const [a, b] = await w.pair();
  for (const [k, t] of [
    ["A", a],
    ["B", b],
  ] as const) {
    const wf = await withOrg(pgx.app, t.org, (tx) => workflow(tx, t, "w"));
    const act = await withOrg(pgx.app, t.org, (tx) => action(tx, t, wf, `${label}-${k}`));
    const p = await q<{ id: string }>(
      `with p as (insert into people (id, email) values (gen_random_uuid(), $2) returning id)
       insert into users (id, org_id, display_name, person_id)
       select gen_random_uuid(), $1, 'owner', p.id from p returning person_id as id`,
      [t.org, `owner-${randomUUID()}@${k.toLowerCase()}.example`],
    );
    ten[k] = { ...t, action: act.id, person: p.rows[0]?.id ?? "" };
  }
  const { publicKey } = generateKeyPairSync("ed25519");
  const pub = Buffer.from(publicKey.export({ format: "jwk" }).x ?? "", "base64url");
  const kid = `lr-202612-${createHash("sha256").update(pub).digest("hex").slice(0, 8)}`;
  await q("select add_receipt_signing_key($1, $2, 'https://api.anchor.example')", [kid, pub]);
  const midnight =
    (await q<{ m: Date }>("select date_trunc('day', now(), 'UTC') as m")).rows[0]?.m ?? new Date(0);
  const at = (daysAgo: number) => new Date(midnight.getTime() - daysAgo * DAY + 3_600_000);

  /** A receipt signature of `k`'s action, signed `daysAgo` days before today at 01:00 UTC. */
  const signReceipt = async (
    k: "A" | "B",
    daysAgo: number,
    o: { payload?: Buffer; signature?: Buffer } = {},
  ) => {
    const id = randomUUID();
    version += 1;
    const payload = o.payload ?? Buffer.from(`{"n":${String(version)}}`);
    await raw((c) =>
      c.query(
        `insert into receipt_signatures (id, org_id, action_id, receipt_version, kid, payload,
           payload_sha256, signature, basis_event_seq, basis_report_count, signed_at)
         values ($1, $2, $3, $4, $5, $6, sha256($6), $7, 1, 0, $8)`,
        [id, ten[k].org, ten[k].action, version, kid, payload, o.signature ?? randomBytes(64), at(daysAgo)], // prettier-ignore
      ),
    );
    return id;
  };
  /** A verification of `k` (made with `key`, else the tenant's first key) and its signature. */
  const signVerification = async (
    k: "A" | "B",
    daysAgo: number,
    o: { key?: string; payload?: Buffer; signature?: Buffer } = {},
  ) => {
    const v = await w.create(ten[k], o.key === undefined ? {} : { key: o.key });
    const id = randomUUID();
    version += 1;
    const payload = o.payload ?? Buffer.from(`{"v":${String(version)}}`);
    await raw((c) =>
      c.query(
        `insert into verification_signatures (id, org_id, verification_id, kid, payload,
           payload_sha256, signature, signed_at)
         values ($1, $2, $3, $4, $5, sha256($5), $6, $7)`,
        [id, ten[k].org, v.id, kid, payload, o.signature ?? randomBytes(64), at(daysAgo)],
      ),
    );
    return { id, verification: v.id };
  };
  /** A batch written as the owner, cut at a midnight far ahead (after every signature). */
  const ownerBatch = async (treeSize = 16) => {
    day += 1;
    const job = await q<{ id: string }>(
      `insert into receipt_anchor_jobs (id, kind, status, run_after)
       values (gen_random_uuid(), 'anchor_build', 'done', now()) returning id`,
    );
    const r = await q<{ id: string }>(
      `insert into receipt_anchor_batches (id, period, cut_at, tree_size, root, build_job_id)
       values (gen_random_uuid(), $1, $2, $3, $4, $5) returning id`,
      [new Date(Date.UTC(2100, 0, day)).toISOString().slice(0, 10), new Date(Date.UTC(2100, 0, 1 + day)),
        treeSize, randomBytes(32), job.rows[0]?.id], // prettier-ignore
    );
    return r.rows[0]?.id ?? "";
  };
  /** A verification leaf written as the owner (random hash, salt and path of a 16-leaf tree). */
  const verificationLeaf = (
    v: { org: string; signature: string; verification: string; batch: string },
    o: { leafIndex?: number; path?: Buffer } = {},
  ) =>
    q(
      `insert into verification_anchor_leaves (id, org_id, verification_signature_id, verification_id,
         batch_id, leaf_index, leaf_hash, salt, path)
       values (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7, $8)`,
      [v.org, v.signature, v.verification, v.batch, o.leafIndex ?? 0, randomBytes(32),
        randomBytes(32), o.path ?? randomBytes(128)], // prettier-ignore
    );
  /** A receipt leaf written as the owner. */
  const receiptLeaf = (
    v: { org: string; signature: string; action: string; batch: string },
    leafIndex: number,
  ) =>
    q(
      `insert into receipt_anchor_leaves (id, org_id, signature_id, action_id, batch_id, leaf_index,
         leaf_hash, salt, path)
       values (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7, $8)`,
      [v.org, v.signature, v.action, v.batch, leafIndex, randomBytes(32), randomBytes(32), randomBytes(128)], // prettier-ignore
    );
  /** No batch, leaf, slot or signature of either kind (triggers off). */
  const clear = () =>
    raw(async (c) => {
      for (const t of [
        "receipt_anchor_events",
        "receipt_anchor_attempts",
        "anchor_leaf_slots",
        "verification_anchor_leaves",
        "receipt_anchor_leaves",
        "receipt_anchor_batches",
        "receipt_anchor_jobs",
        "receipt_signatures",
        "verification_signatures",
      ])
        await c.query(`delete from ${t}`);
    });
  /** Erases `k`'s account with erase_account, as the operator does; returns its counts. */
  const erase = async (k: "A" | "B") => {
    // The signatures above are written without a read: end the reads first (F16-1: one still open holds an erasure up).
    await raw((c) => c.query("update verification_jobs set status = 'done' where org_id = $1 and status = 'queued'", [ten[k].org])); // prettier-ignore
    await q("select lock_account($1::uuid, 'operator one', 'erasure request')", [ten[k].org]);
    const out = await q<{ class: string; rows: string }>(
      "select class, rows from erase_account($1::uuid, 'operator one', 'request', false)",
      [ten[k].person],
    );
    return Object.fromEntries(out.rows.map((x) => [x.class, Number(x.rows)]));
  };
  return {
    w,
    ten,
    kid,
    midnight,
    q,
    raw,
    count,
    signReceipt,
    signVerification,
    ownerBatch,
    verificationLeaf,
    receiptLeaf,
    clear,
    erase,
  };
}

export type AnchorLeafWorld = Awaited<ReturnType<typeof anchorLeafWorld>>;
