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
 * `max`. The stack's leading lines repeat the message, so they are dropped.
 */
export function errorFrames(e: unknown, max = 6): string {
  const stack = e instanceof Error && typeof e.stack === "string" ? e.stack : "";
  return stack
    .split("\n")
    .filter((line) => /^\s+at /.test(line))
    .slice(0, max)
    .join("\n");
}
