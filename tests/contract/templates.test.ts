// The Make and Zapier templates (LEV-017, docs/integrations/templates.md, "Tests that define done"
// 1 to 3). One file, templates/sample-workflow.json, holds the six calls of the quickstart as data;
// it is held to its own schema and to the OpenAPI document, replayed against the mock with an
// agent key (and a human key for the person's decision), and the READMEs are held to it.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Ajv2020 } from "ajv/dist/2020.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadDoc } from "./doc.js";
import { MockLevyrail, mockKey } from "./mock/server.js";

const text = (p: string) =>
  readFileSync(fileURLToPath(new URL(`../../${p}`, import.meta.url)), "utf8");

/** A poll: go on when every `go_when` field holds one of its values, stop when any `stop_when` does. */
interface Until {
  readonly go_when: Record<string, readonly string[]>;
  readonly stop_when: Record<string, readonly string[]>;
  readonly max_polls: number;
  readonly seconds_between: number;
}
interface Alternative {
  readonly when: string;
  readonly body: unknown;
}
interface Step {
  readonly id: string;
  readonly step?: number;
  readonly actor: "agent" | "human";
  readonly automate: boolean;
  readonly title: string;
  readonly during?: string;
  readonly method?: "GET" | "POST";
  readonly path?: string;
  readonly path_params?: Record<string, string>;
  readonly headers?: Record<string, string>;
  readonly body?: unknown;
  readonly keep?: Record<string, string>;
  readonly until?: Until;
  readonly alternatives?: readonly Alternative[];
}
interface Workflow {
  readonly inputs: Record<string, { readonly description: string; readonly example?: string }>;
  readonly steps: readonly Step[];
}

const FILE = "templates/sample-workflow.json";
const SCHEMA = "templates/sample-workflow.schema.json";
const READMES = { Make: "templates/make/README.md", Zapier: "templates/zapier/README.md" };
const wf = JSON.parse(text(FILE)) as Workflow;
const doc = loadDoc();
const ajv = new Ajv2020({ strict: false, allErrors: true, validateFormats: false });
ajv.addSchema(doc, "openapi");
const escape = (s: string) => s.replaceAll("~", "~0").replaceAll("/", "~1");
const calls = wf.steps.filter((s) => s.method !== undefined && s.path !== undefined);
const agentCalls = calls.filter((s) => s.actor === "agent");
const PLACEHOLDER = /\{\{([a-z_]+)\}\}/g;

/** Every `{{name}}` in a value, strings found anywhere inside it. */
const placeholders = (v: unknown): string[] =>
  typeof v === "string"
    ? [...v.matchAll(PLACEHOLDER)].map((m) => m[1] ?? "")
    : Array.isArray(v)
      ? v.flatMap(placeholders)
      : v !== null && typeof v === "object"
        ? Object.values(v).flatMap(placeholders)
        : [];

/** Fills every `{{name}}`; a name with no value is a mistake of the file, not an empty string. */
function fill(v: unknown, vars: Record<string, unknown>): unknown {
  if (typeof v === "string")
    return v.replace(PLACEHOLDER, (_, name: string) => {
      const got = vars[name];
      if (typeof got !== "string") throw new Error(`no value for {{${name}}}`);
      return got;
    });
  if (Array.isArray(v)) return v.map((x) => fill(x, vars));
  if (v !== null && typeof v === "object")
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x, vars)]));
  return v;
}

const pathOf = (s: Step, vars: Record<string, unknown>) =>
  (s.path ?? "").replace(/\{([a-z_]+)\}/g, (_, p: string) => {
    const got = vars[s.path_params?.[p] ?? ""];
    if (typeof got !== "string") throw new Error(`${s.id}: no value for {${p}}`);
    return encodeURIComponent(got);
  });

const pick = (body: unknown, field: string): unknown =>
  field === "$"
    ? body
    : field
        .split(".")
        .reduce<unknown>(
          (o, k) =>
            o !== null && typeof o === "object" ? (o as Record<string, unknown>)[k] : undefined,
          body,
        );

