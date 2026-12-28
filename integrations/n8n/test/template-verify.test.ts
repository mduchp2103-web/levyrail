// templates/n8n/verify-notion-page.json: the first workflow to import, with no approval in it. Not
// run inside n8n: its expressions are evaluated here with a small stand-in, a fake Notion takes the
// page, and the Levyrail node runs against the strict mock of the API.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MockLevyrail, mockKey } from "../../../tests/contract/mock/server.js";
import { notionCreatePageAdapter } from "../../../packages/connectors-verified/src/index.js";
import { Levyrail } from "../src/index.js";
import { runNode } from "./context.js";

type Json = Record<string, unknown>;
interface N {
  name: string;
  type: string;
  parameters: Json;
  retryOnFail?: boolean;
  credentials?: Record<string, { id: string }>;
}
const file = (name: string) =>
  readFileSync(fileURLToPath(new URL(`../../../templates/n8n/${name}`, import.meta.url)), "utf8");
const raw = file("verify-notion-page.json");
const wf = JSON.parse(raw) as {
  nodes: N[];
  connections: Record<string, { main: { node: string }[][] }>;
};
const node = (name: string): N => {
  const n = wf.nodes.find((x) => x.name === name);
  if (n === undefined) throw new Error(`no node ${name}`);
  return n;
};
const NOTION = "Create page in Notion (your own key)";
const NOW = new Date("2026-12-23T12:00:00.000Z");
const ID = "01900000-0000-7000-8000-0000000000c1";

/** `{{ … }}` of n8n, with the three names this file uses: `$json`, `$('…')` and `$now`. */
function value(v: unknown, $json: Json, outputs: Record<string, Json>): unknown {
  const m = typeof v === "string" ? /^=\{\{([\s\S]*)\}\}$/.exec(v) : null;
  if (m === null) return v;
  const $ = (name: string) => ({ item: { json: outputs[name] } });
  const time = (ms: number) => ({
    toUTC: () => time(ms),
    minus: (d: { minutes: number }) => time(ms - d.minutes * 60_000),
    toISO: () => new Date(ms).toISOString(),
  });
  // eslint-disable-next-line @typescript-eslint/no-implied-eval, @typescript-eslint/no-unsafe-call -- our own file's expressions
  return new Function("$json", "$", "$now", `return (${m[1] ?? ""});`)($json, $, time(+NOW));
}
const set = (name: string, $json: Json, outputs: Record<string, Json>): Json => {
  const { assignments } = node(name).parameters.assignments as {
    assignments: { name: string; value: string }[];
  };
  return Object.fromEntries(assignments.map((a) => [a.name, value(a.value, $json, outputs)]));
};

let mock: MockLevyrail;
let baseUrl: string;
beforeAll(async () => {
  mock = new MockLevyrail({ now: () => NOW });
  baseUrl = await mock.start();
});
afterAll(() => mock.stop());

/** The whole run: what Notion got, what Verify answered and which end the workflow takes. */
async function run(page: { parent_page: string; title: string }, pageId: string) {
  const before = set("Before the write", page, {});
  const notion = JSON.parse(String(value(node(NOTION).parameters.jsonBody, before, {}))) as Json;
  const outputs = { "Before the write": before };
  const params = Object.fromEntries(
    Object.entries(node("Verify").parameters).map(([k, v]) => [
      k,
      value(v, { id: pageId }, outputs),
    ]),
  );
  const [answer = {}] = await runNode({ baseUrl, apiKey: mockKey("agent", 1), items: [params] });
  const condition = (
    node("Verified?").parameters.conditions as {
      conditions: { leftValue: string; rightValue: string }[];
    }
  ).conditions[0];
  const port = value(condition?.leftValue, answer, outputs) === condition?.rightValue ? 0 : 1;
  const end = wf.connections["Verified?"]?.main.map((targets) => targets[0]?.node)[port];
  return { before, notion, params, answer, end };
}

describe("the workflow that makes a Notion page and checks it", () => {
  it("goes from the write to the check, and has no approval, proposal or budget in it", () => {
    const order = ["Start"];
    for (let next = wf.connections.Start; next !== undefined;) {
      const to = next.main[0]?.[0]?.node ?? "";
      order.push(to);
      next = wf.connections[to];
    }
    expect(order).toEqual(["Start", "Page", "Before the write", NOTION, "Verify", "Verified?", "The page is there"]); // prettier-ignore
    const operations = wf.nodes.filter((n) => n.type.startsWith("@levyrail/"));
    expect(operations.map((n) => n.parameters.operation)).toEqual(["verify"]);
  });

  it("sets only parameters the Levyrail node has", () => {
    const names = new Set(new Levyrail().description.properties.map((p) => p.name));
    for (const k of Object.keys(node("Verify").parameters)) expect(names.has(k), k).toBe(true);
  });

  it.each([
    ["an id with dashes", ID],
    ["an address", `https://www.notion.so/acme/My-page-${ID.replaceAll("-", "")}?pvs=4`],
    ["an id in capitals", ID.replaceAll("-", "").toUpperCase()],
  ])("takes %s as the parent, and the API accepts what it sends", async (_name, parent_page) => {
    const r = await run({ parent_page, title: 'He said "ship it"' }, ID);
    expect(r.before).toEqual({ parent_id: ID, title: 'He said "ship it"', since: "2026-12-23T11:59:00.000Z" }); // prettier-ignore
    expect(r.notion.parent).toEqual({ page_id: ID });
    const expected = JSON.parse(String(r.params.expected)) as { [k: string]: never };
    expect(notionCreatePageAdapter.prepare(expected).payload).toEqual({ parent: { page_id: ID }, title: 'He said "ship it"' }); // prettier-ignore
    expect(r.answer).toMatchObject({ state: "done", verdict: "VERIFIED" });
    expect(r.end).toBe("The page is there");
  });

  it("only VERIFIED ends as done: every other verdict, and no verdict yet, do not", async () => {
    const page = { parent_page: ID, title: "Launch notes" };
    for (const verdict of ["MISMATCH", "NOT_FOUND", "PENDING", "UNVERIFIABLE", null]) {
      const [c] = (node("Verified?").parameters.conditions as { conditions: { leftValue: string }[] }).conditions; // prettier-ignore
      expect(value(c?.leftValue, { verdict }, {}), String(verdict)).not.toBe("VERIFIED");
    }
    expect((await run(page, ID)).end).toBe("The page is there");
    expect(wf.connections["Verified?"]?.main[1]?.[0]?.node).toBe("Not confirmed");
  });

  it("never makes the page twice by itself, and holds no key", () => {
    expect(node(NOTION).retryOnFail).toBe(false);
    expect(raw).not.toMatch(/lr_(test|live)_|ntn_|secret_|Bearer /i);
    for (const n of wf.nodes)
      for (const c of Object.values(n.credentials ?? {})) expect(c.id).toBe("");
    const urls = [...raw.matchAll(/https?:\/\/[^\s"'\\]+/g)].map((m) => m[0]);
    expect(urls).toEqual(["https://api.notion.com/v1/pages"]);
  });
});
