#!/usr/bin/env node
// Runs ESLint once per workspace package, one after another, then on the remaining root files.
// One process per package keeps each typed-lint program set small: a single `eslint .` over the
// whole workspace outgrew the CI heap (exit 134) once #77 and #102 landed. Same config, same rules.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";

const groups = ["apps", "packages", "tests"];
const targets = groups.flatMap((g) =>
  existsSync(g)
    ? readdirSync(g)
        .map((d) => join(g, d))
        .filter((p) => statSync(p).isDirectory())
        .sort()
    : [],
);
const eslint = join("node_modules", "eslint", "bin", "eslint.js");
const run = (args, label) => {
  const r = spawnSync(process.execPath, [eslint, ...args], { stdio: "inherit" });
  if (r.status !== 0) {
    process.stderr.write(`eslint failed in ${label}\n`);
    process.exit(r.status ?? 1);
  }
};
for (const t of targets) run([t], t);
// Root-level files (configs, scripts) without the package directories linted above.
run([".", ...groups.flatMap((g) => ["--ignore-pattern", `${g}/**`])], "repository root");
