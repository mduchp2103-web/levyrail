// REAL POSTGRES: migration 0167 (ADR-023 §2.1 amended, §2.3, §6.1; C13's design note v2 §2 to §5):
// the daily batch over receipt and verification leaves. The test plays the worker as
// receipt-anchor-batch-fns does: it reads anchor_batch_input, builds the RFC 9162 tree in TypeScript
// (salted leaves, dummy padding, sorted by hash) and hands it to record_anchor_batch, which rebuilds
// every leaf with its own kind's JWS header. Tenants A and B (anchor-leaf-fixtures).
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { withOrg } from "../src/index.js";
import { type AnchorLeafWorld, anchorLeafWorld } from "./anchor-leaf-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const BASE = "eip155:8453";
const sha = (...parts: Buffer[]) => createHash("sha256").update(Buffer.concat(parts)).digest();
const leafHash = (data: Buffer) => sha(Buffer.from([0]), data);
const node = (l: Buffer, r: Buffer) => sha(Buffer.from([1]), l, r);
const b64u = (b: Buffer) => b.toString("base64url");

type Kind = "receipt" | "verification";
type In = { cut_at: string; signature_id: string; jws: string; kind: Kind };
type Leaf = {
  kind?: unknown;
  signature_id: string;
  leaf_index: number;
  salt: string;
  path: string;
};
type Tree = { cut: string; size: number; root: Buffer; leaves: Leaf[] };

/** The worker's tree (ADR-023 §2.2); `kinds` false plays a worker built before the kinds. */
function buildTree(rows: In[], kinds = true): Tree {
  let size = 16;
  while (size < rows.length) size *= 2;
  const all: { row: In | null; salt: Buffer | null; hash: Buffer }[] = rows.map((r) => {
    const salt = randomBytes(32);
    return { row: r, salt, hash: leafHash(Buffer.concat([salt, Buffer.from(r.jws)])) };
  });
  while (all.length < size) all.push({ row: null, salt: null, hash: leafHash(randomBytes(32)) });
  all.sort((a, b) => Buffer.compare(a.hash, b.hash));
  const levels: Buffer[][] = [all.map((x) => x.hash)];
  while ((levels.at(-1) ?? []).length > 1) {
    const prev = levels.at(-1) ?? [];
    const next: Buffer[] = [];
    for (let i = 0; i < prev.length; i += 2) next.push(node(prev[i] as Buffer, prev[i + 1] as Buffer)); // prettier-ignore
    levels.push(next);
  }
  const leaves: Leaf[] = [];
  all.forEach((x, index) => {
    if (x.row === null || x.salt === null) return;
    const path: Buffer[] = [];
    let i = index;
    for (let l = 0; l < levels.length - 1; l += 1) {
      path.push((levels[l] as Buffer[])[i ^ 1] as Buffer);
      i >>= 1;
    }
    leaves.push({
      ...(kinds ? { kind: x.row.kind } : {}),
      signature_id: x.row.signature_id,
      leaf_index: index,
      salt: x.salt.toString("hex"),
      path: Buffer.concat(path).toString("hex"),
    });
  });
  return { cut: rows[0]?.cut_at ?? "", size, root: (levels.at(-1) as Buffer[])[0] as Buffer, leaves }; // prettier-ignore
}

/** The root a stored leaf's salt, JWS and path reach (RFC 9162 §2.1.3), in TypeScript. */
function rootOf(salt: Buffer, jws: string, index: number, path: Buffer): Buffer {
  let h = leafHash(Buffer.concat([salt, Buffer.from(jws)]));
  let i = index;
  for (let k = 0; k < path.length / 32; k += 1) {
    const sib = path.subarray(k * 32, k * 32 + 32);
    h = i % 2 === 0 ? node(h, sib) : node(sib, h);
    i >>= 1;
  }
  return h;
}

const sqlstate = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (err) {
    for (let e: unknown = err; e instanceof Error; e = e.cause) {
      const code = (e as { code?: unknown }).code;
      if (typeof code === "string") return code;
    }
    throw err;
  }
  throw new Error("the call succeeded");
};

