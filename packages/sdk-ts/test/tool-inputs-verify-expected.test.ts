// `verify` tells an agent which types can be checked, what `expected` holds for each and when to
// give `object_id` (spec §4.20). An agent in a chat cannot read our documentation, so without this
// its first call is a guess. The text is held to the API's own adapters.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { Adapter } from "../../actions-core/src/adapter.js";
import { DEFAULT_REGISTRY } from "../../../apps/api/src/routes/delegated.js";
import * as connectors from "../../connectors-verified/src/index.js";
import { TOOL_INPUTS } from "../src/index.js";

const { type, expected, object_id: objectId } = TOOL_INPUTS.verify.fields;
const UUID = "0b8c1a52-7d0e-4f6b-9a51-3c2d1e0f9a8b";
/**
 * The types the API's own registry can check: those with a `verify_only` rule. The route also refuses
 * providers with one account per site; none of them has such a rule today, and one that gains it fails here.
 */
const verifiable = Object.values(connectors as Record<string, unknown>)
  .filter((a): a is Adapter => typeof a === "object" && a !== null && "types" in a)
  .flatMap((a) => (Array.isArray(a.types) ? (a.types as string[]) : []))
  .map((t): [string, Adapter | { refused: string }] => [
    t,
    DEFAULT_REGISTRY.resolve(t, "delegated"),
  ])
  .filter((x): x is [string, Adapter] => "verify_only" in x[1]);

/** The example the text gives for a type, with its placeholders filled. */
const example = (name: string): Parameters<Adapter["prepare"]>[0] => {
  const from = `For ${name}: `;
  const line = expected.description.split(/(?=For [a-z_]+\.[a-z_]+: )/).find((l) => l.startsWith(from)); // prettier-ignore
  if (line === undefined) throw new Error(`no example for ${name}`);
  const json = line.slice(from.length, line.lastIndexOf("}") + 1);
  return JSON.parse(json.replaceAll("<uuid>", UUID).replaceAll("<shop>", "acme")) as Parameters<Adapter["prepare"]>[0]; // prettier-ignore
};

describe("what verify says of its fields", () => {
  it("names exactly the types the API can check", () => {
    const named = type.description.match(/[a-z_]+\.[a-z_]+(?=[,.])/g) ?? [];
    expect([...named].sort()).toEqual(verifiable.map(([t]) => t).sort());
  });

  it.each(verifiable)("%s: the API takes the example, and needs every field of it", (t, a) => {
    const payload = example(t);
    expect(a.prepare(payload).payload).toEqual(payload);
    for (const k of Object.keys(payload)) {
      const rest = Object.fromEntries(Object.entries(payload).filter(([name]) => name !== k));
      expect(() => a.prepare(rest), k).toThrow();
    }
  });

  it("a new Notion page may have a database as its parent", () => {
    const payload = { ...example("notion.create_page"), parent: { database_id: UUID } };
    expect(() => connectors.notionCreatePageAdapter.prepare(payload)).not.toThrow();
  });

  it.each(verifiable)("%s: object_id is asked for, or not, as the API's rule has it", (t, a) => {
    const [required = "", leaveOut = "", repeat = ""] = objectId.description.split(
      /Leave it out for|they are found by handle\./,
    );
    const rule = a.verify_only?.rule.kind;
    expect(required.includes(t)).toBe(rule === "from_caller");
    expect(leaveOut.includes(t)).toBe(rule === "by_key");
    expect(repeat.includes(t)).toBe(rule === "in_payload");
  });

  it("the amount of the example is the one it says in words", () => {
    const { amount } = example("shopify.refund_order") as { amount?: { amount_micros?: string } };
    expect(amount?.amount_micros).toBe("50000000");
    expect(expected.description).toContain("(50.00 USD)");
  });

  it("says which writes cannot be confirmed, so a landed one is not called a mismatch", () => {
    expect(expected.description).toContain("other kinds cannot be compared");
    expect(expected.description).toContain("an edit of one already live cannot be confirmed");
    expect(objectId.description).toContain("digits only");
  });

  it("the Python SDK's copy says the same", () => {
    const path = new URL("../../../sdks/python/src/levyrail/tools_verify.json", import.meta.url);
    const tools = JSON.parse(readFileSync(path, "utf8")) as {
      name: string;
      input_schema: { properties: Record<string, { description: string }> };
    }[];
    const copy = tools.find((x) => x.name === "verify")?.input_schema.properties;
    for (const [k, field] of Object.entries(TOOL_INPUTS.verify.fields))
      expect(copy?.[k]?.description, k).toBe(field.description);
  });
});