/** Every key in a value whose name ends in `micros`, with what it holds. */
const micros = (v: unknown): [string, unknown][] =>
  Array.isArray(v)
    ? v.flatMap(micros)
    : v !== null && typeof v === "object"
      ? Object.entries(v).flatMap(([k, x]) => [
          ...(k.endsWith("micros") ? [[k, x] as [string, unknown]] : []),
          ...micros(x),
        ])
      : [];

/** Values that stand in for what the API hands back, for the static checks of (a). */
const STAND_INS: Record<string, string> = {
  agent_key: mockKey("agent", 1),
  human_key: mockKey("human", 1),
  run_id: "8e03978e-40d5-43e8-bc93-6894a57f9324",
  expires_at: new Date(Date.now() + 86_400_000).toISOString(),
  action_id: "3f1c3c84-7d0a-4f43-9a58-6a3f0b9d2c11",
  snapshot_hash: "a".repeat(64),
  execution_token: "t".repeat(43),
};
const step = (id: string) => {
  const s = wf.steps.find((x) => x.id === id);
  if (s === undefined) throw new Error(`no step ${id}`);
  return s;
};
const examples = (): Record<string, string> => ({
  ...Object.fromEntries(
    Object.entries(wf.inputs).flatMap(([k, i]) =>
      i.example === undefined ? [] : [[k, i.example]],
    ),
  ),
  ...STAND_INS,
});

