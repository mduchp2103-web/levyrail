import { DEV_ONLY_VARIABLES, type RuntimeSettings, checkRuntimeEnv } from "@levyrail/contracts";

/** The one list of development allowances lives in `@levyrail/contracts` (issue #192). */
export { DEV_ONLY_VARIABLES };

/**
 * Kept for callers that still name it. Since `checkRuntimeEnv` refuses every development
 * variable itself (`RuntimeEnvError`, code `dev_variable_outside_development`), this is no
 * longer thrown.
 */
export class StartupError extends Error {
  override readonly name = "StartupError";
  /** The message names the variable, never its value. */
  constructor(readonly variable: string) {
    super(`${variable} must not be set unless LEVYRAIL_ENV=development`);
  }
}

/**
 * The API's start-up check (ADR-001b, ADR-001c; spec LEV-005 §1.4): the shared runtime check —
 * LEVYRAIL_ENV exact, and no development variable present outside development, even empty.
 * Runs before any connection is opened.
 */
export function checkApiStartup(
  env: Readonly<Record<string, string | undefined>>,
): RuntimeSettings {
  return checkRuntimeEnv(env);
}
