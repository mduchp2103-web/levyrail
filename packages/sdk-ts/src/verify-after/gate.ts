/**
 * The completion gate's result and error (docs/adr/ADR-033 §2.4), the same as the Python core's
 * `levyrail.verify_after._gate`.
 *
 * The gate passes on stored reads only: every mapped call of the run is `VERIFIED` (or, under
 * `onNoVerdict: "open"`, not checked because Levyrail gave no answer), and at least `minVerified`
 * calls are `VERIFIED` (rule 6). Nothing here holds customer content.
 */
export const GATES = ["required", "report", "off"] as const;
export type GateMode = (typeof GATES)[number];
export const ON_NO_VERDICT = ["closed", "open"] as const;
export type OnNoVerdict = (typeof ON_NO_VERDICT)[number];
/**
 * ADR-033 §2.3: the reasons that `onNoVerdict: "open"` lets through. Every other reason fails,
 * every `429` too (a spent quota, too many requests): an agent can cause one itself.
 */
export const OPEN_REASONS: readonly string[] = ["levyrail_unavailable"];
/**
 * A call that may be verified once more per round (ADR-033 §2.4). A refusal, a failed tool or a map
 * that threw has nothing new to read, and a spent quota would only be spent again.
 * A request limit has a short window, so the next round may be answered.
 */
export const RETRY_REASONS: readonly string[] = ["levyrail_unavailable", "rate_limited"];

/** One mapped call at the gate: its tool, type, state and, if it has one, its verification. */
export interface CallState {
  readonly tool: string;
  readonly type: string;
  readonly state: string;
  readonly verificationId: string | null;
  readonly reason: string | null;
}

/**
 * What the gate found. `passed` is the whole answer; the rest is for the model and the developer.
 * With `gate: "off"` nothing was evaluated: `passed` is true, `verified` is 0 and `calls` is empty,
 * so show it as "not checked", never as a verified run (rule 10).
 */
export interface GateResult {
  readonly passed: boolean;
  readonly mode: GateMode;
  /** How many calls are `VERIFIED`, and their verification ids (the agent can quote them). */
  readonly verified: number;
  readonly verificationIds: readonly string[];
  readonly calls: readonly CallState[];
  /** One sentence per call that did not pass, for the model. */
  readonly messages: readonly string[];
  /** The gate's message to the model: the sentences joined. */
  readonly message: string;
  /** Tools whose call was not checked and let through by `onNoVerdict: "open"`. */
  readonly notChecked: readonly string[];
  /** `required`, not passed, and a round is left: the run continues with `message`. */
  readonly mustContinue: boolean;
  /** `required`, not passed and no round is left: the run ends with `LevyrailGateError`. */
  readonly exhausted: boolean;
  /** The round this result is (1 for the first evaluation). */
  readonly round: number;
}

/**
 * The run ended without a verified write (`required`). It lists each call and its state, never a
 * content: the agent's "done" is not shown as a success.
 */
export class LevyrailGateError extends Error {
  readonly result: GateResult;
  constructor(result: GateResult) {
    const listed =
      result.calls.map((c) => `${c.tool}: ${c.reason ?? c.state}`).join("; ") || "no mapped call";
    super(`the gate did not pass (${String(result.verified)} verified): ${listed}`);
    this.name = "LevyrailGateError";
    this.result = result;
  }
}
