/**
 * The test shards of a sharded CI run (founder, #278 7466792519 item 1, 7/12/2026): a PR with the
 * label `core`, and every push to main, runs the WHOLE test suite (every package, tests/critical and
 * tests/adversarial included, on PostgreSQL 17) in parallel jobs, one runner and one PostgreSQL
 * each, so the wall time stays near that of the slowest shard instead of the sum.
 *
 * The named shards are the slowest packages (measured in CI run 47708583890, see the duration of
 * each package there); `rest` is everything else BY EXCLUSION, so a new package is tested in `rest`
 * without anyone editing this file, and a package is never tested twice or never.
 *
 *   node infra/ci/shards.ts names     -> the shard names, one per line
 *   node infra/ci/shards.ts args NAME -> the `pnpm -r` filter arguments of that shard
 */

/** Package directories of each named shard. Keep each shard to about five minutes alone. */
export const SHARDS: Readonly<Record<string, readonly string[]>> = {
  api: ["apps/api"],
  db: ["packages/db", "apps/migrate", "tests/adversarial"],
  worker: ["apps/worker", "packages/connectors"],
};

/**
 * Archived packages whose own suites no longer run in CI. A copy of ARCHIVED_TESTS in scope.ts
 * (this file is run by plain `node`, which does not resolve a `.js` import to a `.ts` file);
 * infra/test/ci-shards.test.ts fails when the two differ.
 */
export const ARCHIVED: readonly string[] = [
  "packages/core",
  "packages/knowledge",
  "packages/quote-service",
  "packages/taxid",
  "packages/fx",
  "packages/x402-middleware",
];

/** Everything not in a named shard, not archived (LEV-005, ADR-001 §11-§12) and not the root. */
export const REST = "rest";

export function shardNames(): string[] {
  return [...Object.keys(SHARDS), REST];
}

/** Arguments for `pnpm -r --if-present <args> test`: no spaces, no glob characters. */
export function shardArgs(name: string): string[] {
  const named = SHARDS[name];
  if (named !== undefined) return named.flatMap((d) => ["--filter", `./${d}`]);
  if (name !== REST) throw new Error(`no shard ${name}`);
  const excluded = [...Object.values(SHARDS).flat(), ...ARCHIVED].sort();
  // `!levyrail` is the root package of the workspace, which `pnpm -r` would include.
  return ["--filter", "!levyrail", ...excluded.flatMap((d) => ["--filter", `!./${d}`])];
}

if (process.argv[1] !== undefined && process.argv[1].endsWith("shards.ts")) {
  const [cmd, name] = process.argv.slice(2);
  if (cmd === "names") process.stdout.write(`${shardNames().join("\n")}\n`);
  else if (cmd === "args" && name !== undefined)
    process.stdout.write(`${shardArgs(name).join(" ")}\n`);
  else {
    process.stderr.write("usage: shards.ts names | args NAME\n");
    process.exit(2);
  }
}
