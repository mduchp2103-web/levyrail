// api-spec §4.1b item 13 names the values each later connector spec added to the closed lists of
// the connector_read evidence (Webflow and Search Console, F1b). The F1c values (failed `title`,
// errors `reported_missing` and `scope_missing`) are in the receipt contract, so the spec names
// them too, and only values the contract accepts.
import { readFileSync } from "node:fs";
import { ActionReceiptV1 } from "../../packages/contracts/src/api/receipt.js";
import { describe, expect, it } from "vitest";

const spec = readFileSync(new URL("../../docs/api-spec-v1.md", import.meta.url), "utf8");
const start = spec.indexOf("A **connector** action");
const item = spec.slice(start, spec.indexOf("14. **Times are UTC**", start));

const evidenceSchema = (): Record<string, readonly string[]> => {
  const results = ActionReceiptV1.toJSONSchema({ io: "input", unrepresentable: "any" });
  const found: Record<string, { enum?: string[] }>[] = [];
  const walk = (v: unknown): void => {
    if (typeof v !== "object" || v === null) return;
    const o = v as Record<string, unknown>;
    const props = o["properties"] as Record<string, { enum?: string[] }> | undefined;
    if (props?.["properties_checked"] !== undefined) found.push(props);
    for (const x of Object.values(o)) walk(x);
  };
  walk(results);
  const p = found[0] ?? {};
  const opts = (k: string) => {
    const s = p[k] as { enum?: string[]; anyOf?: { enum?: string[] }[] } | undefined;
    return s?.enum ?? s?.anyOf?.flatMap((a) => a.enum ?? []) ?? [];
  };
  return { failed: opts("failed"), error: opts("error") };
};

describe("api-spec §4.1b item 13 and the F1c values of the connector read", () => {
  const F1C = { failed: ["title"], error: ["reported_missing", "scope_missing"] } as const;

  it("the contract accepts them", () => {
    const s = evidenceSchema();
    for (const [key, values] of Object.entries(F1C))
      for (const v of values) expect(s[key], `${key} ${v}`).toContain(v);
  });

  it("the spec names each of them in the connector paragraph", () => {
    expect(start).toBeGreaterThan(0);
    for (const v of [...F1C.failed, ...F1C.error]) expect(item, v).toContain(`\`${v}\``);
  });
});
