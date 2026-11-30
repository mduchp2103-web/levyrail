// levyrail-probe (deploy spec §6): each state of the API gives the verdict rules.json promises.
// The API is a stub on a loopback port; time is a fake clock, not a sleep. Two-tenant data: N/A
// (the probe reads /health and /ready, which carry no tenant data).
import { readFileSync } from "node:fs";
import { type Server, createServer } from "node:http";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  OBSERVABLE,
  type Rule,
  ProbeError,
  evaluate,
  parseRules,
  probeDiagnostic,
  probeUrl,
  runProbe,
} from "../alerts/probe.js";

const rules = parseRules(
  readFileSync(resolve(import.meta.dirname, "../alerts/rules.json"), "utf8"),
);

interface Answer {
  status: number;
  body?: string;
  headers?: Record<string, string>;
  hang?: boolean;
}
let server: Server | undefined;
async function stopServer(): Promise<void> {
  const s = server;
  server = undefined;
  if (s !== undefined)
    await new Promise<void>((done) => {
      s.closeAllConnections();
      s.close(() => {
        done();
      });
    });
}
afterEach(stopServer);
/** A stub API: `routes` maps a path to its answer; anything else is 404. Returns its base URL. */
async function stub(routes: Record<string, Answer>): Promise<string> {
  server = createServer((req, res) => {
    const a = routes[req.url ?? ""];
    if (a?.hang === true) return; // never answers
    res.writeHead(a?.status ?? 404, { "content-type": "application/json", ...a?.headers });
    res.end(a?.body ?? "{}");
  });
  await new Promise<void>((done) => server?.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return `http://127.0.0.1:${String(address.port)}`;
}
const dev = (url: string, extra: Record<string, string> = {}) => ({
  LEVYRAIL_ENV: "development",
  LEVYRAIL_PROBE_API_URL: url,
  ...extra,
});
const ready = (ageMs: unknown) =>
  JSON.stringify({ status: "ready", worker: { heartbeat_age_ms: ageMs } });
const healthy = { "/health": { status: 200 }, "/ready": { status: 200, body: ready(900) } };
/** A clock that advances by `step` ms on every reading: each request "takes" `step`. */
const clock = (step: number) => {
  let t = 0;
  return () => (t += step);
};
const ids = (r: { breaches: readonly { id: string }[] }) => r.breaches.map((b) => b.id);

describe("rules.json", () => {
  it("is well formed: unique ids, known operators, a reason for every disabled rule", () => {
    expect(new Set(rules.map((r) => r.id)).size).toBe(rules.length);
    for (const r of rules) {
      expect(["critical", "warning"]).toContain(r.severity);
      expect(["equals", "at_most"]).toContain(r.op);
      expect(Number.isFinite(r.threshold)).toBe(true);
      expect(r.message).not.toBe("");
      if (!r.enabled) expect(r.needs).toMatch(/\S/);
    }
  });

  it("enabled rules read only what the probe can observe; the rest are disabled and say what they need", () => {
    for (const r of rules)
      if (r.enabled) expect(OBSERVABLE as readonly string[]).toContain(r.source);
      else expect(OBSERVABLE as readonly string[]).not.toContain(r.source);
    // The ones the brief names: 5xx, verifier queue, cost.
    expect(rules.filter((r) => !r.enabled).map((r) => r.id)).toEqual(
      expect.arrayContaining(["api_5xx_rate", "verifier_queue_age", "budget_pressure"]),
    );
  });
});

describe("evaluate", () => {
  const r = (over: Partial<Rule>): Rule => ({
    id: "x",
    severity: "critical",
    enabled: true,
    source: "s",
    op: "at_most",
    threshold: 5,
    message: "m",
    ...over,
  });
  it("at_most and equals, on the boundary", () => {
    expect(evaluate([r({})], { s: 5 })).toEqual([]);
    expect(evaluate([r({})], { s: 6 }).map((b) => b.id)).toEqual(["x"]);
    expect(evaluate([r({ op: "equals", threshold: 200 })], { s: 200 })).toEqual([]);
    expect(evaluate([r({ op: "equals", threshold: 200 })], { s: 201 }).map((b) => b.id)).toEqual([
      "x",
    ]);
  });
  it("fails closed: a source that was not seen, or was unusable, is a breach", () => {
    expect(evaluate([r({})], {}).map((b) => b.id)).toEqual(["x"]);
    expect(evaluate([r({})], { s: null }).map((b) => b.id)).toEqual(["x"]);
  });
  it("a disabled rule never fails, whatever it saw", () => {
    expect(evaluate([r({ enabled: false })], {})).toEqual([]);
    expect(evaluate([r({ enabled: false })], { s: 999 })).toEqual([]);
  });
});

describe("runProbe against a stub API", () => {
  it("healthy → exit 0, one line", async () => {
    const url = await stub(healthy);
    const out = await runProbe(dev(url), rules, { clock: clock(10) });
    expect(out.exitCode).toBe(0);
    expect(out.lines).toEqual(["probe ok"]);
  });

  it("/ready 503 (database or schema) → api_ready", async () => {
    const url = await stub({
      ...healthy,
      "/ready": { status: 503, body: JSON.stringify({ status: "not_ready", reason: "schema" }) },
    });
    const out = await runProbe(dev(url), rules, { clock: clock(10) });
    expect(out.exitCode).toBe(1);
    expect(ids(out)).toContain("api_ready");
    expect(out.lines[0]).toMatch(/^probe: \d+ alert\(s\): api_ready/);
  });

  it("/ready slower than 2 s → api_ready_slow only (fake clock)", async () => {
    const url = await stub(healthy);
    const out = await runProbe(dev(url), rules, { clock: clock(2500) });
    expect(ids(out)).toEqual(["api_ready_slow"]);
    expect(out.breaches[0]?.severity).toBe("warning");
  });

  it("stale, missing or malformed worker heartbeat → worker_heartbeat_stale", async () => {
    for (const body of [ready(120_000), ready(null), ready("soon"), ready(-5), "not json"]) {
      const url = await stub({ ...healthy, "/ready": { status: 200, body } });
      const out = await runProbe(dev(url), rules, { clock: clock(10) });
      expect([body, ids(out)]).toEqual([body, ["worker_heartbeat_stale"]]);
      await stopServer();
    }
  });

  it("a fresh heartbeat on the boundary passes", async () => {
    const url = await stub({ ...healthy, "/ready": { status: 200, body: ready(60_000) } });
    expect((await runProbe(dev(url), rules, { clock: clock(10) })).exitCode).toBe(0);
  });

  it("/health down → api_health only", async () => {
    const url = await stub({ "/ready": { status: 200, body: ready(10) } });
    expect(ids(await runProbe(dev(url), rules, { clock: clock(10) }))).toEqual(["api_health"]);
  });

  it("the API gone altogether → every enabled rule on it breaches, nothing throws", async () => {
    const url = await stub(healthy);
    await stopServer(); // nothing listens on that port any more
    const out = await runProbe(dev(url), rules, { clock: clock(10), timeoutMs: 500 });
    expect(out.exitCode).toBe(1);
    expect(ids(out)).toEqual([
      "api_ready",
      "api_ready_slow",
      "api_health",
      "worker_heartbeat_stale",
    ]);
  });

  it("a connection that never answers ends at the timeout and counts as down", async () => {
    const url = await stub({
      "/health": { status: 200, hang: true },
      "/ready": { status: 200, hang: true },
    });
    const out = await runProbe(dev(url), rules, { timeoutMs: 150 });
    expect(out.exitCode).toBe(1);
    expect(ids(out)).toEqual(
      expect.arrayContaining(["api_ready", "api_health", "worker_heartbeat_stale"]),
    );
  });

  it("a redirect is not followed and is not a healthy answer", async () => {
    const url = await stub({
      ...healthy,
      "/ready": { status: 302, headers: { location: "http://127.0.0.1:9/elsewhere" } },
    });
    const out = await runProbe(dev(url), rules, { clock: clock(10) });
    expect(ids(out)).toContain("api_ready");
  });

  it("never prints the URL, a header or a body", async () => {
    const url = await stub({
      "/health": { status: 500, body: "secret-canary-body" },
      "/ready": {
        status: 503,
        body: "secret-canary-body",
        headers: { "x-canary": "secret-canary-header" },
      },
    });
    const out = await runProbe(dev(url), rules, { clock: clock(10) });
    const text = out.lines.join("\n");
    expect(text).not.toContain("canary");
    expect(text).not.toContain("127.0.0.1");
  });
});

describe("start-up", () => {
  it("needs a URL; production needs https and no credentials", () => {
    expect(() => probeUrl({ LEVYRAIL_ENV: "production" })).toThrow(ProbeError);
    expect(() =>
      probeUrl({ LEVYRAIL_ENV: "production", LEVYRAIL_PROBE_API_URL: "http://api.example.test" }),
    ).toThrow(/https/);
    expect(() =>
      probeUrl({
        LEVYRAIL_ENV: "production",
        LEVYRAIL_PROBE_API_URL: "https://u:canary-pw@api.example.test",
      }),
    ).toThrow(/credentials/);
    expect(() =>
      probeUrl({ LEVYRAIL_ENV: "production", LEVYRAIL_PROBE_API_URL: "not a url" }),
    ).toThrow(/not a URL/);
    expect(
      probeUrl({ LEVYRAIL_ENV: "production", LEVYRAIL_PROBE_API_URL: "https://api.example.test" })
        .host,
    ).toBe("api.example.test");
  });

  it("refuses a development variable outside development, even empty, before any request", async () => {
    for (const name of ["NODE_EXTRA_CA_CERTS", "ANTHROPIC_BASE_URL", "LEVYRAIL_DEV_PRIVATE_HOSTS"])
      for (const value of ["canary-value", ""]) {
        const failure = await runProbe(
          {
            LEVYRAIL_ENV: "production",
            LEVYRAIL_PROBE_API_URL: "https://api.example.test",
            [name]: value,
          },
          rules,
        ).catch((e: unknown) => e);
        expect([name, probeDiagnostic(failure)]).toEqual([name, expect.stringContaining(name)]);
        expect(probeDiagnostic(failure)).not.toMatch(/canary/);
      }
  });

  it("an unexpected error prints a fixed line", () => {
    expect(probeDiagnostic(new Error("GET https://u:canary-pw@h"))).not.toMatch(/canary/);
  });
});
