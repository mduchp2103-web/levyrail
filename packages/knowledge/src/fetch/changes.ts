import { diffLines } from "diff";
import type { SnapshotMeta } from "./store.js";

/** Text length changed by more than this share: probably a redesign, not a law change. */
export const STRUCTURE_CHANGE_RATIO = 0.6;
const EXCERPT_LINES = 20;
const EXCERPT_WIDTH = 200;

export interface ChangeEvent {
  source_id: string;
  previous: { fetched_at: string; text_sha256: string };
  current: { fetched_at: string; text_sha256: string };
  lines_added: number;
  lines_removed: number;
  diff_excerpt: string;
  structure_changed: boolean;
  detected_at: string;
}

const lineCount = (s: string) => (s === "" ? 0 : s.replace(/\n$/, "").split("\n").length);

/** Compares two text snapshots; undefined when the text hash is unchanged. */
export function detectChange(
  previous: SnapshotMeta,
  previousText: string,
  current: SnapshotMeta,
  currentText: string,
  detectedAt: Date,
): ChangeEvent | undefined {
  if (previous.text_sha256 === current.text_sha256) return undefined;
  let added = 0;
  let removed = 0;
  const excerpt: string[] = [];
  // Terminate both texts with a newline so an unchanged last line is not seen as edited.
  for (const part of diffLines(`${previousText}\n`, `${currentText}\n`)) {
    if (!part.added && !part.removed) continue;
    const n = lineCount(part.value);
    if (part.added) added += n;
    else removed += n;
    for (const line of part.value.replace(/\n$/, "").split("\n")) {
      if (excerpt.length < EXCERPT_LINES)
        excerpt.push(`${part.added ? "+" : "-"} ${line.slice(0, EXCERPT_WIDTH)}`);
    }
  }
  const before = previousText.length;
  const ratio = Math.abs(currentText.length - before) / Math.max(before, 1);
  return {
    source_id: current.source_id,
    previous: { fetched_at: previous.fetched_at, text_sha256: previous.text_sha256 },
    current: { fetched_at: current.fetched_at, text_sha256: current.text_sha256 },
    lines_added: added,
    lines_removed: removed,
    diff_excerpt: excerpt.join("\n"),
    structure_changed: ratio > STRUCTURE_CHANGE_RATIO,
    detected_at: detectedAt.toISOString(),
  };
}
