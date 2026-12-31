// R9-7, S21-6: every action a workflow uses is named by a full commit SHA. A tag can be moved to
// other code after it was reviewed, and one of these jobs builds the packages that are published.
import { readFileSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";

const DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../../.github/workflows");
const files = readdirSync(DIR).filter((f) => /\.ya?ml$/.test(f));

/** Every `uses` of a parsed workflow, of a step or of a job (a reusable workflow). */
const usesOf = (node: unknown): string[] =>
  Array.isArray(node)
    ? node.flatMap(usesOf)
    : typeof node === "object" && node !== null
      ? Object.entries(node).flatMap(([k, v]) =>
          k === "uses" && typeof v === "string" ? [v] : usesOf(v),
        )
      : [];

describe("the actions of the workflows", () => {
  it.each(files)("%s names each by a full commit SHA", (file) => {
    const uses = usesOf(parse(readFileSync(resolve(DIR, file), "utf8")));
    expect(uses.length).toBeGreaterThan(0);
    expect(uses.filter((u) => !/^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/.test(u))).toEqual([]);
  });

  it("one action has one SHA in all of them", () => {
    const shas = new Map<string, Set<string>>();
    for (const file of files)
      for (const u of usesOf(parse(readFileSync(resolve(DIR, file), "utf8")))) {
        const [name = "", sha = ""] = u.split("@");
        shas.set(name, (shas.get(name) ?? new Set()).add(sha));
      }
    expect([...shas].filter(([, s]) => s.size > 1).map(([name]) => name)).toEqual([]);
  });
});
