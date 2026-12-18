// The URL of a webhook endpoint (docs/api-spec-v1.md §4.19; ADR-028 §2.1), checked when it is saved,
// on the parsed URL (WHATWG) and stored as its serialised `href`. The URL may carry a token in its
// query, so it is a secret: nothing here returns it in an error or a log line. The destination is
// checked again, by the sender, on every delivery (public addresses only, no redirect followed); this
// check only keeps a form that can never work, or that names a place no customer owns, out of the table.
export const WEBHOOK_URL_MAX = 2048;

/** Name suffixes that never lead to a customer's server. */
const REFUSED_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".arpa",
  ".invalid",
  ".test",
  ".example",
];

export type WebhookUrlCheck = { readonly ok: true; readonly href: string } | { readonly ok: false };

const REFUSED: WebhookUrlCheck = { ok: false };

export function checkWebhookUrl(raw: string): WebhookUrlCheck {
  if (raw.length === 0 || raw.length > WEBHOOK_URL_MAX) return REFUSED;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return REFUSED;
  }
  if (u.protocol !== "https:") return REFUSED;
  if (u.username !== "" || u.password !== "") return REFUSED;
  if (u.hash !== "" || raw.includes("#")) return REFUSED;
  // The default port and `:443` both parse to an empty port; any other one is refused.
  if (u.port !== "") return REFUSED;
  const host = u.hostname.toLowerCase();
  // An IP literal in any spelling: `127.1`, `0x7f.1`, `2130706433` all parse to a dotted quad, and an
  // IPv6 literal keeps its brackets.
  if (host.startsWith("[") || /^[0-9.]+$/.test(host)) return REFUSED;
  const labels = host.split(".");
  if (labels.length < 2 || labels.some((l) => l === "")) return REFUSED;
  if (REFUSED_SUFFIXES.some((s) => host.endsWith(s))) return REFUSED;
  if (u.href.length > WEBHOOK_URL_MAX) return REFUSED;
  return { ok: true, href: u.href };
}

/** The scheme and host only, for a person who may not read the whole URL (a `viewer` or an `approver`). */
export function webhookUrlOrigin(href: string): string {
  return new URL(href).origin;
}
