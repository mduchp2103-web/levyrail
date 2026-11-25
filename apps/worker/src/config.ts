import { type RuntimeEnv, checkRuntimeEnv } from "@levyrail/contracts";

/**
 * Worker configuration, from environment variables only (CLAUDE.md rule 16), with the startup
 * refusals of ADR-001c §4 (shared with the API) and the lease rule of the LEV-003 spec §1.
 */
export interface WorkerConfig {
  readonly env: RuntimeEnv;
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

function int(env: Record<string, string | undefined>, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  if (!/^[1-9][0-9]*$/.test(raw)) throw new ConfigError(`${name} must be a positive integer`);
  return Number(raw);
}

export function loadConfig(env: Record<string, string | undefined> = process.env): WorkerConfig {
  let runtime;
  try {
    runtime = checkRuntimeEnv(env);
  } catch (e) {
    throw new ConfigError(e instanceof Error ? e.message : "invalid runtime environment");
  }
  const config: WorkerConfig = {
    env: runtime.env,
    leaseSeconds: int(env, "LEVYRAIL_WORKER_LEASE_SECONDS", 60),
    pollMs: int(env, "LEVYRAIL_WORKER_POLL_MS", 1000),
    batch: int(env, "LEVYRAIL_WORKER_BATCH", 10),
    cmsTimeoutMs: int(env, "LEVYRAIL_CMS_TIMEOUT_MS", 15_000),
    devPrivateHosts: runtime.devPrivateHosts,
  };
  if (config.leaseSeconds * 1000 < 3 * config.cmsTimeoutMs)
    throw new ConfigError("the lease must be at least three CMS timeouts long");
  return config;
}
