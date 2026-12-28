/**
 * The run handle of the verify-after core (docs/adr/ADR-033 §2.2, §2.3), the same as the Python
 * core's `levyrail.verify_after._run`.
 *
 * A run owns the ledger of its calls, so two runs, two keys or two orgs never share state. Each
 * mapped call goes `before` (record `since` and the call id, no network), the tool runs once, then
 * `after` (one `POST /v1/verifications`). `after` never throws into the tool. The core calls only
 * the two verification routes, which are reads at the source (rule 5): it never runs a tool again,
 * and it never sends a second verification for the same attempt.
 */
import { LevyrailError, LevyrailNetworkError } from "../errors.js";
import { canonicalize } from "../receipt/canonicalize.js";
import {
  ON_NO_VERDICT,
  GATES,
  LevyrailGateError,
  OPEN_REASONS,
  RETRY_REASONS,
  type CallState,
  type GateMode,
  type GateResult,
  type OnNoVerdict,
} from "./gate.js";
import * as text from "./text.js";
import type { Outcome } from "./text.js";

/** The two calls of ADR-032 that the core makes (`client.verifications` has them). */
export interface VerificationsPort {
  create(body: Record<string, unknown>, options: { idempotencyKey: string }): Promise<unknown>;
  get(verificationId: string): Promise<unknown>;
}

/** One mapped write tool (ADR-033 §2.2). Nothing is guessed from a tool's name. */
export interface MappedTool {
  /** An ADR-032 verifiable type, e.g. `notion.create_page`. */
  readonly type: string;
  /** Builds ADR-032's `expected` from the tool's arguments and its result. Pure: it calls nothing. */
  readonly expected: (args: unknown, result: unknown) => Record<string, unknown>;
  /** The provider's id, for a type whose object id comes from the caller. */
  readonly objectId?: (args: unknown, result: unknown) => string | null | undefined;
  /** A connector account id from the run's context, never from the arguments. */
  readonly account?: (context: unknown) => string | null | undefined;
  /** Turn the repeat guard off for a tool whose repeat is harmless. */
  readonly allowRepeat?: boolean;
}

/** A call the wrapper refuses before the tool runs: `blocked` (unmapped) or `repeat`. */
export interface Refusal {
  readonly kind: "blocked" | "repeat";
  readonly message: string;
}

/** One ledger entry: a mapped call, its attempt and its latest outcome. */
export interface Call {
  readonly tool: string;
  readonly callId: string;
  since: string;
  attempt: number;
  readonly traceId: string | null;
  outcome: Outcome | null;
  /** `after` or `toolFailed` has taken this call: a second one changes nothing. */
  started: boolean;
  /** The outcomes of earlier attempts: they stay on the handle (ADR-033 §2.4, supersession). */
  readonly history: Outcome[];
}

class MapError extends Error {}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** A real number of milliseconds in `[0, high]`: not NaN, not a string. */
const ms = (v: unknown, high: number): v is number => typeof v === "number" && v >= 0 && v <= high;
/** A whole number in `[0, high]`: not NaN, not Infinity, not a fraction. */
const whole = (v: unknown, high: number): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= high;

/**
 * The exact arguments as one string (the repeat guard compares exact arguments, §2.4). It never
 * throws and never puts content in an error: arguments that cannot be keyed all share one key, so
 * the guard refuses a repeat of such a call, the safe side of rule 5.
 */
export function argsKey(args: unknown): string {
  try {
    return canonicalize(args);
  } catch {
    // fall to the next form
  }
  try {
    // wrapped in an array, so `undefined` and a function are keyed too (as `null`); the keys of
    // each plain object sorted, as Python's `sort_keys`, so the order of the arguments never
    // changes the key (a reordered repeat must still be refused, rule 5)
    // a bigint is tagged, so `1n` and `2n` stay two calls (Python keeps them apart too)
    return JSON.stringify([args], (_k, v: unknown) =>
      typeof v === "bigint"
        ? { "<bigint>": v.toString() }
        : isRecord(v) && Object.getPrototypeOf(v) === Object.prototype
          ? Object.fromEntries(
              Object.keys(v)
                .sort()
                .map((k) => [k, v[k]]),
            )
          : v,
    );
  } catch {
    return "<unkeyable>";
  }
}

