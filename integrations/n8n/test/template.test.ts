// templates/n8n/verified-action.json: the importable workflow. Not run inside n8n; this checks
// what can be checked without it: the graph, the parameter names against the nodes' own
// descriptions, and the rules the README gives (the token is not kept, the posting node is not
// retried, the text that is approved is the text that is posted, no key in the file).
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CONNECTORS, Levyrail, LevyrailConnector } from "../src/index.js";

interface N {
  name: string;
  type: string;
  parameters: Record<string, unknown>;
  retryOnFail?: boolean;
  onError?: string;
}
interface Wf {
  nodes: N[];
  connections: Record<string, { main: { node: string }[][] }>;
  settings: Record<string, unknown>;
}
const path = new URL("../../../templates/n8n/verified-action.json", import.meta.url);
const raw = readFileSync(fileURLToPath(path), "utf8");
const wf = JSON.parse(raw) as Wf;
const byName = new Map(wf.nodes.map((n) => [n.name, n]));
const node = (name: string): N => {
  const n = byName.get(name);
  if (n === undefined) throw new Error(`no node ${name}`);
  return n;
};
const out = (name: string, port = 0): string[] =>
  (wf.connections[name]?.main[port] ?? []).map((c) => c.node);
const incoming = (name: string): [string, number][] =>
  Object.entries(wf.connections).flatMap(([from, c]) =>
    c.main.flatMap((targets, port): [string, number][] =>
      targets.filter((t) => t.node === name).map(() => [from, port]),
    ),
  );
const LEVYRAIL = "@levyrail/n8n-nodes-levyrail.levyrail";
const CONNECTOR = "@levyrail/n8n-nodes-levyrail.levyrailConnector";

describe("the importable workflow", () => {
  it("has unique node names and every connection joins two nodes of the file", () => {
    expect(byName.size).toBe(wf.nodes.length);
    for (const [from, c] of Object.entries(wf.connections)) {
      expect(byName.has(from), from).toBe(true);
      for (const t of c.main.flat()) expect(byName.has(t.node), t.node).toBe(true);
    }
  });

  it("uses only its own two nodes and the n8n base nodes it needs", () => {
    const known = new Set([
      LEVYRAIL,
      CONNECTOR,
      "n8n-nodes-base.manualTrigger",
      "n8n-nodes-base.set",
      "n8n-nodes-base.if",
      "n8n-nodes-base.wait",
      "n8n-nodes-base.httpRequest",
    ]);
    for (const n of wf.nodes) expect(known.has(n.type), `${n.name}: ${n.type}`).toBe(true);
  });

  it("sets only parameters the Levyrail nodes have, with an operation or type they offer", () => {
    const levyrail = new Levyrail().description.properties;
    const connector = new LevyrailConnector().description.properties;
    const ops = levyrail.find((p) => p.name === "operation")?.options as { value: string }[];
    for (const n of wf.nodes.filter((x) => x.type === LEVYRAIL)) {
      const names = new Set(levyrail.map((p) => p.name));
      for (const k of Object.keys(n.parameters)) expect(names.has(k), `${n.name}.${k}`).toBe(true);
      expect(ops.map((o) => o.value)).toContain(n.parameters.operation);
    }
    for (const n of wf.nodes.filter((x) => x.type === CONNECTOR)) {
      const names = new Set(connector.map((p) => p.name));
      for (const k of Object.keys(n.parameters)) expect(names.has(k), `${n.name}.${k}`).toBe(true);
      expect(CONNECTORS.map((c) => c.value)).toContain(n.parameters.connectorType);
    }
  });

  it("issues the token only after an approval: AUTHORIZED and NOT_STARTED, from one place", () => {
    expect(incoming("Issue Execution Token")).toEqual([["Approved?", 0]]);
    const cond = JSON.stringify(node("Approved?").parameters);
    expect(cond).toContain("AUTHORIZED");
    expect(cond).toContain("NOT_STARTED");
    // the posting and the report follow the token, one after the other, and nothing else reaches them
    expect(incoming("Post to Slack (your own key)")).toEqual([["Issue Execution Token", 0]]);
    expect(incoming("Report Result")).toEqual([["Post to Slack (your own key)", 0]]);
    expect(out("Report Result")).toEqual(["Get Receipt"]);
  });

  it("waits and reads again while the action is pending, and reads the receipt when it stops", () => {
    expect(out("Approved?", 1)).toEqual(["Still pending?"]);
    expect(out("Still pending?", 0)).toEqual(["Wait 30 s"]);
    expect(out("Wait 30 s")).toEqual(["Get Action"]);
    expect(JSON.stringify(node("Still pending?").parameters)).toContain("PENDING");
    expect(out("Still pending?", 1)).toEqual(["Get Receipt (stopped)"]);
  });

  it("posts the text it proposed, and never resends the post by itself", () => {
    const ref = "$('Message').item.json.text";
    expect(String(node("Propose Action").parameters.text)).toContain(ref);
    expect(String(node("Post to Slack (your own key)").parameters.jsonBody)).toContain(ref);
    const post = node("Post to Slack (your own key)");
    expect(post.retryOnFail).toBe(false);
    expect(post.onError).toBe("continueRegularOutput");
    // a reply with no `ok` (the call may have been made) is reported as unknown, never as failed
    expect(String(node("Report Result").parameters.outcome)).toContain("'unknown'");
  });

  it("does not keep the token: no saved run data, no manual saves", () => {
    expect(wf.settings.saveDataSuccessExecution).toBe("none");
    expect(wf.settings.saveDataErrorExecution).toBe("none");
    expect(wf.settings.saveManualExecutions).toBe(false);
  });

  it("holds no key and no address but Slack's API", () => {
    expect(raw).not.toMatch(/lr_(test|live)_|xox[a-z]-|Bearer |"secret"|"password"/i);
    const urls = [...raw.matchAll(/https?:\/\/[^\s"'\\]+/g)].map((m) => m[0]);
    expect(urls.filter((u) => !u.startsWith("https://slack.com/api/"))).toEqual([]);
    // credentials are named, never filled
    for (const n of wf.nodes as (N & { credentials?: Record<string, { id: string }> })[])
      for (const c of Object.values(n.credentials ?? {})) expect(c.id).toBe("");
  });
});
