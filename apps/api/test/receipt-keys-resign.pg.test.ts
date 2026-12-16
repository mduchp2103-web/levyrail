// REAL POSTGRES, two tenants: `infra/ops/receipt-keys.sh resign` against actions really signed through the
// worker's writer (ADR-018a §2.7, migrations 0117, 0118). Tenant A's action is signed only by a key that
// is then revoked; tenant B's by a key of another issuer that stays active. `resign` queues one re-sign
// job for A's action and none for B's, and a second run queues none. The script's input handling and
// stop rule are tested in infra/test/receipt-keys-resign.pg.test.ts; the function in packages/db.
// (This file lives in apps/api only because it needs drizzle-orm for the db fixtures.)
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { resolve } from "node:path";
import { cmsDrafts, withOrg } from "@levyrail/db";
import { sql } from "drizzle-orm";
import type pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  action,
  authorize,
  move,
  queue,
  workflow,
} from "../../../packages/db/test/action-fixtures.js";
import { delegatedTenant } from "../../../packages/db/test/delegated-fixtures.js";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";

type Json = null | string | number | Json[] | { [k: string]: Json };
const jcs = (v: Json): string =>
  Array.isArray(v)
    ? `[${v.map(jcs).join(",")}]`
    : v !== null && typeof v === "object"
      ? `{${Object.keys(v)
          .sort()
          .map((k) => `${JSON.stringify(k)}:${jcs(v[k] ?? null)}`)
          .join(",")}}`
      : JSON.stringify(v);
const newKey = () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x ?? "", "base64url");
  const h = createHash("sha256").update(raw).digest("hex").slice(0, 8);
  return { hex: raw.toString("hex"), kid: `lr-202612-${h}`, priv: privateKey };
};
const script = resolve(import.meta.dirname, "../../../infra/ops/receipt-keys.sh");

