/**
 * Startup checks shared by the API and the worker (ADR-001b, ADR-001c §4). Configuration comes
 * only from environment variables (CLAUDE.md rule 16).
 */
export const RUNTIME_ENVS = ["development", "test", "staging", "production"] as const;
export type RuntimeEnv = (typeof RUNTIME_ENVS)[number];

export class RuntimeEnvError extends Error {
  override readonly name = "RuntimeEnvError";
  constructor(
    readonly code:
      | "unknown_levyrail_env"
      | "dev_hosts_outside_development"
      | "dev_ca_outside_development",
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
 * - `LEVYRAIL_ENV` unset or empty → production; a value outside the list → refuse to start.
 * - `LEVYRAIL_DEV_PRIVATE_HOSTS` or a development CA (`NODE_EXTRA_CA_CERTS`) outside
 *   `development` → refuse to start.
 * Messages name the variable, never its value.
 */
export function checkRuntimeEnv(env: Readonly<Record<string, string | undefined>>): RuntimeSettings {
  const raw = env.LEVYRAIL_ENV;
  const name = raw === undefined || raw === "" ? "production" : raw;
  if (!(RUNTIME_ENVS as readonly string[]).includes(name))
    throw new RuntimeEnvError(
      "unknown_levyrail_env",
      `LEVYRAIL_ENV must be one of ${RUNTIME_ENVS.join(", ")}`,
    );
  const mode = name as RuntimeEnv;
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
  return { env: mode, devPrivateHosts };
}
