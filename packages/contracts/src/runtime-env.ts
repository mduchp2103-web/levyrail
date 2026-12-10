/**
 * Startup checks shared by the API and the worker (ADR-001b, ADR-001c §4). Configuration comes
 * only from environment variables (CLAUDE.md rule 16).
 */
export const RUNTIME_ENVS = ["development", "staging", "production"] as const;
export type RuntimeEnv = (typeof RUNTIME_ENVS)[number];

/**
 * Variables that may exist only with `LEVYRAIL_ENV=development` (LEV-005 §1.4, issue #192):
 * private hosts, a development CA, and the two that redirect or alter provider calls.
 */
export const DEV_ONLY_VARIABLES = [
  "LEVYRAIL_DEV_PRIVATE_HOSTS",
  "NODE_EXTRA_CA_CERTS",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_CUSTOM_HEADERS",
] as const;

export class RuntimeEnvError extends Error {
  override readonly name = "RuntimeEnvError";
  constructor(
    readonly code:
      | "unknown_levyrail_env"
      | "dev_hosts_outside_development"
      | "dev_ca_outside_development"
      | "dev_variable_outside_development"
      | "tls_verification_switch",
    message: string,
  ) {
    super(message);
  }
}

export interface RuntimeSettings {
  readonly env: RuntimeEnv;
  /** Exact host names allowed to resolve to private/loopback addresses (development only). */
  readonly devPrivateHosts: readonly string[];
}

/**
 * - `LEVYRAIL_ENV` unset → production; any other value outside development / staging /
 *   production (including an empty string) → refuse to start.
 * - Any of `DEV_ONLY_VARIABLES` **present** outside `development` → refuse to start, also when
 *   its value is empty: a variable that is set at all shows a development configuration reached
 *   this environment. (Non-empty private hosts and a non-empty CA keep their own codes.)
 * - `NODE_TLS_REJECT_UNAUTHORIZED` **present**, whatever its value and in every environment
 *   (development included) → refuse to start: certificate verification has no switch
 *   (ADR-001c §4.2, issue #307).
 * Messages name the variable, never its value.
 */
export function checkRuntimeEnv(
  env: Readonly<Record<string, string | undefined>>,
): RuntimeSettings {
  const raw = env.LEVYRAIL_ENV;
  // Unset → production. Anything set must be one of the three names exactly; an explicit empty
  // value is a misconfiguration, not "unset" (Codex review of #106).
  const name = raw === undefined ? "production" : raw;
  if (!(RUNTIME_ENVS as readonly string[]).includes(name))
    throw new RuntimeEnvError(
      "unknown_levyrail_env",
      `LEVYRAIL_ENV must be one of ${RUNTIME_ENVS.join(", ")}`,
    );
  const mode = name as RuntimeEnv;
  if (env.NODE_TLS_REJECT_UNAUTHORIZED !== undefined)
    throw new RuntimeEnvError(
      "tls_verification_switch",
      "NODE_TLS_REJECT_UNAUTHORIZED must not be set in any environment (remove the variable; certificate verification has no switch)",
    );
  const devPrivateHosts = (env.LEVYRAIL_DEV_PRIVATE_HOSTS ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter((h) => h !== "");
  if (mode !== "development" && devPrivateHosts.length > 0)
    throw new RuntimeEnvError(
      "dev_hosts_outside_development",
      "LEVYRAIL_DEV_PRIVATE_HOSTS is allowed only with LEVYRAIL_ENV=development",
    );
  if (mode !== "development" && (env.NODE_EXTRA_CA_CERTS ?? "") !== "")
    throw new RuntimeEnvError(
      "dev_ca_outside_development",
      "NODE_EXTRA_CA_CERTS is allowed only with LEVYRAIL_ENV=development",
    );
  if (mode !== "development")
    for (const name of DEV_ONLY_VARIABLES)
      if (env[name] !== undefined)
        throw new RuntimeEnvError(
          "dev_variable_outside_development",
          `${name} is allowed only with LEVYRAIL_ENV=development (remove the variable; an empty value is refused too)`,
        );
  return { env: mode, devPrivateHosts };
}
