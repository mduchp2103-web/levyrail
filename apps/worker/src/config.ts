import { hostname } from "node:os";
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
  /** The longest single CMS or public-page request the worker can make: max(timeout, adapter). */
  readonly cmsDeadlineMs: number;
  /** Exact host names allowed to resolve to private/loopback addresses (development only). */
  readonly devPrivateHosts: readonly string[];
  /** This process and its release, written to `worker_heartbeats` (LEV-005 §1.6). */
  readonly heartbeat: { readonly workerId: string; readonly releaseSha: string };
}

const WORKER_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const RELEASE_SHA = /^(dev|[0-9a-f]{7,40})$/;

/**
 * - Release: `LEVYRAIL_RELEASE_SHA`, else `RENDER_GIT_COMMIT` (set by the host), else `dev`.
 * - Worker id: `LEVYRAIL_WORKER_ID`, else the host's instance id (`RENDER_INSTANCE_ID`), else
 *   host name and process id.
 * An empty variable counts as unset, as for the other worker settings. A value that is set must
 * have the format the database accepts, or start-up is refused. `dev` is not refused outside
 * development: the release is information for `/ready`, not a gate.
 */
function identity(env: Record<string, string | undefined>): WorkerConfig["heartbeat"] {
  const set = (name: string) => (env[name] ?? "") !== "";
  const shaName = set("LEVYRAIL_RELEASE_SHA")
    ? "LEVYRAIL_RELEASE_SHA"
    : set("RENDER_GIT_COMMIT")
      ? "RENDER_GIT_COMMIT"
      : null;
  const releaseSha = shaName === null ? "dev" : (env[shaName] ?? "");
  if (!RELEASE_SHA.test(releaseSha))
    throw new ConfigError(`${shaName ?? "release"} must be a git commit SHA (7 to 40 hex digits)`);
  if (set("LEVYRAIL_WORKER_ID")) {
    const given = env.LEVYRAIL_WORKER_ID ?? "";
    if (!WORKER_ID.test(given))
      throw new ConfigError(
        "LEVYRAIL_WORKER_ID must be 1 to 128 characters: letters, digits, dot, colon, underscore, hyphen",
      );
    return { workerId: given, releaseSha };
  }
  const instance = env.RENDER_INSTANCE_ID ?? "";
  const derived = `${hostname()
    .replace(/[^A-Za-z0-9._-]/g, "-")
    .slice(0, 100)}:${String(process.pid)}`;
  const workerId = WORKER_ID.test(instance)
    ? instance
    : WORKER_ID.test(derived)
      ? derived
      : `worker:${String(process.pid)}`;
  return { workerId, releaseSha };
}

/**
 * The WordPress adapter's own deadline per request (`packages/cms-wordpress/src/https.ts`, fixed
 * at 10 s; not configurable there). The lease check uses the longer of this and the configured
 * CMS timeout, so it compares the lease with the deadlines that actually run (Codex, #121).
 */
export const ADAPTER_DEADLINE_MS = 10_000;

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
    cmsDeadlineMs: 0,
    devPrivateHosts: runtime.devPrivateHosts,
    heartbeat: identity(env),
  };
  // The public-page check runs with the configured timeout; the adapter with its own deadline.
  // A dispatch makes two CMS calls (read, write) and a verify job two requests (read-back,
  // public page): three of the longest deadline leave room for both plus the database phases.
  const cmsDeadlineMs = Math.max(config.cmsTimeoutMs, ADAPTER_DEADLINE_MS);
  if (config.leaseSeconds * 1000 < 3 * cmsDeadlineMs)
    throw new ConfigError(
      `the lease must be at least three CMS timeouts long: 3 × max(LEVYRAIL_CMS_TIMEOUT_MS, the adapter's ${String(ADAPTER_DEADLINE_MS)} ms) = ${String(3 * cmsDeadlineMs)} ms`,
    );
  return { ...config, cmsDeadlineMs };
}
