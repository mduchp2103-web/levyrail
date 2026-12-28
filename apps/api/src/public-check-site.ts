// The "site" of a check (ADR-038 §2.7): the registrable domain of its host, the unit that the per-site
// count counts, so that `a.example.com` and `b.example.com` are one site. The public suffix list is not
// shipped (adding it needs the maintainer's approval, §2.7); this is the last two labels, or the last
// three when the last two are a known two-label ending. It can only be STRICTER than the list (more
// names counted as one site), never looser: a name that the list would split (`github.io`) is one site
// here. Pure; the host is the lower-case `xn--` form that the contract's address check already gave.

/** Two-label endings under which a person registers a third-level name (not the full list). */
const TWO_LABEL_ENDINGS: ReadonlySet<string> = new Set([
  "co.uk",
  "org.uk",
  "ac.uk",
  "gov.uk",
  "me.uk",
  "ltd.uk",
  "plc.uk",
  "net.uk",
  "sch.uk",
  "com.au",
  "net.au",
  "org.au",
  "edu.au",
  "gov.au",
  "id.au",
  "com.pl",
  "net.pl",
  "org.pl",
  "edu.pl",
  "gov.pl",
  "co.nz",
  "org.nz",
  "net.nz",
  "govt.nz",
  "co.jp",
  "ne.jp",
  "or.jp",
  "ac.jp",
  "com.br",
  "net.br",
  "org.br",
  "com.cn",
  "net.cn",
  "org.cn",
  "gov.cn",
  "co.in",
  "net.in",
  "org.in",
  "gov.in",
  "ac.in",
  "co.za",
  "org.za",
  "com.mx",
  "com.tr",
  "com.ar",
  "co.kr",
  "com.sg",
  "com.hk",
  "com.tw",
  "com.ua",
  "com.es",
  "org.es",
]);

/** The host without a trailing dot and a leading `www.`, lower case. */
export function siteHost(host: string): string {
  return host
    .toLowerCase()
    .replace(/\.$/, "")
    .replace(/^www\./, "");
}

/** The registrable domain, as far as the short list above knows it. */
export function registrableDomain(host: string): string {
  const stripped = siteHost(host);
  // Never a single label: `www.com` stays `www.com` (stripping its `www.` would leave `com`).
  if (!stripped.includes(".")) return host.toLowerCase().replace(/\.$/, "");
  const labels = stripped.split(".");
  if (labels.length <= 2) return labels.join(".");
  const last2 = labels.slice(-2).join(".");
  return TWO_LABEL_ENDINGS.has(last2) ? labels.slice(-3).join(".") : last2;
}
