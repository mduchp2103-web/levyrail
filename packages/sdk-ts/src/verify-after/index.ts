/**
 * `createVerifyAfter`: the options of ADR-033 §2.2 checked once, and the runs it opens. The same
 * as the Python core's `create_verify_after`.
 *
 * The key comes from configuration (an option the developer fills from an environment variable),
 * never from the model or a tool's arguments; the tenant comes from the key on the server (rule 2).
 * Each run gets its own port, so two keys or two orgs never share state.
 */
import { createClient } from "../client.js";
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
   * 0 means "no write needed": a run with no mapped call then passes with nothing verified, so show
   * that as "no write", never as a verified run.
   */
  readonly minVerified?: number;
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
const isPort = (v: unknown): v is VerificationsPort =>
  typeof v === "object" && v !== null && typeof (v as VerificationsPort).create === "function";

function portOf(apiKey: string, baseUrl: string | undefined): VerificationsPort {
  const client = createClient(baseUrl === undefined ? { apiKey } : { apiKey, baseUrl }) as {
    verifications?: VerificationsPort;
  };
  if (client.verifications === undefined)
    throw new TypeError("this version of @levyrail/sdk has no verifications client (ADR-032)");
  return client.verifications;
}

/** The configuration of the core: the map, the options, the port. `run()` opens a run. */
export class VerifyAfter {
  private readonly o: Required<
    Pick<
      VerifyAfterOptions,
      | "source"
      | "unmapped"
      | "gate"
      | "minVerified"
      | "onNoVerdict"
      | "maxGateRounds"
      | "sinceMarginMs"
      | "waitMs"
      | "now"
    >
  >;
  private readonly tools: Readonly<Record<string, MappedTool>>;
  private readonly readOnly: readonly string[];
  private readonly apiKey: string | undefined;
  private readonly baseUrl: string | undefined;
  private readonly verifications: VerifyAfterOptions["verifications"];

  constructor(options: VerifyAfterOptions) {
    const tools: unknown = options.tools;
    if (typeof tools !== "object" || tools === null || Array.isArray(tools))
      throw new RangeError("tools must map a tool name to its map");
    for (const [name, t] of Object.entries(options.tools))
      if (typeof t.type !== "string" || t.type === "" || typeof t.expected !== "function")
        throw new RangeError(`tool ${name}: type and expected are required`);
    const readOnly: unknown = options.readOnly;
    if (readOnly !== undefined && !Array.isArray(readOnly))
      throw new RangeError("readOnly must be a list of tool names");
    if (options.apiKey === undefined && options.verifications === undefined)
      throw new RangeError("an apiKey (from your configuration) or a verifications port");
    if (
      options.apiKey !== undefined &&
      (typeof options.apiKey !== "string" || options.apiKey === "")
    )
      throw new RangeError("apiKey must be a non-empty string");
    this.tools = { ...options.tools };
    this.readOnly = [...(options.readOnly ?? [])];
    this.apiKey = options.apiKey;
    this.baseUrl = options.baseUrl;
    this.verifications = options.verifications;
    this.o = {
      source: oneOf(options.source ?? "sdk_ts", "source", SOURCES),
      unmapped: oneOf(options.unmapped ?? "allow", "unmapped", ["allow", "block"] as const),
      gate: oneOf(options.gate ?? "required", "gate", GATES),
      minVerified: whole(options.minVerified ?? 1, "minVerified", 0, 1_000),
      onNoVerdict: oneOf(options.onNoVerdict ?? "closed", "onNoVerdict", ON_NO_VERDICT),
      maxGateRounds: whole(options.maxGateRounds ?? 2, "maxGateRounds", 0, 10),
      // checked, with waitMs, when a run is made
      sinceMarginMs: options.sinceMarginMs ?? 60_000,
      waitMs: options.waitMs ?? 10_000,
      now: options.now ?? (() => Date.now()),
    };
  }

  /** Never the key. */
  toString(): string {
    return `VerifyAfter(tools=${Object.keys(this.tools).sort().join(",")}, gate=${this.o.gate})`;
  }

  /**
   * One run: its own ledger and its own port. `runId` is the framework's own run or thread id where
   * it has one. `apiKey` replaces the configured key for this run (a multi-tenant host), and needs
   * `verifications` to be a function of the key or absent.
   */
  run(options: { runId?: string; apiKey?: string; context?: unknown } = {}): Run {
    const key = options.apiKey ?? this.apiKey;
    let port: VerificationsPort;
    const given = this.verifications;
    if (typeof given === "function") {
      if (key === undefined) throw new RangeError("this run has no apiKey");
      port = given(key);
    } else if (given === undefined) {
      if (key === undefined) throw new RangeError("this run has no apiKey");
      port = portOf(key, this.baseUrl);
    } else {
      if (options.apiKey !== undefined)
        throw new RangeError("apiKey per run needs a verifications function, not one port");
      port = given;
    }
    if (!isPort(port)) throw new TypeError("verifications must have create and get");
    return new Run({
      port,
      tools: this.tools,
      runId: newRunId(options.runId),
      context: options.context ?? {},
      readOnly: this.readOnly,
      ...this.o,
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