/** Why there is no verdict (ADR-033 §2.3). Only an outage may fail open, never a `429`. */
export function classifyError(e: unknown): Outcome {
  // as Python's ConnectionError and TimeoutError: a port's fetch that timed out never reached a verdict
  if (e instanceof LevyrailNetworkError || (e instanceof Error && e.name === "TimeoutError"))
    return { state: "NOT_CHECKED", reason: "levyrail_unavailable" };
  if (e instanceof LevyrailError && Number.isInteger(e.status)) {
    const code = text.safeCode(e.code);
    if (e.status === 401 || e.status === 403)
      return { state: "NOT_CHECKED", reason: "unauthorized", status: e.status, code };
    if (e.status === 429 && e.code === "quota_exceeded")
      return { state: "NOT_CHECKED", reason: "quota_exceeded", status: 429, code };
    // any other 429 too: the agent's own requests can cause it, so it is no outage
    if (e.status === 429)
      return { state: "NOT_CHECKED", reason: "rate_limited", status: 429, code };
    if (e.status >= 500 || e.status === 408)
      return { state: "NOT_CHECKED", reason: "levyrail_unavailable" };
    const detail = text.safeWord(e.detail);
    return {
      state: "NOT_CHECKED",
      reason: "rejected",
      status: e.status,
      code,
      ...(detail === null ? {} : { detail }),
    };
  }
  // a fault of the caller's own port: it never opens the gate
  return { state: "NOT_CHECKED", reason: "rejected", code: "client_error" };
}

/** The write an answer was asked for: the type of its mapped tool and the call id that was sent. */
export interface Asked {
  readonly type: string;
  readonly callId: string;
}

/**
 * Whether the answer can be about this write: a field it carries must be the one that was sent, the
 * type and the call id (`external.action_id`). A field it leaves out is not held against it.
 */
function isAbout(answer: Record<string, unknown>, asked: Asked): boolean {
  if (answer.type !== undefined && answer.type !== asked.type) return false;
  const external = answer.external;
  if (external === undefined || external === null) return true;
  if (!isRecord(external)) return false;
  return external.action_id === undefined || external.action_id === asked.callId;
}

/**
 * The server's answer as an outcome: one of the five verdicts, or `READING`. With `asked`, an answer
 * about another write is no verdict of this one (rule 6).
 */
export function outcomeOf(answer: unknown, asked?: Asked): Outcome {
  const bad: Outcome = { state: "NOT_CHECKED", reason: "rejected", code: "invalid_response" };
  if (!isRecord(answer)) return bad;
  try {
    const vid = text.safeId(answer.verification_id);
    const verdict = answer.verdict;
    const state = answer.state;
    if (vid === null || (asked !== undefined && !isAbout(answer, asked))) return bad;
    if (typeof verdict === "string" && (text.VERDICTS as readonly string[]).includes(verdict)) {
      // a verdict is that of a finished record
      if (state !== undefined && state !== null && state !== "done") return bad;
      return {
        state: verdict as text.Verdict,
        verification_id: vid,
        code: text.safeCode(answer.code),
        failed: text.safeCode(answer.failed),
      };
    }
    if (verdict === null && state === "reading") return { state: "READING", verification_id: vid };
  } catch {
    // an answer that throws when read (a getter) is not an answer
  }
  return bad;
}

/**
 * The arguments of each call, kept beside the ledger rather than on it, so that printing or
 * serialising a `Call` never shows customer content.
 */
const callArgs = new WeakMap<Call, unknown>();
/** The key of each call's exact arguments, for the repeat guard: content too, so kept apart. */
const callKeys = new WeakMap<Call, string>();
/** The ADR-032 body once `after` built it (customer content): kept apart for the same reason. */
export const callBodies = new WeakMap<Call, Record<string, unknown>>();

