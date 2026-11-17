import { resolve } from "node:path";
import { loadCatalog } from "./catalog.js";
import { fetchSources, formatFetchRuns, formatHealth, sourceHealth } from "./fetch/run.js";
import { FsSnapshotStore } from "./fetch/store.js";
import { formatValidation, knowledgePaths, validateKnowledge } from "./validate.js";

const [command = "validate", ...args] = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const positional = args.filter(
  (a, i) => !a.startsWith("--") && !(args[i - 1]?.startsWith("--") ?? false),
);
const paths = knowledgePaths(resolve(positional[0] ?? "knowledge"));
const store = new FsSnapshotStore(
  resolve(process.env.LEVYRAIL_KNOWLEDGE_DATA ?? ".knowledge-data"),
);

function catalogSources() {
  const { catalog, issues } = loadCatalog(paths.sourcesDir, paths.domainsFile);
  if (issues.length > 0) throw new Error("Source catalog is invalid: run pnpm knowledge:validate");
  return [...catalog.sources.values()];
}

async function main(): Promise<number> {
  switch (command) {
    case "validate": {
      const result = validateKnowledge(paths);
      console.log(formatValidation(result));
      return result.issues.length > 0 ? 1 : 0;
    }
    case "fetch": {
      const jur = flag("jurisdiction");
      const id = flag("source");
      const sources = catalogSources().filter(
        (s) => (jur === undefined || s.jurisdiction === jur) && (id === undefined || s.id === id),
      );
      if (sources.length === 0) {
        console.error("No source matches the given --jurisdiction / --source");
        return 2;
      }
      console.log(formatFetchRuns(await fetchSources(sources, store)));
      return 0;
    }
    case "health": {
      const { output, failing } = formatHealth(
        await sourceHealth(catalogSources(), store, new Date()),
      );
      console.log(output);
      return failing ? 1 : 0;
    }
    default:
      console.error(`Unknown command: ${command} (validate | fetch | health)`);
      return 2;
  }
}

process.exitCode = await main();
