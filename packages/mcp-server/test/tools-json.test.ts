// The function-calling definitions of the Python SDK (sdks/python/src/levyrail/tools.json) are the
// tools of this server for models that call functions (docs/integrations/function-calling.md):
// when a tool or an input here changes, that file must change with it.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { createClient } from "@levyrail/sdk";
import { describe, expect, it } from "vitest";
import { createServer } from "../src/server.js";

interface Def {
  name: string;
  description: string;
  input_schema: unknown;
}

const FILE = fileURLToPath(
  new URL("../../../sdks/python/src/levyrail/tools.json", import.meta.url),
);

/** What the two spell differently and mean the same: JSON Schema from zod against the plain file. */
function plain(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(plain);
  if (typeof schema !== "object" || schema === null) return schema;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema as Record<string, unknown>)) {
    if (k === "$schema" || k === "propertyNames") continue;
    if (k === "required" && Array.isArray(v) && v.length === 0) continue;
    // zod's open object is `{}`; the file says `true`
    if (
      k === "additionalProperties" &&
      typeof v === "object" &&
      v !== null &&
      Object.keys(v).length === 0
    ) {
      out[k] = true;
      continue;
    }
    // the server's id pattern is case-insensitive (a flag JSON Schema has no word for)
    out[k] = k === "pattern" && typeof v === "string" ? v.replaceAll("a-fA-F", "a-f") : plain(v);
  }
  return out;
}

describe("tools.json (the Python SDK's function-calling definitions)", () => {
  it("is exactly the tools this server lists: names, descriptions, strict inputs", async () => {
    const server = createServer(createClient({ apiKey: "k", baseUrl: "http://127.0.0.1:1" }), {
      apiKey: "k",
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "0.0.0" });
    await Promise.all([server.connect(a), client.connect(b)]);
    const { tools } = await client.listTools();
    const file = JSON.parse(readFileSync(FILE, "utf8")) as Def[];

    expect(file.map((t) => t.name).sort()).toEqual(tools.map((t) => t.name).sort());
    for (const t of tools) {
      const def = file.find((d) => d.name === t.name);
      expect(def, t.name).toBeDefined();
      expect(def?.description, t.name).toBe(t.description);
      expect(plain(def?.input_schema), t.name).toEqual(plain(t.inputSchema));
    }
  });
});
