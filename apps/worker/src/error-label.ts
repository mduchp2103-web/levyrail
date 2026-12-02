/**
 * A label for an error that is safe to log: its class name, and the PostgreSQL SQLSTATE when it
 * carries one of the five-character shape (`57P01` tells a failover from a bug). Never the
 * message, never the object: both can hold a connection URL or a tenant's text.
 */
export function errorLabel(e: unknown): string {
  const name = e instanceof Error ? e.name : "error";
  const code = typeof e === "object" && e !== null ? (e as { code?: unknown }).code : undefined;
  return typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? `${name} ${code}` : name;
}
