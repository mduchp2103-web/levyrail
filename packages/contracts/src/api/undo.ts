import { z } from "zod";
import { Uuid, freeText } from "./common.js";
import { ProposeGenericActionResponse } from "./delegated.js";

/**
 * Undo an action (ADR-020 §3.5, spec §4.1b): `POST /v1/actions/{id}/undo`. The payload of the undo
 * is built by Levyrail from the original's snapshot and stored evidence (§3.1), never taken from
 * the request: the body carries only the caller's own words for the approver.
 */

/** No line break or tab: one line, as the approval message shows it (ADR-020 §3.5). */
const oneLine = (s: string): boolean => !/[\n\r\t]/.test(s);

export const UndoActionRequest = z
  .object({
    /** 1–500 readable characters on one line; shown to the approver, never used to find the target. */
    summary: freeText(500)
      .refine(oneLine, { message: "one line: no line break or tab" })
      .optional(),
  })
  .strict();
export type UndoActionRequest = z.infer<typeof UndoActionRequest>;

/** The new action, in the shape of `POST /v1/actions`, and the id of the action it reverses. */
export const UndoActionResponse = ProposeGenericActionResponse.extend({ undoes: Uuid }).strict();
export type UndoActionResponse = z.infer<typeof UndoActionResponse>;

/** Why an action cannot be undone: the `reason` member of `409 not_undoable` (ADR-020 §3.4). */
export const NOT_UNDOABLE_REASONS = [
  "execution_not_succeeded",
  "is_undo",
  "type_has_no_undo",
  "no_known_target",
  "agent_must_propose",
] as const;
export type NotUndoableReason = (typeof NOT_UNDOABLE_REASONS)[number];
