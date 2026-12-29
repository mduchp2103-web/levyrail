// levyrail-probe (deploy spec §6): each state of the API gives the verdict rules.json promises.
// The API is a stub on a loopback port; time is a fake clock and the retry wait is injected, not a sleep. Two-tenant data: N/A
// (the probe reads /health and /ready, which carry no tenant data).
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { type Server, createServer } from "node:http";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  OBSERVABLE,
  type Rule,
  ProbeError,
  RETRY_AFTER_MS,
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
/** A stub API: `routes` maps a path to its answer, or to answers served in order (the last one
 * repeats); anything else is 404. Returns its base URL. */
async function stub(routes: Record<string, Answer | Answer[]>): Promise<string> {
  const served: Record<string, number> = {};
  server = createServer((req, res) => {
    const path = req.url ?? "";
    const r = routes[path];
    const n = (served[path] = (served[path] ?? 0) + 1);
    const a = Array.isArray(r) ? r[Math.min(n, r.length) - 1] : r;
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
const healthBody = JSON.stringify({ status: "ok" });
/** The sign-in code count of /ready when no code was refused (issue #2235). */
const codes0 = { "levyrail-signin-code-wrong-1h": "0" };
/** What the API sends on /ready when it answered no unexpected server error (issue #302). */
const errors0 = { "levyrail-errors-5m": "0", "levyrail-signin-code-wrong-1h": "0" };
const healthy = {
  "/health": { status: 200, body: healthBody },
  "/ready": { status: 200, body: ready(900), headers: errors0 },
};
/** The retry waits on this, never on a timer. */
const noSleep = async (): Promise<void> => {};
/** A clock that advances by `step` ms on every reading: each request "takes" `step`. */
const clock = (step: number) => {
  let t = 0;
  return () => (t += step);
};
const ids = (r: { breaches: readonly { id: string }[] }) => r.breaches.map((b) => b.id);
const enabledCount = rules.filter((r) => r.enabled).length;
const disabledIds = rules.filter((r) => !r.enabled).map((r) => r.id);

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
    // The ones the brief names: verifier queue, cost. The 5xx rule is on since issue #302.
    expect(rules.filter((r) => !r.enabled).map((r) => r.id)).toEqual(
      expect.arrayContaining(["verifier_queue_age", "budget_pressure"]),
    );
    const fiveXx = rules.find((r) => r.id === "api_5xx_rate");
    expect(fiveXx?.enabled).toBe(true);
    expect(OBSERVABLE as readonly string[]).toContain(fiveXx?.source);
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
    const out = await runProbe(dev(url), rules, { sleep: noSleep, clock: clock(10) });
    expect(out.exitCode).toBe(0);
    expect(out.lines).toEqual([
      `probe ok (${String(enabledCount)} rules checked; NOT watched, needs code elsewhere: ${disabledIds.join(", ")})`,
    ]);
  });

  it("/ready 503 (database or schema) → api_ready", async () => {
    const url = await stub({
      ...healthy,
      "/ready": { status: 503, body: JSON.stringify({ status: "not_ready", reason: "schema" }) },
    });
    const out = await runProbe(dev(url), rules, { sleep: noSleep, clock: clock(10) });
    expect(out.exitCode).toBe(1);
    expect(ids(out)).toContain("api_ready");
    expect(out.lines[0]).toMatch(/^probe: \d+ alert\(s\): api_ready/);
  });

  it("/ready slower than 2 s → api_ready_slow only (fake clock)", async () => {
    const url = await stub(healthy);
    const out = await runProbe(dev(url), rules, { sleep: noSleep, clock: clock(2500) });
    expect(ids(out)).toEqual(["api_ready_slow"]);
    expect(out.breaches[0]?.severity).toBe("warning");
  });

  it("stale, missing or malformed worker heartbeat → worker_heartbeat_stale", async () => {
    for (const body of [ready(130_000), ready(null), ready("soon"), ready(-5), "not json"]) {
      const url = await stub({ ...healthy, "/ready": { status: 200, body, headers: errors0 } });
      const out = await runProbe(dev(url), rules, { sleep: noSleep, clock: clock(10) });
      expect([body, ids(out)]).toEqual([body, ["worker_heartbeat_stale"]]);
      await stopServer();
    }
  });

  it("a fresh heartbeat on the boundary passes", async () => {
    const url = await stub({
      ...healthy,
      "/ready": { status: 200, body: ready(120_000), headers: errors0 },
    });
    expect((await runProbe(dev(url), rules, { sleep: noSleep, clock: clock(10) })).exitCode).toBe(
      0,
    );
  });

  it("/health down → api_health only", async () => {
    const url = await stub({ "/ready": { status: 200, body: ready(10), headers: errors0 } });
    expect(ids(await runProbe(dev(url), rules, { sleep: noSleep, clock: clock(10) }))).toEqual([
      "api_health",
    ]);
  });

  it("the API gone altogether → every enabled rule on it breaches, nothing throws", async () => {
    const url = await stub(healthy);
    await stopServer(); // nothing listens on that port any more
    const out = await runProbe(dev(url), rules, {
      sleep: noSleep,
      clock: clock(10),
      timeoutMs: 500,
    });
    expect(out.exitCode).toBe(1);
    expect(ids(out)).toEqual([
      "api_ready",
      "api_ready_slow",
      "api_health",
      "worker_heartbeat_stale",
      "api_5xx_rate",
      "signin_code_wrong_1h",
    ]);
  });

  it("a connection that never answers ends at the timeout and counts as down", async () => {
    const url = await stub({
      "/health": { status: 200, hang: true },
      "/ready": { status: 200, hang: true },
    });
    const out = await runProbe(dev(url), rules, { sleep: noSleep, timeoutMs: 150 });
    expect(out.exitCode).toBe(1);
    expect(ids(out)).toEqual([
      "api_ready",
      "api_ready_slow",
      "api_health",
      "worker_heartbeat_stale",
      "api_5xx_rate",
      "signin_code_wrong_1h",
    ]);
  });

  it('/health 200 that is not the API\'s own {status:"ok"} (a suspended-service page) → api_health', async () => {
    for (const body of [
      "<html>service suspended</html>",
      JSON.stringify({ status: "down" }),
      "{}",
    ]) {
      const url = await stub({ ...healthy, "/health": { status: 200, body } });
      const out = await runProbe(dev(url), rules, { sleep: noSleep, clock: clock(10) });
      expect([body, ids(out)]).toEqual([body, ["api_health"]]);
      await stopServer();
    }
  });

  it("a breach gone on the one retry is not an alert (a restart during a deploy)", async () => {
    const url = await stub({
      ...healthy,
      "/ready": [
        { status: 503, body: "{}" },
        { status: 200, body: ready(900), headers: errors0 },
      ],
    });
    const waited: number[] = [];
    const out = await runProbe(dev(url), rules, {
      clock: clock(10),
      sleep: (ms) => {
        waited.push(ms);
        return Promise.resolve();
      },
    });
    expect(out.exitCode).toBe(0);
    expect(waited).toEqual([RETRY_AFTER_MS]);
  });

  it("a breach still there on the retry is an alert; a healthy run never waits", async () => {
    const url = await stub({ ...healthy, "/ready": { status: 503, body: "{}", headers: errors0 } });
    const waited: number[] = [];
    const sleep = (ms: number): Promise<void> => {
      waited.push(ms);
      return Promise.resolve();
    };
    const out = await runProbe(dev(url), rules, { clock: clock(10), sleep });
    expect(ids(out)).toEqual(["api_ready", "worker_heartbeat_stale"]);
    expect(waited).toEqual([RETRY_AFTER_MS]);
    await stopServer();
    const ok = await runProbe(dev(await stub(healthy)), rules, { clock: clock(10), sleep });
    expect(ok.exitCode).toBe(0);
    expect(waited).toEqual([RETRY_AFTER_MS]);
  });

  it("a stall in the middle of the body ends at the timeout and counts as down", async () => {
    server = createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write(req.url === "/ready" ? '{"status":"ready","worker":{"heartbeat' : '{"status"');
      // the rest never comes
    });
    await new Promise<void>((done) => server?.listen(0, "127.0.0.1", done));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("no port");
    const out = await runProbe(dev(`http://127.0.0.1:${String(address.port)}`), rules, {
      sleep: noSleep,
      timeoutMs: 150,
    });
    expect(ids(out)).toEqual([
      "api_ready",
      "api_ready_slow",
      "api_health",
      "worker_heartbeat_stale",
      "api_5xx_rate",
      "signin_code_wrong_1h",
    ]);
  });

  it("a redirect is not followed, even to an answer that would be healthy", async () => {
    const url = await stub({
      ...healthy,
      "/ready": { status: 302, headers: { location: "/ready-elsewhere" } },
      "/ready-elsewhere": { status: 200, body: ready(900) }, // followed, this would pass every rule
    });
    const out = await runProbe(dev(url), rules, { sleep: noSleep, clock: clock(10) });
    expect(ids(out)).toContain("api_ready");
  });

  it("503 for the database prints the rule's own line, as 503 for the schema does", async () => {
    const url = await stub({
      ...healthy,
      "/ready": { status: 503, body: JSON.stringify({ status: "not_ready", reason: "database" }) },
    });
    const out = await runProbe(dev(url), rules, { sleep: noSleep, clock: clock(10) });
    expect(out.exitCode).toBe(1);
    expect(out.lines).toContain(
      "[critical] api_ready: GET /ready of the API is not 200 (database, schema or process)",
    );
  });

  it("a breach also names the rules that are not watched", async () => {
    const url = await stub({ ...healthy, "/health": { status: 500 } });
    const out = await runProbe(dev(url), rules, { sleep: noSleep, clock: clock(10) });
    expect(out.lines.at(-1)).toBe(`NOT watched, needs code elsewhere: ${disabledIds.join(", ")}`);
  });

  it("a body above 64 KiB is unusable: the heartbeat in it is not read, so the probe fails", async () => {
    const big = JSON.stringify({
      status: "ready",
      pad: "x".repeat(70_000),
      worker: { heartbeat_age_ms: 5 },
    });
    const url = await stub({ ...healthy, "/ready": { status: 200, body: big, headers: errors0 } });
    const out = await runProbe(dev(url), rules, { sleep: noSleep, clock: clock(10) });
    expect(ids(out)).toEqual(["worker_heartbeat_stale"]);
  });

  // Issue #302: the API's own count of unexpected server errors, header Levyrail-Errors-5m of /ready.
  const readyWith = (headers: Record<string, string>) => ({
    ...healthy,
    "/ready": { status: 200, body: ready(900), headers },
  });
  it("/ready without the error count, or with one that is not a whole number → api_5xx_rate (fail closed)", async () => {
    const unusable = [
      undefined,
      "",
      "-1",
      "1.5",
      "1e3",
      "0x10",
      "3 errors",
      "many",
      "9".repeat(16),
      "0".repeat(16), // above the 15-digit cap: unusable, never read as 0
      "0, 0", // the header sent twice, as fetch joins it
    ];
    for (const value of unusable) {
      const url = await stub(
        readyWith(value === undefined ? { ...codes0 } : { ...codes0, "levyrail-errors-5m": value }),
      );
      const out = await runProbe(dev(url), rules, { sleep: noSleep, clock: clock(10) });
      expect([value, ids(out)]).toEqual([value, ["api_5xx_rate"]]);
      await stopServer();
    }
  });
  it("6 unexpected server errors in the window → api_5xx_rate, critical", async () => {
    const url = await stub(readyWith({ ...codes0, "levyrail-errors-5m": "6" }));
    const out = await runProbe(dev(url), rules, { sleep: noSleep, clock: clock(10) });
    expect(out.exitCode).toBe(1);
    expect(ids(out)).toEqual(["api_5xx_rate"]);
    expect(out.breaches[0]?.severity).toBe("critical");
  });
  it("5 unexpected server errors, the boundary, is not an alert", async () => {
    const url = await stub(readyWith({ ...codes0, "levyrail-errors-5m": "5" }));
    const out = await runProbe(dev(url), rules, { sleep: noSleep, clock: clock(10) });
    expect(out.exitCode).toBe(0);
  });
  it("the count is read from a 503 of /ready too: a database outage does not also read as 5xx", async () => {
    const url = await stub({
      ...healthy,
      "/ready": { status: 503, body: "{}", headers: { ...codes0, "levyrail-errors-5m": "2" } },
    });
    const out = await runProbe(dev(url), rules, { sleep: noSleep, clock: clock(10) });
    expect(ids(out)).not.toContain("api_5xx_rate");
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
    const out = await runProbe(dev(url), rules, { sleep: noSleep, clock: clock(10) });
    const text = out.lines.join("\n");
    expect(text).not.toContain("canary");
    expect(text).not.toContain("127.0.0.1");
  });
});

