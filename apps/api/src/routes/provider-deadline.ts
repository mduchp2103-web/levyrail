/**
 * One deadline for a whole exchange with an outside provider (F16-55, ADR-005 §16 neighbourhood):
 * every call of a callback route is bounded on its own, but several in a row can pass the request's
 * own limit, and then the person sees the API's 503 as raw JSON instead of the redirect the route
 * promises. 8 s is below the request limit's default of 10 s.
 */
export const EXCHANGE_DEADLINE_MS = 8_000;
export const DEADLINE: unique symbol = Symbol("deadline");

/** The result of `work`, or `DEADLINE` when it has not finished in `ms` (its late result is dropped). */
export async function withinDeadline<T>(
  ms: number,
  work: () => Promise<T>,
): Promise<T | typeof DEADLINE> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<typeof DEADLINE>((resolve) => {
    timer = setTimeout(() => {
      resolve(DEADLINE);
    }, ms);
  });
  const running = work();
  running.catch(() => undefined); // a late failure is not an unhandled rejection
  try {
    return await Promise.race([running, expired]);
  } finally {
    clearTimeout(timer);
  }
}
