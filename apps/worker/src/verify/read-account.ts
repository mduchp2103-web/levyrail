// The connector account a read was made with (ADR-037 §2), kept beside the read's answer rather than
// inside it: the answer's shape is the port's contract and stays as it is. Only the worker's own
// readers mark an answer; any other answer (a fake port, an error, a read with no account) has none.
import type { ConnectorRead } from "@levyrail/connectors-verified";

// Keyed by the answer object itself: a copy or spread of the answer loses the mark (and so fails
// closed, with no account recorded). Pass the answer through unchanged.
const accounts = new WeakMap<object, string>();

/** Marks an `ok` answer with the account whose access made the read; returns the same answer. */
export function withReadAccount<O>(
  read: ConnectorRead<O>,
  accountId: string | null,
): ConnectorRead<O> {
  if (read.result === "ok" && accountId !== null) accounts.set(read, accountId);
  return read;
}

/** The account an answer was marked with, or null. */
export function readAccountOf(read: ConnectorRead<unknown>): string | null {
  return accounts.get(read) ?? null;
}