describePg("receipt-keys.sh resign on signed actions (real PostgreSQL, two tenants)", () => {
  let pgx: FreshPostgres;
  const ownerUrl = () => {
    const u = pgx.adminPool.options.connectionString;
    if (u === undefined) throw new Error("no database");
    return u;
  };
  const run = (args: string[]) => {
    const r = spawnSync("bash", [script, ...args], {
      encoding: "utf8",
      env: { ...process.env, MIGRATION_DATABASE_URL: ownerUrl() },
    });
    return { code: r.status, out: `${r.stdout}${r.stderr}` };
  };
  const rows = async <R extends pg.QueryResultRow>(text: string, params: unknown[] = []) =>
    (await pgx.adminPool.query<R>(text, params)).rows;
  beforeAll(async () => {
    pgx = await freshPostgres();
  }, 180_000);
  afterAll(async () => {
    await pgx.close();
  });

  it("queues one re-sign job for the action only a revoked key signed, in its own tenant, and a second run queues none", async () => {
    const ISS_A = "https://api.resign-a.example";
    const ISS_B = "https://api.resign-b.example";
    const kA = newKey();
    const kB = newKey();
    expect(run(["add", kA.kid, kA.hex, ISS_A]).code).toBe(0);
    expect(run(["add", kB.kid, kB.hex, ISS_B]).code).toBe(0);
    const sign1 = async (k: "A" | "B", key: ReturnType<typeof newKey>, iss: string) => {
      const t = await delegatedTenant(pgx, `Rs${k}`, 100_000_000n);
      await pgx.admin
        .insert(cmsDrafts)
        .values({ orgId: t.org, siteId: t.site, postId: k === "A" ? "601" : "602" });
      const w = await withOrg(pgx.app, t.org, (tx) => workflow(tx, t, `w${k}`));
      const a = await withOrg(pgx.app, t.org, (tx) => action(tx, t, w, `s${k}`));
      await withOrg(pgx.app, t.org, (tx) => authorize(tx, t, a));
      await withOrg(pgx.app, t.org, (tx) => queue(tx, t, a));
      await withOrg(pgx.app, t.org, (tx) =>
        move(tx, t.org, a.id, "execution", "QUEUED", "DISPATCHING"),
      );
      await move(pgx.admin, t.org, a.id, "execution", "DISPATCHING", "SUCCEEDED");
      return { t, id: a.id, key, iss };
    };
    const A = await sign1("A", kA, ISS_A);
    const B = await sign1("B", kB, ISS_B);
    // claim_jobs is cross-org: one call claims both receipt_sign jobs.
    const claims = await withOrg(pgx.worker, A.t.org, (tx) =>
      queryRows<{ job_id: string; claim_token: string; action_id: string }>(
        tx,
        sql`select job_id, claim_token, action_id from claim_jobs(1000, clock_timestamp(), 600, array['receipt_sign'])`,
      ),
    );
    for (const x of [A, B]) {
      const c = claims.find((y) => y.action_id === x.id);
      if (c === undefined) throw new Error("no receipt_sign job was claimed");
      const [p] = await withOrg(pgx.worker, x.t.org, (tx) =>
        queryRows<{ p: Record<string, Json> }>(
          tx,
          sql`select receipt_sign_input(${c.job_id}::uuid, ${c.claim_token}::uuid) as p`,
        ),
      );
      const payload = Buffer.from(jcs({ ...(p?.p ?? {}), iss: x.iss, receipt_version: 1 }), "utf8");
      await withOrg(pgx.worker, x.t.org, (tx) =>
        tx.execute(
          sql`select record_receipt_signature(${c.job_id}::uuid, ${c.claim_token}::uuid, ${payload},
                ${createHash("sha256").update(payload).digest()}, ${x.key.kid},
                ${sign(null, payload, x.key.priv)}, clock_timestamp())`,
        ),
      );
    }
    const resignJobs = async (id: string) =>
      Number(
        (
          await rows<{ n: string }>(
            "select count(*) as n from jobs where kind = 'receipt_resign' and action_id = $1",
            [id],
          )
        )[0]?.n,
      );
    // Before any revocation there is nothing to re-sign.
    expect(run(["resign"]).out).toContain("resign: done. 0 job(s) queued in 1 batch(es).");
    expect(run(["revoke", kA.kid, "compromised", "--yes"]).code).toBe(0);
    // ADR-018a §2.7: no active key of issuer A, so nothing is queued and the issuer is named.
    const refused = run(["resign"]);
    expect(refused.code, refused.out).toBe(1);
    expect(refused.out).toContain(ISS_A);
    expect(refused.out).not.toContain(ISS_B);
    expect(refused.out).not.toContain("resign: done.");
    expect(await resignJobs(A.id)).toBe(0);
    // A new key of issuer A (the 24-hour wait is waived: every other key of it is revoked).
    const kA2 = newKey();
    expect(run(["add", kA2.kid, kA2.hex, ISS_A]).code).toBe(0);
    const first = run(["resign", "1"]);
    expect(first.code, first.out).toBe(0);
    // batch size 1: one job queued, then a call that queues none ends the run
    expect(first.out).toContain("resign: done. 1 job(s) queued in 2 batch(es).");
    expect(first.out).not.toContain("manual review");
    expect(await resignJobs(A.id)).toBe(1);
    expect(await resignJobs(B.id)).toBe(0);
    const again = run(["resign"]);
    expect(again.out).toContain("resign: done. 0 job(s) queued in 1 batch(es).");
    expect(await resignJobs(A.id)).toBe(1);
    // The job ends without a signature (drift): nothing is queued again, and A's action (not B's)
    // is listed for manual review.
    await pgx.adminPool.query(`begin;
      alter table jobs disable trigger user;
      update jobs set status = 'cancelled', lease_until = null, claim_token = null
       where action_id = '${A.id}' and kind = 'receipt_resign';
      alter table jobs enable trigger user;
      commit;`);
    const review = run(["resign"]);
    expect(review.code, review.out).toBe(0);
    expect(review.out).toContain("resign: done. 0 job(s) queued in 1 batch(es).");
    expect(review.out).toContain("manual review needed");
    expect(review.out).toContain(A.id);
    expect(review.out).not.toContain(B.id);
    expect(await resignJobs(A.id)).toBe(1);
  });
});
