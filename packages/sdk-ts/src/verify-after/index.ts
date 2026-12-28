/**
 * `createVerifyAfter`: the options of ADR-033 §2.2 checked once, and the runs it opens. The same
 * as the Python core's `create_verify_after`.
 *
 * The key comes from configuration (an option the developer fills from an environment variable),
 * never from the model or a tool's arguments; the tenant comes from the key on the server (rule 2).
 * Each run gets its own ledger, and its own client unless you pass one port, so two keys or two
 * orgs never share state.
 */
import { createClient } from "../client.js";
import { checkBaseUrl } from "../transport.js";
import { GATES, ON_NO_VERDICT, type GateMode, type OnNoVerdict } from "./gate.js";
import { Run, newRunId, type MappedTool, type VerificationsPort } from "./run.js";

/** ADR-032 §3.2: the values of `external.source`. */
export const SOURCES = [
  "api",
  "mcp",
  "n8n",
  "sdk_ts",
  "sdk_python",
  "x402",
  "langchain",
  "openai_agents",
  "vercel_ai",
  "claude_agent_sdk",
  "other",
] as const;
export type Source = (typeof SOURCES)[number];

export interface VerifyAfterOptions {
  readonly tools: Readonly<Record<string, MappedTool>>;
  /** From your configuration (an environment variable), never from the model. */
  readonly apiKey?: string;
  /** One port, or a function of the key that makes one (a multi-tenant host). */
  readonly verifications?: VerificationsPort | ((apiKey: string) => VerificationsPort);
  readonly baseUrl?: string;
  readonly source?: Source;
  readonly unmapped?: "allow" | "block";
  readonly readOnly?: readonly string[];
  readonly gate?: GateMode;
  /**
   * The `VERIFIED` writes a run needs to pass the gate: a whole number from 0 to 1000, default 1.
   * It counts writes, not objects: creating a page and updating it are two.
   * 0 means "no write needed": a run with no mapped call then passes with nothing verified, so show
   * that as "no write", never as a verified run.
   */
  readonly minVerified?: number;
  /**
   * `closed` (default): a call that was not checked fails the gate. `open`: it does not when Levyrail
   * could not be reached or gave no answer after the retries. A `429` (a spent quota, or too many
   * requests) fails the gate in both modes: an agent can cause one itself.
   */
  readonly onNoVerdict?: OnNoVerdict;
  readonly maxGateRounds?: number;
  readonly sinceMarginMs?: number;
  readonly waitMs?: number;
  readonly now?: () => number;
}

const oneOf = <T extends string>(v: unknown, name: string, allowed: readonly T[]): T => {
  if (typeof v !== "string" || !(allowed as readonly string[]).includes(v))
    throw new RangeError(`${name} must be one of ${allowed.join(", ")}`);
  return v as T;
};
const whole = (v: unknown, name: string, low: number, high: number): number => {
  if (typeof v !== "number" || !Number.isInteger(v) || v < low || v > high)
    throw new RangeError(`${name} must be a whole number from ${String(low)} to ${String(high)}`);
  return v;
};
const millis = (v: unknown, name: string, high: number, label: string): number => {
  if (typeof v !== "number" || !(v >= 0 && v <= high))
    throw new RangeError(`${name} must be a number of milliseconds from 0 to ${label}`);
  return v;
};
const isPort = (v: unknown): v is VerificationsPort =>
  typeof v === "object" &&
  v !== null &&
  typeof (v as VerificationsPort).create === "function" &&
  typeof (v as VerificationsPort).get === "function";
/** A key as Python's `_check_key`: a non-empty string, printable, no space. Never echoed. */
function checkKey(v: unknown, name: string): string {
  // eslint-disable-next-line no-control-regex
  if (typeof v !== "string" || v === "" || /[\s\u0000-\u001f\u007f]/.test(v))
    throw new RangeError(`${name} must be a non-empty string without spaces`);
  return v;
}
const OPTION_NAMES: ReadonlySet<string> = new Set([
  "tools",
  "apiKey",
  "verifications",
  "baseUrl",
  "source",
  "unmapped",
  "readOnly",
  "gate",
  "minVerified",
  "onNoVerdict",
  "maxGateRounds",
  "sinceMarginMs",
  "waitMs",
  "now",
]);
const RUN_OPTION_NAMES: ReadonlySet<string> = new Set(["runId", "apiKey", "context"]);

