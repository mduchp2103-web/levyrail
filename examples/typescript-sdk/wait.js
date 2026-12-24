// @ts-check
import { receiptLink } from "./run.js";

/** @typedef {"proposing" | "waiting" | "handed" | "writing" | "checking"} Phase */

/** How long a script waits for a person to approve (the same 3 minutes as `runAction`). */
export const APPROVAL_MINUTES = 3;

/**
 * The sentences a script says when the person presses Ctrl+C or nobody approves, for a script that
 * writes to one outside service itself (`where`, e.g. "Notion") and changes one `noun` (e.g. "page").
 * @param {string} where
 * @param {string} noun
 */
export function waitMessages(where, noun) {
  /**
   * What to say when the person presses Ctrl+C, in one sentence, by the point the script has
   * reached: `proposing` (the proposal may or may not have reached the API), `waiting` (proposed,
   * not yet handed to this script), `handed` (the script has asked for permission to execute: the
   * action is handed to it and ends `UNKNOWN` if nothing is reported), `writing` (the write is in
   * flight), `checking` (written; Levyrail is reading it back).
   * @param {Phase} phase
   * @param {string | undefined} id
   */
  function interruptedMessage(phase, id) {
    if (phase === "proposing" || id === undefined)
      return `Stopped: nothing was written to ${where}; the proposal may or may not have reached Levyrail, so look for it in the dashboard.`;
    if (phase === "waiting")
      return `Stopped: nothing was written to ${where}, and action ${id} was not run (it stays pending until it expires, or approved and not started if you had approved it); run the script again for a new one.`;
    if (phase === "handed")
      return `Stopped: nothing was written to ${where}, but action ${id} was handed to this script and will read UNKNOWN in the dashboard when its permission to execute runs out; settle it there, or run the script again for a new one.`;
    if (phase === "writing") return `Writing to ${where} now: wait a moment for it to finish.`;
    return `Stopped: the ${noun} was written, and Levyrail checks it without this script; the receipt is ${receiptLink(id)}.`;
  }

  /**
   * What to say when nobody approved in time, or the approval was refused: the error as it is, and,
   * for a wait that ran out, what the action is left as.
   * @param {unknown} error
   * @param {string | undefined} id
   */
  function failedMessage(error, id) {
    const text = error instanceof Error ? error.message : String(error);
    if (id !== undefined && text.includes("(PENDING)"))
      return `No approval in ${APPROVAL_MINUTES} minutes: nothing was written to ${where}, and action ${id} is pending until it expires (a person can still approve it, but nothing will run it); run the script again for a new one.`;
    return text;
  }

  /**
   * Ctrl+C handling: one clear sentence, then exit 130, except while the write is in flight, where
   * the script finishes it (a half-sent write must be reported, not abandoned).
   * @param {{ on: (event: "SIGINT", handler: () => void) => unknown, exit: (code: number) => unknown }} proc
   * @param {{ phase: Phase, id?: string }} state
   * @param {(line: string) => unknown} say
   */
  function onInterrupt(proc, state, say) {
    proc.on("SIGINT", () => {
      say(`${interruptedMessage(state.phase, state.id)}\n`);
      if (state.phase !== "writing") proc.exit(130);
    });
  }

  return { interruptedMessage, failedMessage, onInterrupt };
}