describe("parseRules refuses a file that could hide an outage", () => {
  const rule = (over: Record<string, unknown>) => ({
    id: "r",
    severity: "critical",
    enabled: true,
    source: "api.ready.status",
    op: "equals",
    threshold: 200,
    message: "m",
    ...over,
  });
  const file = (...rs: unknown[]) => JSON.stringify({ version: 1, rules: rs });
  it("accepts a good file", () => {
    expect(parseRules(file(rule({})))).toHaveLength(1);
  });
  it.each([
    ["an unknown operator (a typo would turn equals into at_most)", rule({ op: "equal" })],
    ["enabled as a string (truthy by accident)", rule({ enabled: "false" })],
    ["a threshold that is not a number", rule({ threshold: "200" })],
    ["a severity that is not critical or warning", rule({ severity: "info" })],
    ["an enabled rule on a source the probe cannot observe", rule({ source: "db.ops.x" })],
    [
      "a disabled rule without the reason it is disabled",
      rule({ enabled: false, source: "db.ops.x" }),
    ],
    ["a rule without a message", rule({ message: "" })],
  ])("refuses %s", (_name, bad) => {
    expect(() => parseRules(file(bad))).toThrow(ProbeError);
  });
  it("refuses a duplicate id, an unknown version and a file that is not JSON", () => {
    expect(() => parseRules(file(rule({}), rule({})))).toThrow(ProbeError);
    expect(() => parseRules(JSON.stringify({ version: 2, rules: [] }))).toThrow(ProbeError);
    expect(() => parseRules("not json")).toThrow(ProbeError);
  });
  it("evaluates only the two operators it knows, by name", () => {
    const only = [rule({ op: "at_most", threshold: 5 }) as unknown as Rule];
    expect(evaluate(only, { "api.ready.status": 5 })).toEqual([]);
    expect(evaluate(only, { "api.ready.status": 6 })).toHaveLength(1);
  });
});