function checkTools(tools: unknown): Readonly<Record<string, MappedTool>> {
  if (
    typeof tools !== "object" ||
    tools === null ||
    Array.isArray(tools) ||
    Object.getPrototypeOf(tools) !== Object.prototype ||
    Object.keys(tools).length === 0
  )
    throw new RangeError("tools must map at least one tool name to its map");
  for (const [name, t] of Object.entries(tools as Record<string, unknown>)) {
    if (typeof t !== "object" || t === null)
      throw new RangeError(`tool ${name}: a map is required`);
    const m = t as Record<string, unknown>;
    if (typeof m.type !== "string" || m.type.trim() === "" || typeof m.expected !== "function")
      throw new RangeError(`tool ${name}: type and expected are required`);
    for (const field of ["objectId", "account"])
      if (m[field] !== undefined && typeof m[field] !== "function")
        throw new RangeError(`tool ${name}: ${field} must be a function or absent`);
    if (m.allowRepeat !== undefined && typeof m.allowRepeat !== "boolean")
      throw new RangeError(`tool ${name}: allowRepeat must be true or false`);
  }
  return { ...(tools as Record<string, MappedTool>) };
}

function portOf(apiKey: string, baseUrl: string | undefined): VerificationsPort {
  const client = createClient(baseUrl === undefined ? { apiKey } : { apiKey, baseUrl }) as {
    verifications?: VerificationsPort;
  };
  if (client.verifications === undefined)
    throw new TypeError("this version of the Levyrail SDK has no verifications client (ADR-032)");
  return client.verifications;
}

/**
 * The configuration of the core: the map, the options, the port. `run()` opens a run. Every option
 * is checked here, once, so a typo cannot weaken the gate later. The key is held in an ES private
 * field: `toString`, `JSON.stringify` and `util.inspect` never show it.
 */