export interface RunOptions {
  readonly port: VerificationsPort;
  readonly tools: Readonly<Record<string, MappedTool>>;
  readonly runId: string;
  readonly context?: unknown;
  readonly source: string;
  readonly unmapped: "allow" | "block";
  readonly readOnly?: readonly string[];
  readonly gate?: GateMode;
  readonly minVerified?: number;
  readonly onNoVerdict?: OnNoVerdict;
  readonly maxGateRounds?: number;
  readonly sinceMarginMs: number;
  readonly waitMs: number;
  readonly now: () => number;
}

/** The ledger of one run. Parallel tool calls are safe: each entry is its own call. */
export class Run {
  readonly runId: string;
  readonly context: unknown;
  readonly calls: Call[] = [];
  private readonly port: VerificationsPort;
  private readonly tools: ReadonlyMap<string, MappedTool>;
  private readonly source: string;
  private readonly unmapped: "allow" | "block";
  private readonly readOnly: ReadonlySet<string>;
  private readonly margin: number;
  private readonly wait: "sync" | "async";
  private readonly now: () => number;
  private readonly attempts = new Map<string, number>();
  private readonly gateMode: GateMode;
  private readonly minVerified: number;
  private readonly open: boolean;
  private readonly maxRounds: number;
  private failedRounds = 0;
  private evaluations = 0;
  /** The gate running now: a second call waits for it rather than running beside it. */
  private gateRunning: Promise<GateResult> | null = null;
  /** The latest gate result, for `report` (the developer shows it). */
  gateResult: GateResult | null = null;

  constructor(o: RunOptions) {
    if (!ms(o.sinceMarginMs, 86_400_000))
      throw new RangeError("sinceMarginMs must be a number of milliseconds from 0 to one day");
    if (!ms(o.waitMs, 10_000))
      throw new RangeError("waitMs must be a number of milliseconds from 0 to 10000");
    this.port = o.port;
    // a Map: a tool named `__proto__` or `toString` is never found on the object prototype
    this.tools = new Map(Object.entries(o.tools));
    this.runId = o.runId;
    this.context = o.context;
    this.source = o.source;
    this.unmapped = o.unmapped;
    this.readOnly = new Set(o.readOnly ?? []);
    this.margin = o.sinceMarginMs;
    this.wait = o.waitMs <= 0 ? "async" : "sync";
    this.now = o.now;
    // each gate option checked here, as Python's run does: a typo or a NaN never weakens the gate
    // (a `"Required"` read as `report`, a `minVerified` of NaN that passes with nothing verified)
    const gate: unknown = o.gate ?? "required";
    const onNoVerdict: unknown = o.onNoVerdict ?? "closed";
    if (!(GATES as readonly unknown[]).includes(gate))
      throw new RangeError(`gate must be one of ${GATES.join(", ")}`);
    if (!(ON_NO_VERDICT as readonly unknown[]).includes(onNoVerdict))
      throw new RangeError(`onNoVerdict must be one of ${ON_NO_VERDICT.join(", ")}`);
    const minVerified = o.minVerified ?? 1;
    const maxRounds = o.maxGateRounds ?? 2;
    if (!whole(minVerified, 1_000))
      throw new RangeError("minVerified must be a whole number from 0 to 1000");
    if (!whole(maxRounds, 10))
      throw new RangeError("maxGateRounds must be a whole number from 0 to 10");
    this.gateMode = gate as GateMode;
    this.minVerified = minVerified;
    this.open = onNoVerdict === "open";
    this.maxRounds = maxRounds;
  }

  /** Never a key, never content. */
  toString(): string {
    return `Run(${this.runId}, calls=${String(this.calls.length)})`;
  }

  isMapped(tool: string): boolean {
    return this.tools.has(tool);
  }

  /** The next unused attempt for this `(run, call id)`: a replayed call id never reuses a key. */
  private takeAttempt(callId: string): number {
    const n = (this.attempts.get(callId) ?? 0) + 1;
    this.attempts.set(callId, n);
    return n;
  }

  /**
   * The guard alone: refuse an unmapped tool under `unmapped: "block"`, and a repeat of a call that
   * is not `VERIFIED`, one still running included (ADR-033 §2.4). It compares exact arguments: a
   * model that changes one character gets past it, which each README states.
   */
  checkTool(tool: string, args: unknown): Refusal | null {
    return this.refusal(tool, argsKey(args));
  }

