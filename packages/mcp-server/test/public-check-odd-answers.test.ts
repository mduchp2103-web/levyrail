// `check_public_page` (ADR-038 §8 A1, proposed): an answer that contradicts itself, or is about
// another check, never puts VERIFIED or a public page in front of the model. Two accounts.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createClient } from "@levyrail/sdk";
import { describe, expect, it } from "vitest";
import { createServer } from "../src/server.js";

const BASE = "https://api.example.com";
const PID = "A".repeat(21) + "A";
const done = {
  verification_id: "3f2c9d1e-5b7a-4c80-9a21-0d4e6f8a1b2c",
  public_id: PID,
  state: "done",
  verdict: "VERIFIED",
  code: null,
  retention_until: "2027-03-29T10:00:00.000Z",
  page_url: `https://levyrail.example/v/${PID}`,
};
const reading = { ...done, state: "reading", verdict: null, page_url: null };

async function ask(key: string, answers: [number, unknown][]) {
  const server = createServer(createClient({ apiKey: key, baseUrl: BASE }), {
    apiKey: key,
    publicCheck: {
      baseUrl: BASE,
      pollMs: 0,
      fetch: () => {
        const [status, body] = answers.shift() ?? [500, {}];
        return Promise.resolve(new Response(JSON.stringify(body), { status }));
      },
    },
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const r = (await client.callTool({
    name: "check_public_page",
    arguments: { url: "https://one.example.com/a", contains: "Opening hours: Monday to Friday" },
  })) as unknown as { content: { text: string }[] };
  return r.content[0]?.text ?? "";
}

describe.each(["lr_test_aaaa1111_" + "A".repeat(43), "lr_test_bbbb2222_" + "B".repeat(43)])(
  "odd answers (%#)",
  (key) => {
    it.each<[string, [number, unknown][]]>([
      ["reading, with a verdict and a page", [[202, { ...done, state: "reading" }]]],
      ["VERIFIED with a code", [[201, { ...done, code: "text" }]]],
      [
        "the read answers another verification",
        [
          [202, reading],
          [200, { ...done, verification_id: "4f2c9d1e-5b7a-4c80-9a21-0d4e6f8a1b2c" }],
        ],
      ],
    ])("%s is not VERIFIED", async (_name, answers) => {
      expect(await ask(key, answers)).not.toContain('"VERIFIED"');
    });
    it("a MISMATCH has no public page", async () => {
      const t = await ask(key, [[201, { ...done, verdict: "MISMATCH", code: "text" }]]);
      expect(t).not.toContain("levyrail.example");
    });
  },
);
