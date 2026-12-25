// Builds the node the way n8n loads a community node: CommonJS, one file per node and per
// credential, at the paths the `n8n` field of package.json names. The SDK is bundled in (it is ESM
// and not on npm yet); `n8n-workflow` is not: n8n provides its own copy at run time.
import { copyFile, mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(root, "dist");

export const ENTRIES: Record<string, string> = {
  "nodes/Levyrail/Levyrail.node": "src/nodes/Levyrail/Levyrail.node.ts",
  "nodes/LevyrailConnector/LevyrailConnector.node":
    "src/nodes/LevyrailConnector/LevyrailConnector.node.ts",
  "credentials/LevyrailApi.credentials": "src/credentials/LevyrailApi.credentials.ts",
};

export async function buildNode(outdir: string = out): Promise<void> {
  await rm(outdir, { recursive: true, force: true });
  await build({
    absWorkingDir: root,
    entryPoints: ENTRIES,
    outdir,
    bundle: true,
    format: "cjs",
    platform: "node",
    target: "node20",
    external: ["n8n-workflow"],
    legalComments: "inline",
    logLevel: "warning",
  });
  // n8n loads `icon: "file:levyrail.svg"` from the directory of the built file that names it; the
  // lint of `@n8n/node-cli` looks for it beside the source file, so each directory has its own copy
  for (const source of Object.values(ENTRIES))
    await copyFile(
      join(root, dirname(source), "levyrail.svg"),
      join(outdir, dirname(source).replace(/^src\//, ""), "levyrail.svg"),
    );
  // The package is `"type": "module"`; this marks the built files as CommonJS for Node and n8n.
  await mkdir(outdir, { recursive: true });
  await writeFile(join(outdir, "package.json"), `${JSON.stringify({ type: "commonjs" })}\n`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await buildNode();