  private refusal(tool: string, key: string): Refusal | null {
    const m = typeof tool === "string" ? this.tools.get(tool) : undefined;
    if (m === undefined) {
      if (this.unmapped === "block" && !(typeof tool === "string" && this.readOnly.has(tool)))
        return {
          kind: "blocked",
          message: `[levyrail] \`${text.cleanName(tool)}\` is not a verified tool: blocked.`,
        };
      return null;
    }
    if (m.allowRepeat === true) return null;
    const repeat = this.calls.some(
      (c) => c.tool === tool && callKeys.get(c) === key && c.outcome?.state !== "VERIFIED",
    );
    if (!repeat) return null;
    return {
      kind: "repeat",
      message:
        `[levyrail] \`${text.cleanName(tool)}\` was already called with these arguments; the ` +
        "outcome is not confirmed. Do not call it again. Report it as not confirmed.",
    };
  }

  /**
   * What an adapter calls before each tool: a `Refusal` (do not run the tool, give the model its
   * message), a `Call` (run the tool, then `after`), or `null` for an unmapped tool that may run
   * unverified. The guard and the record are one synchronous step, so two parallel identical calls
   * cannot both pass.
   */
  start(
    tool: string,
    args: unknown,
    ids: { callId?: unknown; traceId?: unknown } = {},
  ): Call | Refusal | null {
    const key = argsKey(args);
    const refusal = this.refusal(tool, key);
    if (refusal !== null) return refusal;
    return this.record(tool, args, key, ids);
  }

  /** Just before the tool runs: record `since` and the call id. No network call; no guard. */
  before(
    tool: string,
    args: unknown,
    ids: { callId?: unknown; traceId?: unknown } = {},
  ): Call | null {
    return this.record(tool, args, argsKey(args), ids);
  }

  private record(
    tool: string,
    args: unknown,
    key: string,
    ids: { callId?: unknown; traceId?: unknown },
  ): Call | null {
    if (typeof tool !== "string" || !this.tools.has(tool)) return null;
    const callId = text.callIdFor(ids.callId);
    const call: Call = {
      tool,
      callId,
      since: text.sinceString(this.now(), this.margin),
      attempt: this.takeAttempt(callId),
      traceId: text.traceIdFor(ids.traceId),
      outcome: null,
      started: false,
      history: [],
    };
    callArgs.set(call, args);
    callKeys.set(call, key);
    this.calls.push(call);
    return call;
  }

  /** Mark the call taken by `after` or `toolFailed`; false if one already did. */
  private take(call: Call): boolean {
    if (call.started) return false;
    call.started = true;
    return true;
  }

  /** The tool threw: there is no claim to check and no request is sent. */
  toolFailed(call: Call): Outcome {
    if (!this.take(call)) return call.outcome ?? { state: "READING" };
    return this.set(call, { state: "NOT_CHECKED", reason: "tool_failed" });
  }

  /**
   * After the tool returned: one `POST`. It never throws, whatever happens: the tool's own result
   * goes back to the model with `line(call)` added. A call is sent once (rule 5): a second `after`
   * returns what the first set, or `READING` while it runs.
   */
  async after(call: Call, result: unknown): Promise<Outcome> {
    if (!this.take(call)) return call.outcome ?? { state: "READING" };
    let body: Record<string, unknown>;
    try {
      body = this.body(call, result);
    } catch {
      return this.set(call, { state: "NOT_CHECKED", reason: "map_error" });
    }
    callBodies.set(call, body);
    return this.send(call, body);
  }

  private async send(call: Call, body: Record<string, unknown>): Promise<Outcome> {
    try {
      const key = await text.idempotencyKey(this.runId, call.callId, call.attempt, call.since);
      const answer = await this.port.create(body, { idempotencyKey: key });
      return this.set(call, outcomeOf(answer, this.asked(call)));
    } catch (e) {
      return this.set(call, classifyError(e));
    }
  }

  // --- the completion gate (ADR-033 §2.4) ---

