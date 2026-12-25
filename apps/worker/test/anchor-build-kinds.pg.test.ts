// REAL POSTGRES: the worker's anchor build over leaves of both kinds (0167; ADR-023 §2.1 amended,
// §2.2, §6.1; C13's design note v2 §2 to §4). The job reads anchor_batch_input as levyrail_worker,
// builds one tree over receipt and verification leaves, and sends each leaf with its kind;
// record_anchor_batch rebuilds every leaf with that kind's header, so a stored batch is itself the
// check of the worker's tree. Each stored proof is then checked again with the SDK's RFC 9162 code.
// Tenants A and B (anchor-leaf-fixtures: an org, a site, an agent, keys and an action each).
import { type AnchorJob, type Db, claimAnchorJobs, queueAnchorBuild } from "@levyrail/db";
import { leafHash, rootFromInclusionPath } from "@levyrail/sdk";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import {
  type AnchorLeafWorld,
  anchorLeafWorld,
} from "../../../packages/db/test/anchor-leaf-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { type AnchorBuildDeps, runAnchorBuild } from "../src/anchor-build-job.js";

type Kind = "receipt" | "verification";
type Sent = { kind?: unknown; signature_id: string; leaf_index: number };

describePg("anchor build job over receipt and verification leaves (0167, real Postgres)", () => {
  let pgx: FreshPostgres;
  let x: AnchorLeafWorld;
  /** The leaf arrays the worker handed to record_anchor_batch, as they went over the wire. */
  const sent: Sent[][] = [];
  const dialect = new PgDialect();
  let db: Db;
  const lines: string[] = [];
  const deps: AnchorBuildDeps = {
    chains: ["eip155:8453"],
    dayBudgetMs: 5_000,
    log: (l) => lines.push(l),
  };

  const claimed = async (): Promise<AnchorJob> => {
    await queueAnchorBuild(pgx.worker);
    await x.raw((c) =>
      c.query(
        "update receipt_anchor_jobs set run_after = now() where kind = 'anchor_build' and status = 'queued'",
      ),
    );
    const [j] = await claimAnchorJobs(pgx.worker, 1, 600, ["anchor_build"]);
    if (j === undefined) throw new Error("fixture: no build job claimed");
    return j;
  };
  const build = async () => runAnchorBuild(db, deps, await claimed(), () => new Date());

  type Stored = {
    kind: Kind;
    signature_id: string;
    org_id: string;
    leaf_index: number;
    salt: Buffer;
    path: Buffer;
    leaf_hash: Buffer;
    jws: string;
    root: Buffer;
    tree_size: number;
    period: string;
  };
  /** Every stored leaf of both kinds with its JWS as the database rebuilds it, and its batch. */
  const stored = async () =>
    (
      await x.q<Stored>(
        `select 'receipt' as kind, l.signature_id::text as signature_id, l.org_id::text as org_id,
                l.leaf_index, l.salt, l.path, l.leaf_hash,
                anchor_jws(s.kid, s.payload, s.signature) as jws,
                b.root, b.tree_size, b.period::text as period
           from receipt_anchor_leaves l join receipt_signatures s on s.id = l.signature_id
           join receipt_anchor_batches b on b.id = l.batch_id
         union all
         select 'verification', l.verification_signature_id::text, l.org_id::text, l.leaf_index,
                l.salt, l.path, l.leaf_hash,
                anchor_verification_jws(s.kid, s.payload, s.signature),
                b.root, b.tree_size, b.period::text
           from verification_anchor_leaves l
           join verification_signatures s on s.id = l.verification_signature_id
           join receipt_anchor_batches b on b.id = l.batch_id
         order by leaf_index`,
      )
    ).rows;
  const batches = () => x.count("select count(*) as n from receipt_anchor_batches");
  /** Each stored leaf is SHA-256(0x00 ‖ salt ‖ JWS) and its path reaches the stored root. */
  const expectProofs = async (leaves: Stored[]) => {
    for (const l of leaves) {
      const h = await leafHash(Buffer.concat([l.salt, Buffer.from(l.jws, "ascii")]));
      expect(Buffer.from(h).equals(l.leaf_hash)).toBe(true);
      const path = Array.from({ length: l.path.length / 32 }, (_, k) =>
        l.path.subarray(k * 32, k * 32 + 32),
      );
      const root = await rootFromInclusionPath(h, l.leaf_index, l.tree_size, path);
      expect(root === null ? null : Buffer.from(root).equals(l.root)).toBe(true);
    }
  };
  const dayOf = (daysAgo: number) =>
    new Date(x.midnight.getTime() - daysAgo * 86_400_000).toISOString().slice(0, 10);

  beforeAll(async () => {
    pgx = await freshPostgres();
    x = await anchorLeafWorld(pgx, "WKind");
    const worker = pgx.worker;
    db = new Proxy(worker, {
      get(t, p, r) {
        if (p !== "execute") return Reflect.get(t, p, r) as unknown;
        return (q: SQL) => {
          if (dialect.sqlToQuery(q).sql.includes("record_anchor_batch(")) {
            const leaves = dialect
              .sqlToQuery(q)
              .params.find((v) => typeof v === "string" && v.startsWith("[{"));
            sent.push(JSON.parse(String(leaves)) as Sent[]);
          }
          return worker.execute(q);
        };
      },
    });
  });
  afterAll(async () => {
    await pgx.close();
  });
  beforeEach(async () => {
    sent.length = 0;
    lines.length = 0;
    await x.clear();
  });

  it("a day of receipt and verification signatures of two orgs: one batch, both kinds, every proof checks", async () => {
    const want = new Map<string, Kind>([
      [await x.signReceipt("A", 1), "receipt"],
      [await x.signReceipt("B", 1), "receipt"],
      [(await x.signVerification("A", 1)).id, "verification"],
      [(await x.signVerification("B", 1)).id, "verification"],
      [(await x.signVerification("B", 1)).id, "verification"],
    ]);
    expect(await build()).toBe("built");
    expect(await batches()).toBe(1);
    const got = await stored();
    expect(got).toHaveLength(5);
    // Each signature is stored once, as its own kind, under its own org; one tree, one root.
    expect(new Map(got.map((l) => [l.signature_id, l.kind]))).toEqual(want);
    expect(new Set(got.map((l) => l.org_id))).toEqual(new Set([x.ten.A.org, x.ten.B.org]));
    expect(new Set(got.map((l) => l.root.toString("hex"))).size).toBe(1);
    expect(new Set(got.map((l) => l.leaf_index)).size).toBe(5);
    expect(got.every((l) => l.period === dayOf(1) && l.tree_size === 16)).toBe(true);
    // The tree's order is the hash order over both kinds (what record_anchor_batch checks).
    const byIndex = got.map((l) => l.leaf_hash);
    expect([...byIndex].sort((a, b) => Buffer.compare(a, b))).toEqual(byIndex);
    await expectProofs(got);
    // A verification leaf hashes the verification header, never the receipt one.
    for (const l of got) {
      const typ = (
        JSON.parse(Buffer.from(l.jws.split(".")[0] ?? "", "base64url").toString()) as {
          typ: string;
        }
      ).typ;
      expect(typ).toBe(`levyrail-${l.kind}+jws`);
    }
    // Every leaf went over the wire with its own kind.
    expect(sent).toHaveLength(1);
    expect(sent[0]?.map((l) => [l.signature_id, l.kind])).toEqual(
      expect.arrayContaining([...want.entries()]),
    );
    expect(sent[0]).toHaveLength(5);
  });

  it("a day of verification signatures only builds", async () => {
    const a = await x.signVerification("A", 1);
    const b = await x.signVerification("B", 1);
    expect(await build()).toBe("built");
    expect(await batches()).toBe(1);
    const got = await stored();
    expect(got.map((l) => [l.signature_id, l.kind]).sort()).toEqual(
      [
        [a.id, "verification"],
        [b.id, "verification"],
      ].sort(),
    );
    await expectProofs(got);
    expect(sent.flat().every((l) => l.kind === "verification")).toBe(true);
  });

  it("a day of receipt signatures only builds as before, each leaf sent as a receipt", async () => {
    const a = await x.signReceipt("A", 1);
    const b = await x.signReceipt("B", 1);
    expect(await build()).toBe("built");
    const got = await stored();
    expect(got.map((l) => [l.signature_id, l.kind]).sort()).toEqual(
      [
        [a, "receipt"],
        [b, "receipt"],
      ].sort(),
    );
    await expectProofs(got);
    expect(sent.flat().map((l) => l.kind)).toEqual(["receipt", "receipt"]);
  });

  it("missed days of both kinds: one batch per day, oldest first, no leaf without its kind", async () => {
    await x.signVerification("A", 3);
    await x.signReceipt("B", 3);
    await x.signReceipt("A", 2);
    await x.signVerification("B", 1);
    expect(await build()).toBe("built");
    expect(await batches()).toBe(3);
    const got = await stored();
    expect(got.map((l) => [l.period, l.kind]).sort()).toEqual(
      [
        [dayOf(3), "receipt"],
        [dayOf(3), "verification"],
        [dayOf(2), "receipt"],
        [dayOf(1), "verification"],
      ].sort(),
    );
    await expectProofs(got);
    expect(sent).toHaveLength(3);
    for (const l of sent.flat()) expect(["receipt", "verification"]).toContain(l.kind);
    expect(lines.some((l) => l.startsWith("anchor_alert"))).toBe(false);
  });
});
