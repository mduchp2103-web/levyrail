import { type RuntimeSettings, checkRuntimeEnv } from "@levyrail/contracts";

/**
 * Development allowances (ADR-001b, ADR-001c; spec LEV-005 §1.4). Outside `development` the API
 * refuses to start when any of them is **present**, even set to an empty string: an empty value
 * on a production service is a leftover, not "off".
 */
export const DEV_ONLY_VARIABLES = [
  "LEVYRAIL_DEV_PRIVATE_HOSTS",
  "NODE_EXTRA_CA_CERTS",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_CUSTOM_HEADERS",
] as const;

export class StartupError extends Error {
  override readonly name = "StartupError";
  /** The message names the variable, never its value. */
  constructor(readonly variable: string) {
    super(`${variable} must not be set unless LEVYRAIL_ENV=development`);
  }
}

/**
 * The API's start-up check: the shared runtime check (LEVYRAIL_ENV exact; dev hosts and dev CA
 * only in development), then no development variable at all outside development. Runs before
 * any connection is opened.
 */
export function checkApiStartup(
  env: Readonly<Record<string, string | undefined>>,
): RuntimeSettings {
  const runtime = checkRuntimeEnv(env);
  if (runtime.env !== "development")
    for (const name of DEV_ONLY_VARIABLES)
      if (Object.prototype.hasOwnProperty.call(env, name) && env[name] !== undefined)
        throw new StartupError(name);
  return runtime;
}