describe("(a) templates/sample-workflow.json is valid and matches the OpenAPI document", () => {
  it("is valid against its own schema", () => {
    const validate = new Ajv2020({ strict: true, allErrors: true }).compile(
      JSON.parse(text(SCHEMA)) as object,
    );
    expect(validate(wf), JSON.stringify(validate.errors)).toBe(true);
  });

  it("holds the six steps of the quickstart, in order, and the person's decision between 2 and 3", () => {
    const numbered = wf.steps.filter((s) => s.step !== undefined);
    expect(numbered.map((s) => s.step)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(
      numbered.map((s) => (s.method === undefined ? "work" : `${s.method} ${s.path ?? ""}`)),
    ).toEqual([
      "POST /v1/actions",
      "GET /v1/actions/{id}",
      "POST /v1/actions/{id}/execution-token",
      "work",
      "POST /v1/actions/{id}/result",
      "GET /v1/actions/{id}/receipt",
    ]);
    const human = wf.steps.filter((s) => s.actor === "human");
    expect(human.map((s) => `${s.method ?? ""} ${s.path ?? ""}`)).toEqual([
      "POST /v1/approvals/{action_id}/decision",
    ]);
    const at = (id: string) => wf.steps.findIndex((s) => s.id === id);
    for (const h of human) {
      // a person's step, never one for the tool to run, while step 2 waits
      expect(h.automate).toBe(false);
      expect(h.step).toBeUndefined();
      expect(at(h.id)).toBeGreaterThan(wf.steps.findIndex((s) => s.step === 2));
      expect(at(h.id)).toBeLessThan(wf.steps.findIndex((s) => s.step === 3));
      expect(wf.steps.find((s) => s.id === h.during)?.step).toBe(2);
    }
    expect(wf.steps.filter((s) => s.actor === "agent").every((s) => s.automate)).toBe(true);
  });

  it.each(calls.map((s) => [s.id, s] as const))(
    "%s: an operation of the document, Idempotency-Key exactly where it is required",
    (_, s) => {
      const op = doc.paths[s.path ?? ""]?.[(s.method ?? "").toLowerCase()];
      expect(op, `${s.method ?? ""} ${s.path ?? ""} is in the document`).toBeDefined();
      const params = (op?.parameters ?? []) as { name: string; in: string; required?: boolean }[];
      const keyed = params.some(
        (p) => p.in === "header" && p.name === "Idempotency-Key" && p.required,
      );
      const headers = Object.keys(s.headers ?? {});
      expect(headers.includes("Idempotency-Key"), "Idempotency-Key header").toBe(keyed);
      // the header is an RFC 9651 string, fixed per run: quotes, and a placeholder of the run
      if (keyed) expect(s.headers?.["Idempotency-Key"]).toMatch(/^"\{\{run_id\}\}-[a-z]+"$/);
      // ids are placeholders: every {param} of the path, and only those, names a kept value
      const inPath = params.filter((p) => p.in === "path").map((p) => p.name);
      expect(Object.keys(s.path_params ?? {}).sort()).toEqual(inPath.sort());
      expect([...(s.path ?? "").matchAll(/\{([a-z_]+)\}/g)].map((m) => m[1]).sort()).toEqual(
        inPath.sort(),
      );
      // the key of the step's actor, and nothing about the tenant (it comes from the key)
      const who = s.actor === "agent" ? "agent_key" : "human_key";
      expect(s.headers?.Authorization).toBe(`Bearer {{${who}}}`);
      expect(JSON.stringify([s.headers, s.body])).not.toMatch(/org_id|client_id|agent_id|tenant/);
      // the body, filled with example values, is one the operation takes
      const media = s.body === undefined ? undefined : "application/json";
      if (op?.requestBody?.required === true) expect(s.body, "a body").toBeDefined();
      expect(s.headers?.["Content-Type"]).toBe(media);
      if (s.body !== undefined) {
        const validate = ajv.compile({
          $ref: `openapi#/paths/${escape(s.path ?? "")}/${(s.method ?? "").toLowerCase()}/requestBody/content/${escape("application/json")}/schema`,
        });
        const body = fill(s.body, examples());
        expect(validate(body), JSON.stringify(validate.errors)).toBe(true);
        // an alternative body (e.g. a cost that is not known) is one the operation takes too
        for (const alt of s.alternatives ?? []) {
          const other = fill(alt.body, examples());
          expect(validate(other), `${alt.when}: ${JSON.stringify(validate.errors)}`).toBe(true);
          expect(JSON.stringify(alt.body)).not.toMatch(/org_id|client_id|agent_id|tenant/);
        }
      } else expect(s.alternatives, "an alternative body needs a body").toBeUndefined();
    },
  );

  it("goes on from the wait only once: AUTHORIZED and execution NOT_STARTED (hard rule 5)", () => {
    const polls = wf.steps.filter((s) => s.until !== undefined);
    expect(polls.map((s) => s.id)).toEqual(["wait_for_approval"]);
    // after the token is issued the execution is no longer NOT_STARTED, so a second pass of a loop
    // stops instead of taking a second token or doing the work again
    expect(polls[0]?.until?.go_when).toEqual({
      "status.authorization": ["AUTHORIZED"],
      "status.execution": ["NOT_STARTED"],
    });
  });

  it("stops the wait on every final authorization state and on any started execution", () => {
    const status = doc.components.schemas.ActionStatusV1 as {
      properties: { status: { properties: Record<string, { enum: string[] }> } };
    };
    const enums = status.properties.status.properties;
    const stop = wf.steps.find((s) => s.until !== undefined)?.until?.stop_when;
    expect(enums.authorization?.enum).toContain("INVALIDATED");
    expect([...(stop?.["status.authorization"] ?? [])].sort()).toEqual(
      (enums.authorization?.enum ?? [])
        .filter((v) => !["PENDING", "AUTHORIZED"].includes(v))
        .sort(),
    );
    expect([...(stop?.["status.execution"] ?? [])].sort()).toEqual(
      (enums.execution?.enum ?? []).filter((v) => v !== "NOT_STARTED").sort(),
    );
  });

  it("offers a cost that is not known as {state: unknown}, never empty items (spec §4.3)", () => {
    const alts = step("report_result").alternatives ?? [];
    const unknown = alts.find((a) => JSON.stringify(a.body).includes('"state":"unknown"'));
    expect(unknown, "the unknown-cost body").toBeDefined();
    expect((unknown?.body as { cost: unknown }).cost).toEqual({ state: "unknown" });
    expect(JSON.stringify(alts)).not.toContain('"items":[]');
  });

  it("names only values it has: inputs, or what an earlier step keeps", () => {
    const known = new Set(Object.keys(wf.inputs));
    for (const s of wf.steps) {
      const used = [...placeholders([s.headers, s.body]), ...Object.values(s.path_params ?? {})];
      for (const name of used) expect(known.has(name), `${s.id} uses ${name}`).toBe(true);
      for (const name of Object.keys(s.keep ?? {})) known.add(name);
    }
  });

  it("writes money as a decimal string of micro-units, never a number (CLAUDE.md rule 1)", () => {
    const found = wf.steps.flatMap((s) => micros(s.body));
    expect(found.length).toBeGreaterThan(0);
    for (const [k, v] of found) expect(typeof v, k).toBe("string");
    for (const [k, v] of micros(
      fill(
        wf.steps.map((s) => s.body),
        examples(),
      ),
    ))
      expect(v, k).toMatch(/^(0|[1-9][0-9]*)$/);
  });
});

// ------------------------------------------------------------------------------------- replay

interface Answer {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

async function send(base: string, s: Step, vars: Record<string, unknown>): Promise<Answer> {
  const res = await fetch(`${base}${pathOf(s, vars)}`, {
    method: s.method ?? "GET",
    headers: fill(s.headers ?? {}, vars) as Record<string, string>,
    ...(s.body === undefined ? {} : { body: JSON.stringify(fill(s.body, vars)) }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

type Verdict = "go" | "stop" | "wait";
const verdict = (u: Until, body: unknown): Verdict =>
  Object.entries(u.go_when).every(([f, vs]) => vs.includes(String(pick(body, f))))
    ? "go"
    : Object.entries(u.stop_when).some(([f, vs]) => vs.includes(String(pick(body, f))))
      ? "stop"
      : "wait";

interface ReplayOptions {
  /** Bodies sent instead of the file's, by step id (e.g. a person who rejects). */
  readonly bodies?: Record<string, unknown>;
  /** The wait may end in a stop: the steps after it are then not run. */
  readonly mayStop?: boolean;
}

/** Runs the file's steps in order; the person's steps run while the step they wait on polls. */
async function replay(base: string, inputs: Record<string, string>, opts: ReplayOptions = {}) {
  const vars: Record<string, unknown> = { ...inputs };
  const seen: { id: string; status: number }[] = [];
  const keep = (s: Step, a: Answer) => {
    for (const [name, field] of Object.entries(s.keep ?? {})) {
      const v = pick(a.body, field);
      expect(v, `${s.id} keeps ${name}`).toBeDefined();
      vars[name] = v;
    }
  };
  const run = async (s: Step) => {
    const body = opts.bodies?.[s.id];
    const a = await send(base, body === undefined ? s : { ...s, body }, vars);
    seen.push({ id: s.id, status: a.status });
    expect(a.status, `${s.id}: ${JSON.stringify(a.body)}`).toBeGreaterThanOrEqual(200);
    expect(a.status, `${s.id}: ${JSON.stringify(a.body)}`).toBeLessThan(300);
    keep(s, a);
    return a;
  };
  let ended: Verdict = "go";
  for (const s of wf.steps) {
    if (s.actor === "human" || s.method === undefined) continue;
    if (s.until === undefined) {
      await run(s);
      continue;
    }
    let reached = false;
    for (let poll = 1; poll <= s.until.max_polls && ended !== "stop" && !reached; poll += 1) {
      const a = await run(s);
      ended = verdict(s.until, a.body);
      reached = ended === "go";
      // the person decides while the agent waits (with a human key, never the agent's)
      if (ended === "wait" && poll === 1)
        for (const h of wf.steps.filter((x) => x.during === s.id)) await run(h);
    }
    if (opts.mayStop === true && ended === "stop") break;
    expect(reached, `${s.id}: ${JSON.stringify(s.until.go_when)}`).toBe(true);
  }
  return { vars, seen, ended };
}

let mock: MockLevyrail;
let url: string;
beforeAll(async () => {
  mock = new MockLevyrail();
  url = await mock.start();
});
afterAll(async () => {
  await mock.stop();
});

const inputsFor = (agent: number): Record<string, string> => ({
  ...Object.fromEntries(
    Object.entries(wf.inputs).flatMap(([k, i]) =>
      i.example === undefined ? [] : [[k, i.example]],
    ),
  ),
  agent_key: mockKey("agent", agent),
  human_key: mockKey("human", agent),
  run_id: randomUUID(),
  provider_request_id: `req_${randomUUID()}`,
  expires_at: new Date(Date.now() + 86_400_000).toISOString(),
});

describe("(b) the steps of the file, replayed against the mock", () => {
  it("runs the six steps with an agent key, the decision with a human key, and ends with a receipt", async () => {
    const { vars, seen } = await replay(url, inputsFor(1));
    expect(seen.map((s) => s.id)).toEqual([
      "propose",
      "wait_for_approval",
      "approve",
      "wait_for_approval",
      "execution_token",
      "report_result",
      "receipt",
    ]);
    const receipt = vars.receipt as {
      action_id: string;
      authorization: { status: string };
      execution: { status: string };
      evidence_level: string | null;
      cost: unknown;
    };
    expect(receipt.action_id).toBe(vars.action_id);
    expect(receipt.authorization.status).toBe("AUTHORIZED");
    expect(receipt.execution.status).toBe("SUCCEEDED");
    // the agent's word, never verified (hard rule 6)
    expect(receipt.evidence_level).toBe("self_reported");
    expect(receipt.cost).toBeDefined();
    // the agent's key decided nothing: the only decision came with the human key
    const decisions = mock.requests.filter((r) => r.path.startsWith("/v1/approvals/"));
    expect(decisions.map((r) => r.headers.authorization)).toEqual([
      `Bearer ${mockKey("human", 1)}`,
    ]);
  });

  it("keeps two agents apart: another agent's key does not find the action", async () => {
    const { vars } = await replay(url, inputsFor(1));
    const other = await send(url, step("receipt"), { ...vars, agent_key: mockKey("agent", 2) });
    expect(other.status).toBe(404);
    const own = await replay(url, inputsFor(2));
    expect(own.vars.action_id).not.toBe(vars.action_id);
  });

  it("a resend with the same key and body gets the first answer; a changed body gets the conflict", async () => {
    const inputs = inputsFor(1);
    const { vars } = await replay(url, inputs);
    const propose = step("propose");
    const same = await send(url, propose, vars);
    expect(same.status).toBe(200);
    expect(same.body.action_id).toBe(vars.action_id);
    const changed = await send(url, propose, { ...vars, amount_micros: "250001" });
    expect(changed.status).toBe(409);
    expect(changed.body.code).toBe("idempotency_key_mismatch");

    const report = step("report_result");
    expect((await send(url, report, vars)).status).toBe(200);
    const other = await send(url, report, { ...vars, outcome: "failed" });
    expect(other.status).toBe(409);
    expect(other.body.code).toBe("idempotency_key_mismatch");
  });

  it("a second pass of the wait after the token stops: steps 3 to 6 cannot run twice", async () => {
    const wait = step("wait_for_approval");
    const until = wait.until as Until;
    const inputs = inputsFor(1);
    const vars: Record<string, unknown> = { ...inputs };
    const p = await send(url, step("propose"), vars);
    vars.action_id = p.body.action_id;
    vars.snapshot_hash = p.body.snapshot_hash;
    expect(verdict(until, (await send(url, wait, vars)).body)).toBe("wait");
    await send(url, step("approve"), vars);
    expect(verdict(until, (await send(url, wait, vars)).body)).toBe("go");
    const t = await send(url, step("execution_token"), vars);
    expect(t.status).toBe(201);
    // a loop's next pass reads AUTHORIZED still, but the execution has started: stop
    const again = await send(url, wait, vars);
    expect((again.body.status as Record<string, string>).authorization).toBe("AUTHORIZED");
    expect(verdict(until, again.body)).toBe("stop");
    vars.execution_token = t.body.execution_token;
    expect((await send(url, step("report_result"), vars)).status).toBe(201);
    expect(verdict(until, (await send(url, wait, vars)).body)).toBe("stop");
  });

  it("a person who rejects stops the wait, and no token is asked for", async () => {
    const { vars, seen, ended } = await replay(url, inputsFor(1), {
      bodies: { approve: { decision: "reject", snapshot_hash: "{{snapshot_hash}}" } },
      mayStop: true,
    });
    expect(ended).toBe("stop");
    expect(seen.map((s) => s.id)).toEqual([
      "propose",
      "wait_for_approval",
      "approve",
      "wait_for_approval",
    ]);
    expect(vars.authorization).toBe("REJECTED");
  });

  it("takes the unknown-cost body of step 5 and leaves the cost pending, never 0", async () => {
    const alt = (step("report_result").alternatives ?? []).find((a) =>
      JSON.stringify(a.body).includes('"state":"unknown"'),
    );
    const { vars } = await replay(
      url,
      { ...inputsFor(1), outcome: "unknown" },
      {
        bodies: { report_result: alt?.body },
      },
    );
    const receipt = vars.receipt as {
      execution: { status: string };
      cost: { total: { state: string } };
    };
    expect(receipt.execution.status).toBe("UNKNOWN");
    expect(receipt.cost.total.state).toBe("pending");
  });
});

// ------------------------------------------------------------------------------------ READMEs

const NOT_TESTED = (tool: string) =>
  `Not tested inside ${tool}. These steps are replayed against a mock of the API; check them in your own account.`;
/** `/v1/...` with every `{x}` or `{{x}}` segment made one shape, so a URL and a path compare. */
const shape = (p: string) => p.replace(/\{\{?[a-z_]+\}?\}/g, "{}").replace(/[.,:;]+$/, "");
const filePaths = new Set(calls.map((s) => shape(s.path ?? "")));

describe.each(Object.entries(READMES))("(c) the %s README", (tool, file) => {
  const md = text(file);

  it("starts with the sentence that it is not tested inside the tool", () => {
    expect(md.split("\n").slice(0, 5).join(" ")).toContain(NOT_TESTED(tool));
  });

  it("mentions every agent step's method and path", () => {
    for (const s of agentCalls) expect(md, s.id).toContain(`${s.method ?? ""} ${s.path ?? ""}`);
  });

  it("mentions no path the file does not have", () => {
    const named = [...md.matchAll(/\/v1\/[A-Za-z0-9_{}/-]*/g)].map((m) => shape(m[0]));
    expect(named.length).toBeGreaterThan(0);
    for (const p of named) expect(filePaths.has(p), p).toBe(true);
  });

  it('never says "official", "certified" or "supports every", except to say it is not so', () => {
    const sentences = md.split(/(?<=[.!?])\s+|\n\s*\n/);
    for (const s of sentences)
      if (/official|certified|supports every/i.test(s))
        expect(s, s).toMatch(/\b(not|no|never|nor)\b/i);
  });

  /** The README's text under "## Step n", up to the next heading of that level. */
  const section = (n: number) =>
    md.split(/^## /m).find((part) => part.startsWith(`Step ${String(n)}:`)) ?? "";
  const sentences = md.split(/(?<=[.!?])\s+|\n\s*\n/);

  it("shows each step's body exactly as the file has it, and only those (header, field, money)", () => {
    const blocks = [...md.matchAll(/```json\n([\s\S]*?)```/g)].map(
      (m) => JSON.parse(m[1] ?? "") as unknown,
    );
    const bodies = agentCalls.flatMap((s) =>
      s.body === undefined ? [] : [s.body, ...(s.alternatives ?? []).map((a) => a.body)],
    );
    for (const b of blocks) expect(bodies, JSON.stringify(b)).toContainEqual(b);
    for (const b of bodies) expect(blocks, JSON.stringify(b)).toContainEqual(b);
    // no `amount_micros: 250000`, quoted or not, outside a body either
    expect(md).not.toMatch(/"?[a-z_]*micros"?\s*:\s*[0-9]/);
  });

  it("sends the file's Idempotency-Key in each keyed step and nowhere else", () => {
    const keys = new Set(calls.flatMap((s) => s.headers?.["Idempotency-Key"] ?? []));
    for (const m of md.matchAll(/Idempotency-Key: ([^`\n,]+)/g)) expect(keys, m[0]).toContain(m[1]);
    for (const s of agentCalls) {
      const part = section(s.step ?? 0);
      expect(part, `a section for step ${String(s.step)}`).not.toBe("");
      expect(part, s.id).toContain(`Authorization: ${s.headers?.Authorization ?? ""}`);
      const key = s.headers?.["Idempotency-Key"];
      if (key === undefined) expect(part, s.id).not.toContain("Idempotency-Key");
      else expect(part, s.id).toContain(`Idempotency-Key: ${key}`);
    }
  });

  it("sets nothing about the tenant, and never approves with the agent's key", () => {
    expect(md).not.toMatch(/org_id|client_id|agent_id|tenant_id/);
    for (const s of sentences)
      if (/approv|decision|decide/i.test(s) && s.includes("{{agent_key}}"))
        expect(s, s).toMatch(/\b(not|no|never)\b/i);
  });

  it("goes on from the wait only on AUTHORIZED and NOT_STARTED, once, and names every stop", () => {
    const until = step("wait_for_approval").until as Until;
    for (const [field, values] of Object.entries({ ...until.go_when, ...until.stop_when })) {
      expect(md, field).toContain(`\`${field}\``);
      for (const v of values) expect(md, `${field} ${v}`).toContain(`\`${v}\``);
    }
    expect(md).toMatch(/never put\s+step\s+4\s+inside\s+a\s+loop/i);
    // the go condition is one statement with both fields, not two facts far apart
    const go = Object.entries(until.go_when)
      .map(([field, values]) => `\`${field}\` is ${values.map((v) => `\`${v}\``).join(" or ")}`)
      .join(" **and** ");
    expect(md.replace(/\s+/g, " ")).toContain(`only when ${go}`);
    expect(md).toMatch(/at most 20/i);
  });

  it("says what to send when the cost is not known", () => {
    expect(md).toMatch(/never[^.]*`"items": \[\]`/i);
  });

  it("keeps run_id per business event: a new run_id is a second proposal", () => {
    expect(md).not.toMatch(/`uuid`/);
    expect(md).toMatch(/run_id[^.]*trigger/i);
    expect(md).toMatch(/second proposal/i);
    expect(md).toMatch(/same `run_id`/i);
  });

  it("retries a keyed call only after a timeout, a 5xx or a 429, never another 4xx", () => {
    expect(md).toMatch(/timeout[^.]*5xx[^.]*429/i);
    expect(md).toMatch(/other 4xx/i);
  });

  it("holds no key: only the {{agent_key}} placeholder", () => {
    expect(md).not.toMatch(/lr_(test|live)_[A-Za-z0-9]/);
    for (const m of md.matchAll(/Bearer\s+(\S+)/g)) expect(m[1]).toMatch(/^\{\{agent_key\}\}/);
    expect(md).toContain("{{agent_key}}");
  });
});