  /**
   * Run the gate. It first reads each `READING` call once. From the second round on, it verifies
   * each non-verified call once more (`attempt + 1`, a new key): a corrected `MISMATCH` then passes.
   * `canContinue: false` is for streamed output, where the model's text is out already: a failing
   * `required` gate is then exhausted at once.
   */
  async gate(options: { canContinue?: boolean } = {}): Promise<GateResult> {
    // one gate at a time on a run, as the Python core's lock
    while (this.gateRunning !== null) await this.gateRunning.catch(() => undefined);
    const running = this.runGate(options.canContinue ?? true);
    this.gateRunning = running;
    try {
      return await running;
    } finally {
      this.gateRunning = null;
    }
  }

  /** The end of a streamed run: one evaluation, and `LevyrailGateError` if `required` did not pass. */
  async finish(): Promise<GateResult> {
    const result = await this.gate({ canContinue: false });
    if (result.exhausted) throw new LevyrailGateError(result);
    return result;
  }

  private async runGate(canContinue: boolean): Promise<GateResult> {
    if (this.gateMode === "off") {
      this.gateResult = {
        passed: true,
        mode: "off",
        verified: 0,
        verificationIds: [],
        calls: [],
        messages: [],
        message: "",
        notChecked: [],
        mustContinue: false,
        exhausted: false,
        round: 1,
      };
      return this.gateResult;
    }
    await this.readReading();
    if (this.failedRounds >= 1) await this.reattempt();
    this.gateResult = this.evaluate(canContinue);
    return this.gateResult;
  }

  private async readReading(): Promise<void> {
    for (const call of [...this.calls]) {
      const o = call.outcome;
      if (o?.state !== "READING" || typeof o.verification_id !== "string") continue;
      let answer: Outcome | null = null;
      try {
        answer = outcomeOf(await this.port.get(o.verification_id), this.asked(call));
      } catch {
        // still reading: the next round reads again
      }
      // an answer counts only if it is about the verification that was asked for
      if (
        answer !== null &&
        (text.VERDICTS as readonly string[]).includes(answer.state) &&
        answer.verification_id === o.verification_id
      )
        this.set(call, answer);
    }
  }

  private async reattempt(): Promise<void> {
    for (const call of [...this.calls]) {
      const o = call.outcome;
      const body = callBodies.get(call);
      if (o === null || body === undefined || !retryable(o)) continue;
      const last = call.history.at(-1);
      const failedTry = last?.state === "NOT_CHECKED";
      // the last extra attempt was refused for good: it is not sent again
      if (failedTry && !RETRY_REASONS.includes(last.reason ?? "")) continue;
      if (!call.history.includes(o)) call.history.push(o);
      call.attempt = this.takeAttempt(call.callId);
      if (o.code === "same_second_as_token" && !failedTry) {
        call.since = text.earlierByOneSecond(call.since);
        body.since = call.since;
      }
      const latest = await this.send(call, body);
      if (latest.state === "NOT_CHECKED" && isVerdict(o.state)) {
        // the extra attempt got no answer, so it supersedes nothing: the stored verdict stays the
        // deciding one (rule 6), and the failed attempt stays in the history
        call.history.push(latest);
        this.set(call, o);
      }
    }
  }

  private evaluate(canContinue: boolean): GateResult {
    this.evaluations += 1;
    const calls: CallState[] = [];
    const messages: string[] = [];
    const ids: string[] = [];
    const notChecked: string[] = [];
    let failing = false;
    const counted = new Set<string>();
    for (const call of [...this.calls]) {
      const o = call.outcome ?? { state: "READING" };
      calls.push({
        tool: call.tool,
        type: this.tools.get(call.tool)?.type ?? "",
        state: o.state,
        verificationId: o.verification_id ?? null,
        reason: o.reason ?? null,
      });
      if (o.state === "VERIFIED") {
        // one piece of evidence counts once: the same write replayed (same call id, tool and
        // arguments), or one verification shared by two entries, is not two writes
        const sameWrite = JSON.stringify([call.callId, call.tool, callKeys.get(call) ?? ""]);
        const vid = o.verification_id ?? "";
        if (counted.has(sameWrite) || (vid !== "" && ids.includes(vid))) continue;
        counted.add(sameWrite);
        ids.push(vid);
      } else if (o.state === "NOT_CHECKED" && this.open && OPEN_REASONS.includes(o.reason ?? ""))
        notChecked.push(call.tool);
      else {
        failing = true;
        messages.push(text.gateMessage(call.tool, o));
      }
    }
    const short = ids.length < this.minVerified;
    if (short && !failing)
      messages.push(
        `[levyrail] The run needs ${String(this.minVerified)} verified write(s) and has ` +
          `${String(ids.length)}. Report what is not confirmed; do not say it is done.`,
      );
    const passed = !failing && !short;
    const required = this.gateMode === "required" && !passed;
    const cont = required && canContinue && this.failedRounds < this.maxRounds;
    if (cont) this.failedRounds += 1;
    return {
      passed,
      mode: this.gateMode,
      verified: ids.length,
      verificationIds: ids,
      calls,
      messages,
      message: messages.join(" "),
      notChecked,
      mustContinue: cont,
      exhausted: required && !cont,
      round: this.evaluations,
    };
  }

