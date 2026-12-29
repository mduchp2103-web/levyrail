/**
 * The configuration, from environment variables only (docs/integrations/mcp-server.md, Scope). The
 * key must have the documented shape; the address is checked by the SDK itself (`createClient`):
 * https, or http to this computer, no user name, query or fragment. No message here repeats a
 * value: the key and an address with credentials are secrets.
 */
import { createClient, type LevyrailClient } from "@levyrail/sdk";

export class ConfigError extends Error {
  override readonly name = "ConfigError";
}

export interface Config {
  readonly apiKey: string;
  readonly client: LevyrailClient;
  /** `LEVYRAIL_MCP_VERIFY` (see `verifyModeOf`); absent means `auto`. */
  readonly verify?: VerifyMode;
  /** `LEVYRAIL_MCP_PUBLIC_CHECK=on` (see `publicCheckOf`); absent means off. */
  readonly publicCheck?: true;
}

/**
 * Whether `verify` and `get_verification` are offered (ADR-032; docs/integrations/mcp-server.md):
 * `auto` asks `GET /v1/usage` whether the API serves verifications (the default); `on` offers them
 * without asking, for an API that serves `POST /v1/verifications` before its usage answer says so;
 * `off` never offers them. The tools call the API either way; the API still decides.
 */
export type VerifyMode = "auto" | "on" | "off";

/** `LEVYRAIL_MCP_VERIFY`: unset or empty is `auto`; any other value than the three stops the start. */
export function verifyModeOf(env: Readonly<Record<string, string | undefined>>): VerifyMode {
  const v = env.LEVYRAIL_MCP_VERIFY ?? "";
  if (v === "") return "auto";
  if (v === "auto" || v === "on" || v === "off") return v;
  throw new ConfigError("LEVYRAIL_MCP_VERIFY must be auto, on or off");
}

/** `LEVYRAIL_MCP_PUBLIC_CHECK` (ADR-038 §8): only `on` offers `check_public_page`; unset is off. */
export function publicCheckOf(env: Readonly<Record<string, string | undefined>>): boolean {
  const v = env.LEVYRAIL_MCP_PUBLIC_CHECK ?? "";
  if (v === "" || v === "off") return false;
  if (v === "on") return true;
  throw new ConfigError("LEVYRAIL_MCP_PUBLIC_CHECK must be on or off");
}

/** Whether to offer the two tools now: `auto` asks the API through `offered`, once per call. */
export async function verifyOffered(
  mode: VerifyMode | undefined,
  offered: () => Promise<boolean>,
): Promise<boolean> {
  if (mode === "on") return true;
  if (mode === "off") return false;
  return offered();
}

/**
 * The limits of one tool call. An MCP client gives up on a request after 60 s by default
 * (`DEFAULT_REQUEST_TIMEOUT_MSEC` of the MCP SDK); a proposal still running then would never hand
 * the agent its `idempotency_key`. The worst case is every attempt timing out and every wait at
 * its longest: (1 + 1) attempts x 15 s + 1 wait x 5 s = 35 s, well under 60 s. A `Retry-After`
 * longer than `maxWaitMs` is not waited for (the SDK stops and reports it). No variable overrides
 * these.
 */
export const CALL_LIMITS = { timeoutMs: 15_000, maxRetries: 1, maxWaitMs: 5_000 } as const;

/** The longest one call can take with these limits: every attempt times out, every wait is full. */
export const worstCaseMs = (l: { timeoutMs: number; maxRetries: number; maxWaitMs: number }) =>
  (l.maxRetries + 1) * l.timeoutMs + l.maxRetries * l.maxWaitMs;

/**
 * `report_result` makes two calls, the permission and then the report. It starts the report only
 * within this time of its own start: 20 s and the longest report (35 s) are 55 s, still under the
 * client's 60 s. Later it reports nothing and says so; the same call again is a replay, and safe.
 */
export const REPORT_START_LIMIT_MS = 20_000;

/** The documented shape (spec §1.2): it also keeps the redaction from matching ordinary text. */
const KEY_SHAPE = /^lr_(test|live)_[A-Za-z0-9_-]+$/;

/**
 * The API's address: `LEVYRAIL_API_URL`, else `LEVYRAIL_BASE_URL`, the name that the SDKs' examples
 * use, so one environment serves both. When both are set, `LEVYRAIL_API_URL` is the one.
 */
export const apiUrlOf = (env: Readonly<Record<string, string | undefined>>): string =>
  env.LEVYRAIL_API_URL || env.LEVYRAIL_BASE_URL || "";

export function loadConfig(env: Readonly<Record<string, string | undefined>>): Config {
  const baseUrl = apiUrlOf(env);
  const apiKey = env.LEVYRAIL_API_KEY ?? "";
  if (baseUrl === "")
    throw new ConfigError("LEVYRAIL_API_URL is not set (LEVYRAIL_BASE_URL is read too)");
  if (apiKey === "") throw new ConfigError("LEVYRAIL_API_KEY is not set");
  if (!KEY_SHAPE.test(apiKey))
    throw new ConfigError(
      "LEVYRAIL_API_KEY must be a Levyrail API key of the documented shape (its test or live prefix, then letters, digits, _ and -)",
    );
  const verify = verifyModeOf(env);
  const publicCheck = publicCheckOf(env) ? { publicCheck: true as const } : {};
  try {
    const client = createClient({ apiKey, baseUrl, ...CALL_LIMITS });
    // only when the variable is set: an absent mode is `auto`, and the object stays as it was
    return { apiKey, client, ...(verify === "auto" ? {} : { verify }), ...publicCheck };
  } catch {
    // the key and the limits are valid: only the address can be refused here
    throw new ConfigError(
      "LEVYRAIL_API_URL (or LEVYRAIL_BASE_URL) must be an https address (or http to localhost) with no user name, query or fragment",
    );
  }
}
