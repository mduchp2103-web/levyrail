/**
 * A label for an error that is safe to log: its class name, and the PostgreSQL SQLSTATE when it
 * or one of its causes carries one of the five-character shape (`57P01` tells a failover from a
 * bug; drizzle wraps the driver's error and keeps the code on `cause`). Never the message, never
 * the object: both can hold a connection URL or a tenant's text.
 */
export function errorLabel(e: unknown): string {
  const name = e instanceof Error ? e.name : "error";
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
 * `max`. The stack's leading lines repeat the message, and a message of several lines may hold a
 * line that itself starts with "at": the message is cut off first where the stack still carries
 * it; otherwise only the last unbroken run of `at` lines (the frames end the stack) is kept.
 */
export function errorFrames(e: unknown, max = 6): string {
  if (!(e instanceof Error) || typeof e.stack !== "string") return "";
  const isFrame = (line: string) => /^\s+at /.test(line);
  const head = e.message === "" ? -1 : e.stack.indexOf(e.message);
  let lines: string[];
  if (head >= 0) {
    lines = e.stack
      .slice(head + e.message.length)
      .split("\n")
      .filter(isFrame);
  } else {
    const all = e.stack.split("\n");
    let end = all.length;
    while (end > 0 && all[end - 1]?.trim() === "") end--;
    let start = end;
    while (start > 0 && isFrame(all[start - 1] ?? "")) start--;
    lines = all.slice(start, end);
  }
  return lines.slice(0, max).join("\n");
}
