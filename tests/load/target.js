// @ts-check
// The origins the load script may hit (#996). Pure, so k6 and vitest share it.

/** The staging API: the one remote origin allowed, and only with `LOAD_TARGET=staging`. */
export const STAGING_ORIGIN = "https://levyrail-api.onrender.com";
const LOOPBACK = /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/;

/**
 * The base URL of the run, or an error. `LOAD_TARGET` unset or `local`: an HTTP loopback origin
 * with an explicit port. `staging`: exactly {@link STAGING_ORIGIN}. Anything else, production
 * included, is refused: there is no switch for it.
 * @param {Record<string, string | undefined>} env
 * @returns {string}
 */
export function loadOrigin(env) {
  const target = env.LOAD_TARGET ?? "local";
  const base = env.LEVYRAIL_BASE_URL ?? "";
  if (target === "local") {
    if (!LOOPBACK.test(base))
      throw new Error("Use an HTTP loopback origin (127.0.0.1 with an explicit port)");
    return base;
  }
  if (target === "staging") {
    if (base !== STAGING_ORIGIN)
      throw new Error(`LOAD_TARGET=staging accepts only ${STAGING_ORIGIN}`);
    return base;
  }
  throw new Error("LOAD_TARGET is local (default) or staging");
}
