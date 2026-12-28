// templates/n8n/verify-notion-page.json: the first workflow to import, with no approval in it. Not
// run inside n8n: its expressions and conditions are evaluated here with a small stand-in, what it would
// send to Notion is read (nothing takes it), and the Levyrail node runs against the strict mock.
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
  onError?: string;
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

/** The node an IF sends the item to, by its own operator. */
function branch(name: string, $json: Json, outputs: Record<string, Json>): string | undefined {
  const { conditions } = node(name).parameters.conditions as {
    conditions: { leftValue: string; rightValue: string; operator: { operation: string } }[];
  };
  const yes = conditions.every((c) => {
    const left = value(c.leftValue, $json, outputs);
    if (c.operator.operation === "equals") return left === c.rightValue;
    if (c.operator.operation === "notEmpty") return left !== "";
    throw new Error(`operator ${c.operator.operation}`);
  });
  return wf.connections[name]?.main.map((targets) => targets[0]?.node)[yes ? 0 : 1];
}

/** The whole run: what Notion would get, what Verify answered and where the workflow ends. */
async function run(page: { parent_page: string; title: string }, pageId: string) {
  const before = set("Before the write", page, {});
  const outputs = { "Before the write": before };
  const next = branch("Is there a page id?", before, outputs);
  if (next !== NOTION) return { before, end: next };
  const notion = JSON.parse(String(value(node(NOTION).parameters.jsonBody, before, {}))) as Json;
  const params = Object.fromEntries(
    Object.entries(node("Verify").parameters).map(([k, v]) => [
      k,
      value(v, { id: pageId }, outputs),
    ]),
  );
  const [answer = {}] = await runNode({ baseUrl, apiKey: mockKey("agent", 1), items: [params] });
  return { before, notion, params, answer, end: branch("Verified?", answer, outputs) };
}

describe("the workflow that makes a Notion page and checks it", () => {
  it("goes from the write to the check, and has no approval, proposal or budget in it", () => {
    const order = ["Start"];
    for (let next = wf.connections.Start; next !== undefined;) {
      const to = next.main[0]?.[0]?.node ?? "";
      order.push(to);
      next = wf.connections[to];
    }
    expect(order).toEqual(["Start", "Page", "Before the write", "Is there a page id?", NOTION, "Verify", "Verified?", "The page is there"]); // prettier-ignore
    const operations = wf.nodes.filter((n) => n.type.startsWith("@levyrail/"));
    expect(operations.map((n) => n.parameters.operation)).toEqual(["verify"]);
  });

  it("the node's field names the types that can be checked", () => {
    const field = new Levyrail().description.properties.find((p) => p.name === "verifyType");
    const named = field?.description?.match(/[a-z_]+\.[a-z_]+/g) ?? [];
    expect([...named].sort()).toEqual(["notion.create_page", "notion.update_page", "shopify.publish_article", "shopify.publish_product", "shopify.refund_order"]); // prettier-ignore
  });

  it("sets only parameters the Levyrail node has", () => {
    const names = new Set(new Levyrail().description.properties.map((p) => p.name));
    for (const k of Object.keys(node("Verify").parameters)) expect(names.has(k), k).toBe(true);
  });

  it.each([
    ["an id with dashes", ID],
    ["an address", `https://www.notion.so/acme/My-page-${ID.replaceAll("-", "")}?pvs=4`],
    ["an id in capitals", ID.replaceAll("-", "").toUpperCase()],
    [
      "an address with a slash and spaces",
      ` https://www.notion.so/My-page-${ID.replaceAll("-", "")}/ \n`,
    ],
    [
      "a link to a block of the page",
      `https://www.notion.so/${ID.replaceAll("-", "")}#${"b".repeat(32)}`,
    ],
    [
      "a page open over a database",
      `https://www.notion.so/${"d".repeat(32)}?v=${"e".repeat(32)}&p=${ID.replaceAll("-", "")}&pm=s`,
    ],
  ])("takes %s as the parent, and the API accepts what it sends", async (_name, parent_page) => {
    const r = await run({ parent_page, title: 'He said "ship it"' }, ID);
    expect(r.before).toEqual({ parent_id: ID, title: 'He said "ship it"', since: "2026-12-23T11:59:00.000Z" }); // prettier-ignore
    expect(r.notion).toEqual({ parent: { page_id: ID }, properties: { title: { title: [{ text: { content: 'He said "ship it"' } }] } } }); // prettier-ignore
    const expected = JSON.parse(String(r.params?.expected)) as { [k: string]: never };
    expect(notionCreatePageAdapter.prepare(expected).payload).toEqual({ parent: { page_id: ID }, title: 'He said "ship it"' }); // prettier-ignore
    expect(r.answer).toMatchObject({ state: "done", verdict: "VERIFIED" });
    expect(r.end).toBe("The page is there");
  });

  it.each([
    ["wrong-title-1", "MISMATCH"],
    ["missing-1", "NOT_FOUND"],
    ["pending-1", "PENDING"],
  ])("%s: the node answers %s, and the run does not end as done", async (id, verdict) => {
    const r = await run({ parent_page: ID, title: "Launch notes" }, id);
    expect(r.answer).toMatchObject({ verdict });
    expect(r.end).toBe("Not confirmed");
  });

  it("no verdict yet does not end as done", () => {
    for (const $json of [{ state: "reading" }, { state: "reading", verdict: null }])
      expect(branch("Verified?", $json, {})).toBe("Not confirmed");
  });

  it("without a page id nothing is sent, and the run says why", async () => {
    const [page] = (node("Page").parameters.assignments as { assignments: { value: string }[] })
      .assignments;
    for (const parent_page of [page?.value ?? "", "", "https://www.notion.so/My-page"])
      expect((await run({ parent_page, title: "t" }, ID)).end).toBe("Paste the page's address");
    expect(node("Paste the page's address").type).toBe("n8n-nodes-base.stopAndError");
  });

  it("a Notion call that failed is not checked and not sent again: a person looks", () => {
    expect(node(NOTION).onError).toBe("continueErrorOutput");
    expect(wf.connections[NOTION]?.main[1]?.[0]?.node).toBe("Maybe made: look in Notion");
    expect(wf.connections["Maybe made: look in Notion"]).toBeUndefined();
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