describe("the entry point", () => {
  it("runs, and exits 1 with its diagnostic, when started through a symlink (never a silent exit 0)", () => {
    const dir = mkdtempSync(join(tmpdir(), "levyrail-probe-"));
    try {
      const link = join(dir, "probe-link.ts");
      symlinkSync(resolve(import.meta.dirname, "../alerts/probe.ts"), link);
      for (const entry of [resolve(import.meta.dirname, "../alerts/probe.ts"), link]) {
        const r = spawnSync(process.execPath, ["--import", "tsx", entry], {
          encoding: "utf8",
          cwd: resolve(import.meta.dirname, ".."),
          env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "/" },
        });
        expect([entry === link ? "symlink" : "direct", r.status, r.stderr.trim()]).toEqual([
          entry === link ? "symlink" : "direct",
          1,
          "ProbeError: LEVYRAIL_PROBE_API_URL is required",
        ]);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the entry point on a breach", () => {
  it("exits 1 and prints the alert lines when the API is gone (never exit 0 on an outage)", () => {
    const r = spawnSync(
      process.execPath,
      ["--import", "tsx", resolve(import.meta.dirname, "../alerts/probe.ts")],
      {
        encoding: "utf8",
        cwd: resolve(import.meta.dirname, ".."),
        env: {
          PATH: process.env.PATH ?? "",
          HOME: process.env.HOME ?? "/",
          LEVYRAIL_ENV: "development",
          LEVYRAIL_PROBE_API_URL: "http://127.0.0.1:1", // nothing listens: refused at once
        },
      },
    );
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(
      /^probe: 6 alert\(s\): api_ready, api_ready_slow, api_health, worker_heartbeat_stale, api_5xx_rate, signin_code_wrong_1h/,
    );
    expect(r.stdout).not.toContain("127.0.0.1");
  }, 40_000); // includes the real 10 s wait before the second look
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

  it("refuses a URL with a path, query or fragment (they would be dropped silently)", () => {
    for (const u of [
      "https://api.example.test/api",
      "https://api.example.test/?x=1",
      "https://api.example.test/#f",
    ])
      expect(() => probeUrl({ LEVYRAIL_PROBE_API_URL: u })).toThrow(/origin/);
    expect(probeUrl({ LEVYRAIL_PROBE_API_URL: "https://api.example.test/" }).host).toBe(
      "api.example.test",
    );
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
