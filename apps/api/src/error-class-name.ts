/**
 * The class name of a thrown value as it may be written to a log: only when it is a short word
 * (`^\w{1,64}$`, the filter `startupStepLine` already applies), else `fallback`. A thrown error's
 * `name` is a string anyone who can make a library throw may choose; it is never logged raw (R6PD-6).
 */
export function errorClassName(e: unknown, fallback = "error"): string {
  if (!(e instanceof Error)) return fallback;
  const name: unknown = e.name;
  return typeof name === "string" && /^\w{1,64}$/.test(name) ? name : fallback;
}
