// REAL POSTGRES and a fake psql: `receipt-keys.sh resign` (ADR-018a §2.7, migration 0118). It queues
// the re-signing of receipts that only a revoked key signed, by calling `queue_receipt_resign(BATCH)`
// in a READ COMMITTED transaction of its own until a call returns fewer than BATCH. What is proved:
// bad input is refused before the database is touched, a run with nothing to do queues nothing in
// one batch, `revoke` points at this step, each batch is its own transaction, the stop rule, and a
// non-numeric answer stops the run. The function itself is tested in packages/db (receipt-resign).
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createHash, generateKeyPairSync } from "node:crypto";
import { join, resolve } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type FreshPostgres, describePg, freshPostgres } from "../../packages/db/test/pg.js";

const pgx0 = { current: undefined as FreshPostgres | undefined };
const ownerUrl = () => {
  const u = pgx0.current?.adminPool.options.connectionString;
  if (u === undefined) throw new Error("no database");
  return u;
};
const rows = async <R extends pg.QueryResultRow>(text: string, params: unknown[] = []) =>
  (await pgx0.current?.adminPool.query<R>(text, params))?.rows ?? [];
const script = resolve(import.meta.dirname, "../ops/receipt-keys.sh");
const run = (args: string[], env: Record<string, string | undefined> = {}) => {
  const r = spawnSync("bash", [script, ...args], {
    encoding: "utf8",
    env: { ...process.env, MIGRATION_DATABASE_URL: ownerUrl(), ...env },
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
};
const newKey = () => {
  const { publicKey } = generateKeyPairSync("ed25519");
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x ?? "", "base64url");
  const h = createHash("sha256").update(raw).digest("hex").slice(0, 8);
  return { hex: raw.toString("hex"), kid: `lr-202612-${h}` };
};

describePg("receipt-keys.sh resign (real PostgreSQL)", () => {
  beforeAll(async () => {
    pgx0.current = await freshPostgres();
  }, 180_000);
  afterAll(async () => {
    await pgx0.current?.close();
  });

  it("refuses bad input before it touches the database", () => {
    const bad: [string, string[], RegExp][] = [
      ["a zero batch", ["resign", "0"], /BATCH must/],
      ["a batch over 10000", ["resign", "10001"], /BATCH must/],
      ["a word as the batch", ["resign", "many"], /BATCH must/],
      ["a signed batch", ["resign", "-5"], /BATCH must/],
      ["two arguments", ["resign", "5", "6"], /Usage:/],
      ["--yes", ["resign", "--yes"], /Usage:/],
    ];
    for (const [name, args, message] of bad) {
      const r = run(args);
      expect(r.code, name).toBe(2);
      expect(r.out, name).toMatch(message);
    }
  });

  it("resign with nothing to re-sign queues nothing, in one batch, and a later run is the same", async () => {
    const jobs = async () =>
      Number(
        (
          await rows<{ n: string }>("select count(*) as n from jobs where kind = 'receipt_resign'")
        )[0]?.n,
      );
    const before = await jobs();
    for (const args of [["resign"], ["resign", "1"], ["resign", "10000"]]) {
      const r = run(args);
      expect(r.code, r.out).toBe(0);
      expect(r.out).toContain("resign: batch 1 queued 0");
      expect(r.out).toContain("resign: done. 0 job(s) queued in 1 batch(es).");
      expect(r.out).toMatch(/target: .*:\d+\//);
    }
    expect(await jobs()).toBe(before);
    // a revoke points at the next step
    const k = newKey();
    expect(run(["add", k.kid, k.hex, "https://api.resign.example"]).code).toBe(0);
    const rv = run(["revoke", k.kid, "other", "--yes"]);
    expect(rv.code, rv.out).toBe(0);
    expect(rv.out).toContain("receipt-keys.sh resign");
  });
});

// No database: a fake psql answers the batches of `resign` from a list, so the stop rule (a call that
// returns fewer than BATCH ends the run), the transaction of each call, a failing psql and the two
// checks around the loop are checked on their own. Answer "FAIL" makes that call exit 3 with an error.
describe("receipt-keys.sh resign (fake psql)", () => {
  const dir = mkdtempSync(join(tmpdir(), "rk-resign-"));
  const files = {
    answers: join(dir, "answers.txt"),
    seen: join(dir, "seen.sql"),
    counter: join(dir, "n"),
    nokey: join(dir, "nokey.txt"),
    review: join(dir, "review.txt"),
  };
  writeFileSync(
    join(dir, "psql"),
    `#!/usr/bin/env bash
in=$(cat)
printf '%s\\n-----\\n' "$in" >> ${JSON.stringify(files.seen)}
case $in in
  *"SELECT DISTINCT k.issuer"*) cat ${JSON.stringify(files.nokey)}; exit 0 ;;
  *"SELECT c.action_id"*) cat ${JSON.stringify(files.review)}; exit 0 ;;
esac
n=$(cat ${JSON.stringify(files.counter)} 2>/dev/null || echo 0)
n=$((n + 1)); echo $n > ${JSON.stringify(files.counter)}
a=$(sed -n "\${n}p" ${JSON.stringify(files.answers)})
if [[ $a == FAIL ]]; then echo 'ERROR: canceling statement due to lock timeout' >&2; exit 3; fi
echo "$a"
`,
  );
  chmodSync(join(dir, "psql"), 0o755);
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const go = (
    list: (number | string)[],
    args: string[],
    extra: { nokey?: string; review?: string } = {},
  ) => {
    writeFileSync(files.answers, `${list.join("\n")}\n`);
    writeFileSync(files.counter, "0");
    writeFileSync(files.seen, "");
    writeFileSync(files.nokey, extra.nokey ?? "");
    writeFileSync(files.review, extra.review ?? "");
    const r = spawnSync("bash", [script, "resign", ...args], {
      encoding: "utf8",
      env: {
        PATH: `${dir}:${process.env.PATH ?? ""}`,
        MIGRATION_DATABASE_URL: "postgres://u:pw@localhost/main",
      },
    });
    return {
      code: r.status,
      out: `${r.stdout}${r.stderr}`,
      sql: readFileSync(files.seen, "utf8"),
    };
  };
  const batches = (sql: string) => sql.split("queue_receipt_resign").length - 1;

  it("calls again while a batch is full and stops at the first one that is not", () => {
    const r = go([5, 5, 5, 2], ["5"]);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("resign: done. 17 job(s) queued in 4 batch(es).");
    expect(batches(r.sql)).toBe(4);
  });

  it("stops after one call when the first batch is not full, and also on 0", () => {
    const a = go([3], ["5"]);
    expect(a.out).toContain("resign: done. 3 job(s) queued in 1 batch(es).");
    const b = go([5, 0], ["5"]);
    expect(b.out).toContain("resign: done. 5 job(s) queued in 2 batch(es).");
  });

  it("each batch is its own READ COMMITTED transaction with the batch size as a variable", () => {
    const r = go([2], []);
    expect(r.code, r.out).toBe(0);
    expect(r.sql).toContain("BEGIN ISOLATION LEVEL READ COMMITTED;");
    expect(r.sql).toContain("queue_receipt_resign(:'batch'::integer)");
    expect(r.sql).toContain("COMMIT;");
    expect(r.sql.match(/BEGIN /g)?.length).toBe(1);
  });

  it("an answer that is not a number stops the run with an error and no total", () => {
    const r = go(["oops"], ["5"]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("unexpected answer");
    expect(r.out).not.toContain("resign: done.");
  });

  it("a psql failure after a good batch stops the run: the error is shown, the exit is not 0, no total", () => {
    const r = go([5, "FAIL"], ["5"]);
    expect(r.code).toBe(3);
    expect(r.out).toContain("resign: batch 1 queued 5");
    expect(r.out).toContain("lock timeout");
    expect(r.out).not.toContain("resign: done.");
    expect(batches(r.sql)).toBe(2);
  });

  it("refuses, before any batch, while an issuer has no active key, and names it", () => {
    const r = go([5], ["5"], { nokey: "https://api.one.example\nhttps://api.two.example\n" });
    expect(r.code).toBe(1);
    expect(r.out).toContain("https://api.one.example");
    expect(r.out).toContain("https://api.two.example");
    expect(r.out).not.toContain("resign: done.");
    expect(batches(r.sql)).toBe(0);
  });

  it("lists the actions for manual review after the total, and nothing when there are none", () => {
    const id = "11111111-1111-4111-8111-111111111111";
    const r = go([1], ["5"], { review: `${id}\n` });
    expect(r.code, r.out).toBe(0);
    expect(r.out).toMatch(/resign: done\.[\s\S]*manual review needed[\s\S]*11111111-1111/);
    expect(go([1], ["5"]).out).not.toContain("manual review");
  });
});
