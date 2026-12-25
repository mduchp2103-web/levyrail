// The forms of `evidence/<check>.json` in the shared pack vectors (ADR-034 §4.2, #2426). The verifiers
// check that file's name, size and hash and never what it says, so the form is pinned here.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ActionReceiptV1 } from "../../contracts/src/api/receipt.js";
import { canonicalBytes, type JsonValue } from "../src/index.js";
import { openPack } from "../src/pack/zip.js";

interface Read {
  readonly check: string;
  readonly result: string;
  readonly code: string | null;
  readonly checked_at: string;
  readonly evidence: Record<string, unknown>;
  readonly withheld: readonly string[];
}
const { cases } = JSON.parse(
  readFileSync(
    new URL("../../../tests/contract/fixtures/evidence-packs/packs.json", import.meta.url),
    "utf8",
  ),
) as { cases: { name: string; pack: string }[] };

/** The JSON files of the pack named `valid: <name>`, each held to its JCS bytes. */
function filesOf(name: string): Record<string, unknown> {
  const found = cases.find((c) => c.name === `valid: ${name}`);
  const pack = openPack(new Uint8Array(Buffer.from(found?.pack ?? "", "base64")));
  if (typeof pack === "string") throw new Error(pack);
  const files: Record<string, unknown> = {};
  for (const path of pack.names.filter((n) => /^(receipt|evidence\/.+)\.json$/.test(n))) {
    const bytes = pack.read(path, 1_000_000);
    if (!(bytes instanceof Uint8Array)) throw new Error(path);
    files[path] = JSON.parse(Buffer.from(bytes).toString("utf8"));
    expect(Buffer.from(canonicalBytes(files[path] as JsonValue)).equals(bytes), path).toBe(true);
  }
  return files;
}
const verification = (name: string) =>
  filesOf(`a verification's evidence, ${name}`)["evidence/connector_read.json"];

describe("evidence/<check>.json in the shared packs", () => {
  it("an action's: the receipt's own results, an object for one and an array for two", () => {
    const files = filesOf("an action's evidence, a check read once and one read twice");
    const receipt = files["receipt.json"] as { verification: { results: unknown[] } };
    const [page, first, second] = receipt.verification.results;
    expect(files["evidence/public_url.json"]).toEqual(page);
    expect(files["evidence/rest_readback.json"]).toEqual([first, second]);
    const results = ActionReceiptV1.shape.verification.shape.results;
    expect(results.parse(receipt.verification.results)).toEqual(receipt.verification.results);
  });

  it("a verification's read that did not pass: the judge's six fields, the others only named", () => {
    const read = verification("one read that did not pass") as Read;
    expect(Object.keys(read).sort()).toEqual(["check", "checked_at", "code", "evidence", "result", "withheld"]); // prettier-ignore
    expect(read).toMatchObject({ check: "connector_read", result: "fail", code: "amount" });
    expect(Object.keys(read.evidence).sort()).toEqual(["error", "failed", "fetched_at", "matched_by", "provider", "verdict"]); // prettier-ignore
    expect(read.withheld).toEqual(["amount_minor", "created_at", "currency", "object_id", "object_status"]); // prettier-ignore
    expect(JSON.stringify(read)).not.toContain("987654"); // the amount at the source
  });

  it("a verification's read that passed: all of it, and nothing withheld", () => {
    const read = verification("one read that passed") as Read;
    expect(read).toMatchObject({ result: "pass", code: null, withheld: [] });
    expect(read.evidence).toMatchObject({ object_id: "re_1", object_status: "succeeded", amount_minor: "1200" }); // prettier-ignore
  });

  it("a verification's two reads: an array, the oldest first", () => {
    const reads = verification("two reads, the oldest first") as Read[];
    expect(reads.map((r) => [r.result, r.code])).toEqual([
      ["unknown", "pending"],
      ["pass", null],
    ]);
    expect([...reads.map((r) => r.checked_at)].sort()).toEqual(reads.map((r) => r.checked_at));
    expect(reads[0]?.withheld).toContain("amount_minor");
  });
});
