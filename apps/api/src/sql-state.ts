/**
 * The SQLSTATE of a database error, looking through driver wrappers (a bounded number of them:
 * a `cause` chain may be a cycle). Never its message.
 *
 * Five upper-case characters is the shape of a SQLSTATE, and also of an operating-system errno, as
 * of a broken connection: `EPIPE`, `EPERM`, `EBUSY` and `E2BIG` are not answers of the database (#2419). No
 * PostgreSQL class and none of our own `LR…` codes starts with `E`, so those never count.
 */
export function sqlState(e: unknown): string | undefined {
  let x: unknown = e;
  for (let depth = 0; depth < 8 && typeof x === "object" && x !== null; depth++) {
    const code = (x as { code?: unknown }).code;
    if (typeof code === "string" && /^[0-9A-DF-Z][0-9A-Z]{4}$/.test(code)) return code;
    x = (x as { cause?: unknown }).cause;
  }
  return undefined;
}
