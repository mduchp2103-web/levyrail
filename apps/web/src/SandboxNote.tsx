/**
 * The SANDBOX label of an action (ADR-014 §2.6): what `sandbox: true` means and no more. It does
 * not say the agent's own call had no effect, because Levyrail cannot know that.
 */
export const SANDBOX = "SANDBOX";

/**
 * Only the boolean `true` marks a sandbox action (ADR-014 §2.6). The type says boolean, but the
 * check stays strict at runtime so that `"true"`, `1` or a missing flag from a server marks nothing.
 */
export const isSandboxFlag = (flag: unknown): boolean => flag === true;

export function SandboxNote() {
  return (
    <p role="note">
      {SANDBOX}: proposed with a sandbox key. Its cost is counted against the sandbox budget, not
      the real one, and Levyrail made no managed call for it. That does not mean the agent's own
      call had no effect. Its receipt cannot be made public.
    </p>
  );
}
