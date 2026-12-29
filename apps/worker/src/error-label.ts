/**
 * The class name of an error when it is a short plain word, otherwise the word "error": a name can be
 * set to any text, and a log line takes none of it (R6PD-6).
 */
export function errorName(e: unknown): string {
  const name: unknown = e instanceof Error ? e.name : undefined;
  return typeof name === "string" && /^\w{1,64}$/.test(name) ? name : "error";
}

/**
 * A label for an error that is safe to log: its class name, and the PostgreSQL SQLSTATE when it
 * or one of its causes carries one of the five-character shape (`57P01` tells a failover from a
 * bug; drizzle wraps the driver's error and keeps the code on `cause`). Never the message, never
 * the object: both can hold a connection URL or a tenant's text.
 */
export function errorLabel(e: unknown): string {
  const name = errorName(e);
  let at: unknown = e;
  for (let depth = 0; depth < 5 && typeof at === "object" && at !== null; depth++) {
    const code = (at as { code?: unknown }).code;
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return `${name} ${code}`;
    at = (at as { cause?: unknown }).cause;
  }
  return name;
}

/**
 * Where an error was thrown: the `at …` lines of its stack only (file, line, function), at most
 * `max`. The stack opens with `<Name>: <message>`, and a message of several lines may hold a
 * line that itself starts with "at". So the frames are taken only when the stack opens with a
 * plain class name and exactly this error's message, from what follows the message. A stack of
 * any other shape (the message was changed after the throw, a hand-made stack) gives nothing:
 * no frames is better than a line of a message.
 */
export function errorFrames(e: unknown, max = 6): string {
  if (!(e instanceof Error) || typeof e.stack !== "string") return "";
  const stack = e.stack;
  let rest: string | undefined;
  if (e.message === "") {
    const end = stack.indexOf("\n");
    if (end >= 0 && /^[\w$.]+:?\s*$/.test(stack.slice(0, end))) rest = stack.slice(end);
  } else {
    const at = stack.indexOf(e.message);
    const after = at + e.message.length;
    const opens = at === 0 || (at > 0 && /^[\w$.]+: $/.test(stack.slice(0, at)));
    if (opens && (after === stack.length || stack[after] === "\n")) rest = stack.slice(after);
  }
  if (rest === undefined) return "";
  return rest
    .split("\n")
    .filter((line) => /^\s+at /.test(line))
    .slice(0, max)
    .join("\n");
}
