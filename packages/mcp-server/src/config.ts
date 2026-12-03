/**
 * The configuration, from environment variables only (docs/integrations/mcp-server.md, Scope). The
 * address and the key are checked by the SDK itself (`createClient`): https, or http to this
 * computer, no user name, query or fragment; a key of printable characters with no space. No
 * message here repeats a value: the key and an address with credentials are secrets.
 */
import { createClient, type LevyrailClient } from "@levyrail/sdk";

export class ConfigError extends Error {
  override readonly name = "ConfigError";
}

export interface Config {
  readonly apiKey: string;
  readonly client: LevyrailClient;
}

export function loadConfig(env: Readonly<Record<string, string | undefined>>): Config {
  const baseUrl = env.LEVYRAIL_API_URL ?? "";
  const apiKey = env.LEVYRAIL_API_KEY ?? "";
  if (baseUrl === "") throw new ConfigError("LEVYRAIL_API_URL is not set");
  if (apiKey === "") throw new ConfigError("LEVYRAIL_API_KEY is not set");
  try {
    createClient({ apiKey: "lr_check", baseUrl });
  } catch {
    throw new ConfigError(
      "LEVYRAIL_API_URL must be an https address (or http to localhost) with no user name, query or fragment",
    );
  }
  try {
    return { apiKey, client: createClient({ apiKey, baseUrl }) };
  } catch {
    throw new ConfigError(
      "LEVYRAIL_API_KEY must be a non-empty string of printable characters, no spaces",
    );
  }
}
