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

/** The documented shape (spec §1.2): it also keeps the redaction from matching ordinary text. */
const KEY_SHAPE = /^lr_(test|live)_[A-Za-z0-9_-]+$/;

export function loadConfig(env: Readonly<Record<string, string | undefined>>): Config {
  const baseUrl = env.LEVYRAIL_API_URL ?? "";
  const apiKey = env.LEVYRAIL_API_KEY ?? "";
  if (baseUrl === "") throw new ConfigError("LEVYRAIL_API_URL is not set");
  if (apiKey === "") throw new ConfigError("LEVYRAIL_API_KEY is not set");
  if (!KEY_SHAPE.test(apiKey))
    throw new ConfigError(
      "LEVYRAIL_API_KEY must be a Levyrail API key of the documented shape (its test or live prefix, then letters, digits, _ and -)",
    );
  try {
    return { apiKey, client: createClient({ apiKey, baseUrl, ...CALL_LIMITS }) };
  } catch {
    // the key and the limits are valid: only the address can be refused here
    throw new ConfigError(
      "LEVYRAIL_API_URL must be an https address (or http to localhost) with no user name, query or fragment",
    );
  }
}
