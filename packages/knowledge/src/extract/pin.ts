import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { type SnapshotStore, sha256 } from "../fetch/store.js";
import type { KnowledgeDirs } from "./dirs.js";

export interface PinnedSnapshot {
  source: string;
  sha: string;
  /** Path relative to the knowledge root, e.g. snapshots/pl-vat-act/<sha>.txt */
  path: string;
  chars: number;
}

export const pinnedFile = (dirs: KnowledgeDirs, source: string, sha: string): string =>
  join(dirs.snapshotsDir, source, `${sha}.txt`);

/**
 * Copies the text of the latest snapshot of `source` into knowledge/snapshots/<source>/<sha>.txt,
 * so it can be committed and cited. A pinned file is never overwritten.
 */
export async function pinLatest(
  store: SnapshotStore,
  dirs: KnowledgeDirs,
  source: string,
): Promise<{ pinned: PinnedSnapshot; created: boolean }> {
  const latest = await store.latest(source);
  if (latest === undefined)
    throw new Error(`No snapshot of ${source} yet: run pnpm knowledge:fetch --source ${source}`);
  const text = await store.readText(latest);
  if (sha256(text) !== latest.text_sha256)
    throw new Error(`Stored text of ${source} does not match its hash`);
  const file = pinnedFile(dirs, source, latest.text_sha256);
  const created = !existsSync(file);
  if (created) {
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, text, { flag: "wx" });
  }
  return {
    pinned: {
      source,
      sha: latest.text_sha256,
      path: relative(dirs.root, file),
      chars: text.length,
    },
    created,
  };
}

/** All pinned snapshots of a source, oldest file name first. */
export function listPinned(dirs: KnowledgeDirs, source: string): PinnedSnapshot[] {
  const dir = join(dirs.snapshotsDir, source);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => /^[0-9a-f]{64}\.txt$/.test(f))
    .sort()
    .map((f) => {
      const file = join(dir, f);
      return {
        source,
        sha: f.slice(0, 64),
        path: relative(dirs.root, file),
        chars: readFileSync(file, "utf8").length,
      };
    });
}

/** Text of a pinned snapshot, or undefined when that (source, sha) is not pinned. */
export function readPinned(dirs: KnowledgeDirs, source: string, sha: string): string | undefined {
  if (!/^[0-9a-f]{64}$/.test(sha) || !/^[a-z0-9-]+$/.test(source)) return undefined;
  const file = pinnedFile(dirs, source, sha);
  return existsSync(file) ? readFileSync(file, "utf8") : undefined;
}