export class VerifyAfter {
  readonly #o: {
    readonly source: Source;
    readonly unmapped: "allow" | "block";
    readonly gate: GateMode;
    readonly minVerified: number;
    readonly onNoVerdict: OnNoVerdict;
    readonly maxGateRounds: number;
    readonly sinceMarginMs: number;
    readonly waitMs: number;
    readonly now: () => number;
  };
  readonly #tools: Readonly<Record<string, MappedTool>>;
  readonly #readOnly: readonly string[];
  readonly #apiKey: string | undefined;
  readonly #baseUrl: string | undefined;
  readonly #verifications: VerifyAfterOptions["verifications"];

  constructor(options: VerifyAfterOptions) {
    const given: unknown = options;
    if (typeof given !== "object" || given === null)
      throw new RangeError("createVerifyAfter takes one options object");
    for (const k of Object.keys(given))
      if (!OPTION_NAMES.has(k)) throw new TypeError(`unknown option: ${k.slice(0, 40)}`);
    this.#tools = checkTools(options.tools);
    const readOnly: unknown = options.readOnly ?? [];
    if (!Array.isArray(readOnly) || !readOnly.every((n) => typeof n === "string"))
      throw new RangeError("readOnly must be a list of tool names");
    this.#readOnly = [...readOnly];
    const v: unknown = options.verifications;
    if (v !== undefined) {
      if (typeof v === "object" && v !== null) {
        if (!isPort(v))
          throw new RangeError("verifications must have create(body, options) and get(id)");
        if (options.apiKey !== undefined || options.baseUrl !== undefined)
          throw new RangeError("apiKey and baseUrl are for the client: a port is already built");
      } else if (typeof v !== "function")
        throw new RangeError("verifications must be a client port or a function of the key");
    }
    if (options.apiKey === undefined && v === undefined)
      throw new RangeError("an apiKey (from your configuration) or a verifications port");
    this.#apiKey = options.apiKey === undefined ? undefined : checkKey(options.apiKey, "apiKey");
    if (options.baseUrl !== undefined) {
      if (typeof options.baseUrl !== "string") throw new TypeError("baseUrl must be a string");
      checkBaseUrl(options.baseUrl);
    }
    this.#baseUrl = options.baseUrl;
    this.#verifications = options.verifications;
    const now: unknown = options.now ?? (() => Date.now());
    if (typeof now !== "function")
      throw new RangeError("now must be a function returning milliseconds");
    this.#o = {
      source: oneOf(options.source ?? "sdk_ts", "source", SOURCES),
      unmapped: oneOf(options.unmapped ?? "allow", "unmapped", ["allow", "block"] as const),
      gate: oneOf(options.gate ?? "required", "gate", GATES),
      minVerified: whole(options.minVerified ?? 1, "minVerified", 0, 1_000),
      onNoVerdict: oneOf(options.onNoVerdict ?? "closed", "onNoVerdict", ON_NO_VERDICT),
      maxGateRounds: whole(options.maxGateRounds ?? 2, "maxGateRounds", 0, 10),
      sinceMarginMs: millis(
        options.sinceMarginMs ?? 60_000,
        "sinceMarginMs",
        86_400_000,
        "one day",
      ),
      waitMs: millis(options.waitMs ?? 10_000, "waitMs", 10_000, "10000"),
      now: now as () => number,
    };
  }

  /** Never the key. */
  toString(): string {
    return `VerifyAfter(tools=${Object.keys(this.#tools).sort().join(",")}, gate=${this.#o.gate})`;
  }

  /** Never the key: the same text as `toString`. */
  toJSON(): string {
    return this.toString();
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return this.toString();
  }

  /**
   * One run: its own ledger and its own port. `runId` is the framework's own run or thread id where
   * it has one. `apiKey` replaces the configured key for this run (a multi-tenant host), and needs
   * `verifications` to be a function of the key or absent. Given, it must be a valid key: an
   * `undefined`, `null` or empty one is refused, never replaced by the configured key (rule 2).
   */
  run(options: { runId?: string; apiKey?: string; context?: unknown } = {}): Run {
    for (const k of Object.keys(options))
      if (!RUN_OPTION_NAMES.has(k)) throw new TypeError(`unknown run option: ${k.slice(0, 40)}`);
    const perRun = Object.prototype.hasOwnProperty.call(options, "apiKey");
    const key = perRun ? checkKey(options.apiKey, "apiKey") : this.#apiKey;
    let port: unknown;
    const given = this.#verifications;
    if (typeof given === "function") {
      if (key === undefined) throw new RangeError("this run has no apiKey");
      port = given(key);
    } else if (given === undefined) {
      if (key === undefined) throw new RangeError("this run has no apiKey");
      port = portOf(key, this.#baseUrl);
    } else {
      if (perRun)
        throw new RangeError("apiKey per run needs a verifications function, not one port");
      port = given;
    }
    if (!isPort(port)) throw new TypeError("verifications must have create and get");
    return new Run({
      port,
      tools: this.#tools,
      runId: newRunId(options.runId),
      context: options.context ?? {},
      readOnly: this.#readOnly,
      ...this.#o,
    });
  }
}

/** The entry of ADR-033 §2.2: `createVerifyAfter({ apiKey, tools: {...}, gate })`. */
export const createVerifyAfter = (options: VerifyAfterOptions): VerifyAfter =>
  new VerifyAfter(options);

export { LevyrailGateError } from "./gate.js";
export type { CallState, GateMode, GateResult, OnNoVerdict } from "./gate.js";
export type { Call, MappedTool, Refusal, VerificationsPort } from "./run.js";
export { Run } from "./run.js";
export type { Outcome, Verdict } from "./text.js";