describePg(
  "the kind-aware anchor batch: receipt and verification leaves (0167, real Postgres)",
  () => {
    let pgx: FreshPostgres;
    let x: AnchorLeafWorld;

    beforeAll(async () => {
      pgx = await freshPostgres();
      x = await anchorLeafWorld(pgx, "VKind");
    });
    afterAll(async () => {
      await pgx.close();
    });
    beforeEach(async () => {
      await x.clear();
    });

    const header = (typ: string) =>
      b64u(Buffer.from(`{"alg":"EdDSA","kid":"${x.kid}","typ":"${typ}"}`));
    const buildJob = async () => {
      const token = randomUUID();
      const r = await x.q<{ id: string }>(
        `insert into receipt_anchor_jobs (id, kind, status, run_after, lease_until, claim_token, claims)
       values (gen_random_uuid(), 'anchor_build', 'claimed', now(), now() + interval '10 minutes', $1, 1)
       returning id`,
        [token],
      );
      return { job: r.rows[0]?.id ?? "", token };
    };
    type J = { job: string; token: string };
    const input = (j: J) =>
      queryRows<In>(
        pgx.worker,
        sql`select cut_at::text as cut_at, signature_id, jws, kind from anchor_batch_input(${j.job}::uuid, ${j.token}::uuid)`,
      );
    const record = (j: J, t: Tree, leaves: unknown = t.leaves) =>
      queryRows<{ id: string }>(
        pgx.worker,
        sql`select record_anchor_batch(${j.job}::uuid, ${j.token}::uuid, ${t.cut}::timestamptz,
            ${t.size}::integer, ${t.root}, ${JSON.stringify(leaves)}::jsonb, ${`{${BASE}}`}::text[]) as id`,
      ).then((r) => r[0]?.id ?? "");
    const stored = () => x.count("select count(*) as n from receipt_anchor_batches");
    /** The JWS of a stored signature of either kind, as the database rebuilds it. */
    const jwsOf = async (kind: Kind, id: string) =>
      (
        await x.q<{ jws: string }>(
          kind === "receipt"
            ? "select anchor_jws(kid, payload, signature) as jws from receipt_signatures where id = $1"
            : "select anchor_verification_jws(kid, payload, signature) as jws from verification_signatures where id = $1",
          [id],
        )
      ).rows[0]?.jws ?? "";
    /** Every stored leaf of a batch, and whether its salt, JWS and path reach the batch's root. */
    const proofs = async (batch: string) => {
      const rows = (
      await x.q<{ kind: Kind; sig: string; org: string; idx: number; salt: Buffer; path: Buffer; root: Buffer }>(
        `select 'receipt' as kind, l.signature_id as sig, l.org_id as org, l.leaf_index as idx, l.salt, l.path, b.root
           from receipt_anchor_leaves l join receipt_anchor_batches b on b.id = l.batch_id where b.id = $1
         union all
         select 'verification', l.verification_signature_id, l.org_id, l.leaf_index, l.salt, l.path, b.root
           from verification_anchor_leaves l join receipt_anchor_batches b on b.id = l.batch_id where b.id = $1`,
        [batch],
      )
    ).rows; // prettier-ignore
      const out: { kind: Kind; sig: string; org: string; ok: boolean }[] = [];
      for (const r of rows)
      out.push({ kind: r.kind, sig: r.sig, org: r.org,
        ok: rootOf(r.salt, await jwsOf(r.kind, r.sig), r.idx, r.path).equals(r.root) }); // prettier-ignore
      return out;
    };

    it("grants: the worker alone calls the two public functions; the new helpers are nobody's; anchor_batch_input returns kind", async () => {
      const pub = ["anchor_batch_input(uuid, uuid)",
      "record_anchor_batch(uuid, uuid, timestamptz, integer, bytea, jsonb, text[])"]; // prettier-ignore
      const internal = ["anchor_verification_jws(text, bytea, bytea)", "anchor_eligible_leaves()",
      "anchor_next_cut()"]; // prettier-ignore
      const fns = await x.q<{ fn: string; role: string; ok: boolean }>(
        `select f as fn, r as role, has_function_privilege(r, f, 'EXECUTE') as ok from unnest($1::text[]) f,
         unnest(array['levyrail_app', 'levyrail_auth', 'levyrail_ops', 'levyrail_worker', 'public']) r`,
        [[...pub, ...internal]],
      );
      for (const r of fns.rows)
      expect([r.fn, r.role, r.ok]).toEqual([r.fn, r.role, r.role === "levyrail_worker" && pub.includes(r.fn)]); // prettier-ignore
      const defs = await x.q<{
        name: string;
        definer: boolean;
        config: string[] | null;
        out: string;
      }>(
        `select proname as name, prosecdef as definer, proconfig as config,
              pg_get_function_result(oid) as out from pg_proc where oid = any($1::regprocedure[])`,
        [[...pub, ...internal]],
      );
      expect(defs.rows.length).toBe(5);
      for (const d of defs.rows) {
        expect([d.name, d.definer]).toEqual([d.name, pub.some((p) => p.startsWith(`${d.name}(`))]);
        expect(d.config).toEqual(["search_path=pg_catalog, public, pg_temp"]);
      }
      expect(defs.rows.find((d) => d.name === "anchor_batch_input")?.out).toBe(
        "TABLE(cut_at timestamp with time zone, signature_id uuid, jws text, kind text)",
      );
      // By trying: the API role calls neither, in A's, B's or no context.
      const j = await buildJob();
      for (const ctx of [x.ten.A.org, x.ten.B.org, null]) {
        const run = (query: ReturnType<typeof sql>) =>
          ctx === null ? pgx.app.execute(query) : withOrg(pgx.app, ctx, (tx) => tx.execute(query));
        await expectDbError(run(sql`select * from anchor_batch_input(${j.job}::uuid, ${j.token}::uuid)`), /permission denied/); // prettier-ignore
        await expectDbError(
        run(sql`select record_anchor_batch(${j.job}::uuid, ${j.token}::uuid, now(), 16, '\\x00'::bytea, '[]'::jsonb, '{eip155:8453}'::text[])`),
        /permission denied/,
      ); // prettier-ignore
      }
    });

    it("the JWS of each kind has its own header: the same payload and signature under the two headers give two leaves", async () => {
      const payload = Buffer.from('{"same":"bytes"}');
      const signature = randomBytes(64);
      const v = await x.signVerification("A", 2, { payload, signature });
      const r = await x.signReceipt("A", 2, { payload, signature });
      const rows = await input(await buildJob());
      const byKind = Object.fromEntries(rows.map((y) => [y.kind, y]));
      expect([byKind.verification?.signature_id, byKind.receipt?.signature_id]).toEqual([v.id, r]);
      expect(byKind.verification?.jws).toBe(`${header("levyrail-verification+jws")}.${b64u(payload)}.${b64u(signature)}`); // prettier-ignore
      expect(byKind.receipt?.jws).toBe(`${header("levyrail-receipt+jws")}.${b64u(payload)}.${b64u(signature)}`); // prettier-ignore
      const salt = randomBytes(32);
      const leaves = rows.map((y) => leafHash(Buffer.concat([salt, Buffer.from(y.jws)])));
      expect((leaves[0] as Buffer).equals(leaves[1] as Buffer)).toBe(false);
    });

    it("a mixed day: both kinds of both tenants in one tree, ordered by (signed_at, id); every stored proof reaches the one root", async () => {
      const day2: string[] = [await x.signReceipt("A", 2), (await x.signVerification("A", 2)).id,
      (await x.signVerification("B", 2)).id, await x.signReceipt("B", 2)]; // prettier-ignore
      const day1 = (await x.signVerification("B", 1)).id;
      await x.signVerification("A", 0); // today: waits for tomorrow's cut
      const j = await buildJob();
      const rows = await input(j);
      expect(rows.map((r) => r.signature_id)).toEqual([...day2].sort()); // one signed_at: by id
      expect(rows.map((r) => r.kind).sort()).toEqual(["receipt", "receipt", "verification", "verification"]); // prettier-ignore
      const batch = await record(j, buildTree(rows));
      const p = await proofs(batch);
      expect(p.length).toBe(4);
      expect(p.every((y) => y.ok)).toBe(true);
      for (const y of p) expect(y.org).toBe(day2.indexOf(y.sig) < 2 ? x.ten.A.org : x.ten.B.org);
      // The database's own path check agrees, and each leaf took one slot of its kind.
      expect(await x.count(
      `select count(*) as n from verification_anchor_leaves l join receipt_anchor_batches b on b.id = l.batch_id
         join verification_signatures s on s.id = l.verification_signature_id
        where anchor_path_root(sha256('\\x00'::bytea || l.salt || convert_to(anchor_verification_jws(s.kid, s.payload, s.signature), 'UTF8')), l.leaf_index, l.path) = b.root`,
    )).toBe(2); // prettier-ignore
      const slots = await x.q<{ kind: string; n: number }>(
        "select kind, count(*)::int as n from anchor_leaf_slots where batch_id = $1 group by kind order by kind",
        [batch],
      );
      expect(slots.rows).toEqual([{ kind: "receipt", n: 2 }, { kind: "verification", n: 2 }]); // prettier-ignore
      // The next day holds B's verification of day 1 only; then nothing is due.
      const next = await input(j);
      expect(next.map((r) => [r.signature_id, r.kind])).toEqual([[day1, "verification"]]);
      await record(j, buildTree(next));
      expect(await input(j)).toEqual([]);
    });

    it("eligible verifications only: not a sandbox key's, not one already in a batch; a verification-only day is built", async () => {
      const sandboxKey = await x.w.key(x.ten.B, { agent: x.ten.B.agent });
      const sandboxed = (await x.signVerification("B", 2, { key: sandboxKey })).id;
      await x.raw((c) => c.query("update api_keys set sandbox = true where id = $1", [sandboxKey]));
      const a = (await x.signVerification("A", 2)).id;
      const j = await buildJob();
      const rows = await input(j);
      expect(rows.map((r) => r.signature_id)).toEqual([a]);
      // Handing the sandbox one in anyway, with its real JWS, is refused; nothing is stored.
      const forged = buildTree([...rows, { ...(rows[0] as In), signature_id: sandboxed,
      jws: await jwsOf("verification", sandboxed) }]); // prettier-ignore
      expect(await sqlstate(record(j, forged))).toBe("LRA07");
      expect(await stored()).toBe(0);
      const t = buildTree(rows);
      await record(j, t);
      expect(await x.count("select count(*) as n from verification_anchor_leaves")).toBe(1);
      // In a batch now: not eligible again, and not accepted again.
      expect(await input(j)).toEqual([]);
    });

    it("refused as anchor_batch_mismatch (LRA07), nothing stored: an old worker, a kind missing or mislabelled, another kind's header", async () => {
      const r = await x.signReceipt("A", 2);
      const v = (await x.signVerification("B", 2)).id;
      await x.signVerification("A", 2);
      const j = await buildJob();
      const rows = await input(j);
      const t = buildTree(rows);
      const set = (id: string, kind: unknown) =>
        t.leaves.map((l) => (l.signature_id === id ? { ...l, kind } : l));
      const drop = (id: string) =>
        t.leaves.map((l) =>
          l.signature_id === id
            ? { signature_id: l.signature_id, leaf_index: l.leaf_index, salt: l.salt, path: l.path }
            : l,
        );
      const old = buildTree(rows, false);
      const cases: [string, Tree, unknown][] = [
        // A worker built before the kinds: never a receipt-only day folded as complete (C4 point 2).
        ["no kind on any leaf (the old worker)", old, old.leaves],
        ["a verification without kind (read as a receipt)", t, drop(v)],
        ["a verification labelled receipt", t, set(v, "receipt")],
        ["a receipt labelled verification", t, set(r, "verification")],
        ["a kind that is not one yet", t, set(v, "confirmation")],
        ["a JSON null kind", t, set(v, null)],
        ["a kind that is not a string", t, set(v, 1)],
        ["a verification left out", t, t.leaves.filter((l) => l.signature_id !== v)],
        ["a receipt left out", t, t.leaves.filter((l) => l.signature_id !== r)],
      ];
      for (const [name, tree, leaves] of cases)
        expect([name, await sqlstate(record(j, tree, leaves))]).toEqual([name, "LRA07"]);
      // A leaf hashed over another kind's header: its path reaches the worker's root, but the
      // database rebuilds it with its own kind's header (C13 v2 §3).
      for (const [id, typ] of [
        [v, "levyrail-receipt+jws"],
        [r, "levyrail-verification+jws"],
      ] as const) {
        const wrong = buildTree(rows.map((y) => (y.signature_id === id ? { ...y, jws: y.jws.replace(/^[^.]+/, header(typ)) } : y))); // prettier-ignore
        expect([id, await sqlstate(record(j, wrong))]).toEqual([id, "LRA07"]);
      }
      expect(await stored()).toBe(0);
      expect(await x.count("select count(*) as n from anchor_leaf_slots")).toBe(0);
      await record(j, t);
      expect(await stored()).toBe(1);
    });

    it("an old worker on a receipt-only day still records it (a missing kind reads as receipt)", async () => {
      await x.signReceipt("A", 2);
      await x.signReceipt("B", 2);
      const j = await buildJob();
      const rows = await input(j);
      expect(rows.map((r) => r.kind)).toEqual(["receipt", "receipt"]);
      const batch = await record(j, buildTree(rows, false));
      expect((await proofs(batch)).map((p) => [p.kind, p.ok])).toEqual([["receipt", true], ["receipt", true]]); // prettier-ignore
      expect(await x.count("select count(*) as n from anchor_leaf_slots where kind = 'receipt'")).toBe(2); // prettier-ignore
    });

    it("the cap is over the union: more eligible signatures of both kinds than the cap is refused (LRA06)", async () => {
      await x.signReceipt("A", 2);
      await x.signVerification("B", 2);
      const j = await buildJob();
      const rows = await input(j);
      const c = await pgx.adminPool.connect();
      try {
        await c.query("begin");
        await c.query("create or replace function anchor_cap() returns integer language sql immutable set search_path = pg_catalog, public, pg_temp as $$ select 1 $$"); // prettier-ignore
        await c.query("set local role levyrail_worker");
        await c.query("savepoint s");
        expect(await sqlstate(c.query("select * from anchor_batch_input($1, $2)", [j.job, j.token]))).toBe("LRA06"); // prettier-ignore
        await c.query("rollback to savepoint s");
        const one = buildTree(rows.slice(0, 1));
        expect(await sqlstate(c.query("select record_anchor_batch($1, $2, $3, $4, $5, $6, $7)", [j.job, j.token, one.cut, one.size, one.root, JSON.stringify(one.leaves), `{${BASE}}`]))).toBe("LRA06"); // prettier-ignore
      } finally {
        await c.query("rollback");
        c.release();
      }
      expect((await input(j)).length).toBe(2);
    });

    // Last: A is erased for good.
    it("erasure of A: A is never re-leafed, its signature from before the erasure is not in a batch cut after it, and B's proofs still reach the same root", async () => {
      await x.signReceipt("A", 3);
      const aV = (await x.signVerification("A", 3)).id;
      const bR = await x.signReceipt("B", 3);
      const bV = (await x.signVerification("B", 3)).id;
      const j = await buildJob();
      const batch = await record(j, buildTree(await input(j)));
      const root = (await x.q<{ root: Buffer }>("select root from receipt_anchor_batches where id = $1", [batch])).rows[0]?.root; // prettier-ignore
      // Signed before the erasure, on a day whose batch is cut after it.
      const aLate = (await x.signVerification("A", 2)).id;
      const bLate = (await x.signVerification("B", 2)).id;

      const counts = await x.erase("A");
      expect([counts.verification_anchor_leaves_deleted, counts.receipt_anchor_leaves_deleted]).toEqual([1, 1]); // prettier-ignore
      expect(await x.count("select count(*) as n from verification_signatures where id = any($1::uuid[])", [[aV, aLate]])).toBe(2); // prettier-ignore

      // B's proofs still reach the same root.
      const p = await proofs(batch);
      expect(p.map((y) => y.sig).sort()).toEqual([bR, bV].sort());
      expect(p.every((y) => y.ok && y.org === x.ten.B.org)).toBe(true);
      expect((await x.q<{ root: Buffer }>("select root from receipt_anchor_batches where id = $1", [batch])).rows[0]?.root).toEqual(root); // prettier-ignore

      // The next batch: A's earlier verification (leafless now) and its later one are not in it, and
      // handing the later one in is refused.
      const next = await input(j);
      expect(next.map((r) => r.signature_id)).toEqual([bLate]);
      for (const id of [aLate, aV]) {
        const forged = buildTree([...next, { ...(next[0] as In), signature_id: id, jws: await jwsOf("verification", id) }]); // prettier-ignore
        expect([id, await sqlstate(record(j, forged))]).toEqual([id, "LRA07"]);
      }
      const second = await record(j, buildTree(next));
      expect((await proofs(second)).map((y) => [y.sig, y.ok])).toEqual([[bLate, true]]);
      expect(await input(j)).toEqual([]);
      expect(await x.count("select count(*) as n from verification_anchor_leaves where org_id = $1", [x.ten.A.org])).toBe(0); // prettier-ignore
    });
  },
);