  /** The line of ADR-033 §2.5 for the call's latest outcome. */
  line(call: Call): string {
    const type = this.tools.get(call.tool)?.type ?? "";
    return text.line(call.tool, type, call.outcome ?? { state: "READING" });
  }

  private asked(call: Call): Asked {
    return { type: this.tools.get(call.tool)?.type ?? "", callId: call.callId };
  }

  private set(call: Call, outcome: Outcome): Outcome {
    call.outcome = outcome;
    return outcome;
  }

  private body(call: Call, result: unknown): Record<string, unknown> {
    const m = this.tools.get(call.tool);
    if (m === undefined) throw new MapError();
    let expected: unknown;
    try {
      expected = m.expected(callArgs.get(call), result);
    } catch {
      throw new MapError();
    }
    if (!isRecord(expected)) throw new MapError();
    // a deep copy, as Python's: a later change to the caller's arguments never reaches the body
    let copy: unknown;
    try {
      // what the map returned, checked whole before any copy: an `undefined` (which JSON would
      // drop, so VERIFIED would cover less than the map declared, rule 6), a non-finite number, a
      // class instance, a Map, a Date or a cycle is a map error, never a narrower check.
      // Checked before the clone, since `structuredClone` turns a class instance into a
      // plain object of its own fields and drops its getters.
      canonicalize(expected);
      copy = structuredClone(expected);
      // and the copy the body will carry, checked again
      canonicalize(copy);
    } catch {
      throw new MapError();
    }
    const body: Record<string, unknown> = { type: m.type, expected: copy };
    if (m.objectId !== undefined) {
      let oid: unknown;
      try {
        oid = m.objectId(callArgs.get(call), result);
      } catch {
        throw new MapError();
      }
      if (typeof oid !== "string" || oid === "") throw new MapError();
      body.object = { id: oid };
    }
    if (m.account !== undefined) {
      let account: unknown;
      try {
        account = m.account(this.context);
      } catch {
        throw new MapError();
      }
      if (account !== null && account !== undefined) {
        if (typeof account !== "string" || account === "") throw new MapError();
        body.account = account;
      }
    }
    const external: Record<string, unknown> = { source: this.source, action_id: call.callId };
    if (call.traceId !== null) external.trace_id = call.traceId;
    return { ...body, since: call.since, tier: "lite", wait: this.wait, external };
  }
}

const isVerdict = (s: string): boolean => (text.VERDICTS as readonly string[]).includes(s);

function retryable(o: Outcome): boolean {
  if (o.state === "NOT_CHECKED") return RETRY_REASONS.includes(o.reason ?? "");
  return o.state !== "VERIFIED" && o.state !== "READING";
}

/**
 * The framework's own run or thread id where it is 1 to 255 printable ASCII (a space included),
 * else a random UUID. It is only hashed into the idempotency key and never sent, so the contract's
 * narrower `AsciiId` (no space, finding T11) does not bound it.
 */
export const newRunId = (frameworkId?: unknown): string =>
  typeof frameworkId === "string" && /^[\x20-\x7e]{1,255}$/.test(frameworkId)
    ? frameworkId
    : globalThis.crypto.randomUUID();
