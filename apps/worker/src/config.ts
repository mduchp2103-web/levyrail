/**
 * Worker configuration, from environment variables only (CLAUDE.md rule 16), with the startup
 * refusals of the LEV-003 spec §1 and ADR-001c §4.
 */
export interface WorkerConfig {
  readonly env: "development" | "test" | "staging" | "production";
  readonly leaseSeconds: number;
  readonly pollMs: number;
  readonly batch: number;
  readonly cmsTimeoutMs: number;
  /** Exact host names allowed to resolve to private/loopback addresses (development only). */
  readonly devPrivateHosts: readonly string[];
}

export class ConfigError extends Error {
  override readonly name = "ConfigError";
}

const ENVS = ["development", "test", "staging", "production"] as const;

function int(env: Record<string, string | undefined>, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  if (!/^[1-9][0-9]*$/.test(raw)) throw new ConfigError(`${name} must be a positive integer`);
  return Number(raw);
}

export function loadConfig(env: Record<string, string | undefined> = process.env): WorkerConfig {
  const raw = env.LEVYRAIL_ENV;
  // Unset means production; any value outside the list refuses to start.
  const name = raw === undefined || raw === "" ? "production" : raw;
  if (!(ENVS as readonly string[]).includes(name))
    throw new ConfigError(`LEVYRAIL_ENV must be one of ${ENVS.join(", ")}`);
  const mode = name as WorkerConfig["env"];
  const devHosts = (env.LEVYRAIL_DEV_PRIVATE_HOSTS ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter((h) => h !== "");
  if (mode !== "development" && devHosts.length > 0)
    throw new ConfigError(
      "LEVYRAIL_DEV_PRIVATE_HOSTS is allowed only with LEVYRAIL_ENV=development",
    );
  if (mode !== "development" && (env.NODE_EXTRA_CA_CERTS ?? "") !== "")
    throw new ConfigError("NODE_EXTRA_CA_CERTS is allowed only with LEVYRAIL_ENV=development");
  const config: WorkerConfig = {
    env: mode,
    leaseSeconds: int(env, "LEVYRAIL_WORKER_LEASE_SECONDS", 60),
    pollMs: int(env, "LEVYRAIL_WORKER_POLL_MS", 1000),
    batch: int(env, "LEVYRAIL_WORKER_BATCH", 10),
    cmsTimeoutMs: int(env, "LEVYRAIL_CMS_TIMEOUT_MS", 15_000),
    devPrivateHosts: devHosts,
  };
  if (config.leaseSeconds * 1000 < 3 * config.cmsTimeoutMs)
    throw new ConfigError("the lease must be at least three CMS timeouts long");
  return config;
}
