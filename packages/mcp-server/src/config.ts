/**
 * The server is configured from environment variables only (CLAUDE.md rule 16). A bad value stops
 * it at start-up, and no message ever contains a value: the key is a secret and a URL can carry one.
 */
export class ConfigError extends Error {
  override readonly name = "ConfigError";
}

export interface Config {
  readonly apiKey: string;
  readonly baseUrl?: string;
}

/** What the SDK accepts as a key: printable ASCII, no space. */
const KEY_PATTERN = /^[\x21-\x7E]+$/;

export function readConfig(env: Readonly<Record<string, string | undefined>>): Config {
  const apiKey = env.LEVYRAIL_API_KEY;
  if (apiKey === undefined || !KEY_PATTERN.test(apiKey))
    throw new ConfigError(
      "LEVYRAIL_API_KEY must be set to an API key: printable characters, no space or line break",
    );
  const raw = env.LEVYRAIL_BASE_URL;
  if (raw === undefined || raw === "") return { apiKey };
  const bad = new ConfigError(
    "LEVYRAIL_BASE_URL must be an http or https URL with no credentials, query or fragment",
  );
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw bad;
  }
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== ""
  )
    throw bad;
  return { apiKey, baseUrl: raw };
}
