// Issue #629 (found in the review of #625). drizzle's migrator applies a file only when its
// journal time (`when`) is later than the newest row it has recorded. A migration merged with a
// `when` earlier than the file before it is skipped in silence on every database that already ran
// that file; the migration job would stop the release half-way ("a migration file was skipped").
// This fails in CI instead: the journal's times rise strictly with the file numbers.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MIGRATIONS_FOLDER } from "../src/index.js";

interface Entry {
  idx: number;
  when: number;
  tag: string;
}
const journal = JSON.parse(
  readFileSync(join(MIGRATIONS_FOLDER, "meta", "_journal.json"), "utf8"),
) as { entries: Entry[] };

// 0023 was generated on a branch older than 0022 and both have run everywhere a database
// exists: the one known inversion. Nothing may be added here; a new file gets a new `when`.
const KNOWN_EARLIER_THAN_PREVIOUS = new Set(["0023_quote_event_null"]);

describe("the migration journal (packages/db/drizzle/meta/_journal.json)", () => {
  it("numbers its entries 0, 1, 2 … with tags that start with the same four-digit number", () => {
    expect(journal.entries.length).toBeGreaterThan(48);
    journal.entries.forEach((e, i) => {
      expect([e.tag, e.idx]).toEqual([e.tag, i]);
      expect(e.tag.slice(0, 5)).toBe(`${String(i).padStart(4, "0")}_`);
    });
  });

  it("has one SQL file per entry and no file without an entry", () => {
    const files = readdirSync(MIGRATIONS_FOLDER)
      .filter((f) => f.endsWith(".sql"))
      .map((f) => f.slice(0, -4))
      .sort();
    expect(files).toEqual(journal.entries.map((e) => e.tag).sort());
  });

  it("gives every entry a time later than every entry before it (0023 is the one known exception)", () => {
    const inversions: string[] = [];
    let newest = Number.NEGATIVE_INFINITY;
    for (const e of journal.entries) {
      expect(Number.isSafeInteger(e.when)).toBe(true);
      if (e.when <= newest) inversions.push(e.tag);
      newest = Math.max(newest, e.when);
    }
    expect(inversions).toEqual([...KNOWN_EARLIER_THAN_PREVIOUS]);
  });
});
