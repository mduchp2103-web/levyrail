import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { REGISTRY_FILE, checkRegistry } from "./registry.js";

// `pnpm --filter @levyrail/assets assets:validate [file]`
const file = process.argv[2] ?? REGISTRY_FILE;
const { registry, issues } = checkRegistry(parse(readFileSync(file, "utf8")));
if (registry === undefined) {
  for (const i of issues) console.error(`✗ ${i.path}: ${i.message}`);
  process.exitCode = 1;
} else {
  const unverified = registry.assets.filter((a) => !a.verified).length;
  console.log(
    `✓ ${file}: version ${registry.version}, ${String(registry.assets.length)} assets, ${String(unverified)} unverified`,
  );
}
