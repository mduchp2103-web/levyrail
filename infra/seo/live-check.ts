// Weekly live-site check (docs/marketing/seo-automation.md §1.1, C6 rules, C2 script). Read only,
// no credential, no cookie: it GETs the sitemap and every page in it on one origin and reports what
// is served. The repository tests (infra/test/landing-meta.test.ts) check the files on `main`; this
// checks the deployed copy, so a stale deploy or a cache shows up here.
//
//   tsx infra/seo/live-check.ts                      (origin: https://levyrail.com)
//   SEO_CHECK_ORIGIN=https://staging.example tsx infra/seo/live-check.ts
//
// It prints one JSON report on stdout and exits 1 when any check failed (2 when the sitemap itself
// could not be read). A finding names the page and the rule, never a header or a body. At most
// MAX_PAGES pages and MAX_LINK_PROBES other internal links are fetched, one request at a time, each
// with a timeout and a body limit of MAX_BODY_BYTES: a hostile or broken site cannot make the run
// unbounded in time, requests or memory. Redirects are never followed.
import { isMain } from "../seed/seed.js";

export const DEFAULT_ORIGIN = "https://levyrail.com";
export const MAX_PAGES = 200;
export const MAX_LINKS_PER_PAGE = 200;
/** Distinct internal links that are not in the sitemap and are probed, over the whole run. */
export const MAX_LINK_PROBES = 300;
/** A page or a probe larger than this is a finding, never read to its end. */
export const MAX_BODY_BYTES = 2_000_000;
export const REQUEST_TIMEOUT_MS = 15_000;
export const DESCRIPTION_MIN = 70;
export const DESCRIPTION_MAX = 160;

export type Fetch = (
  url: string,
  init: { readonly redirect: "manual"; readonly signal: AbortSignal },
) => Promise<{
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  /** Present on a real `fetch` answer: read in chunks so the body limit holds. */
  readonly body?: ReadableStream<Uint8Array> | null;
  text(): Promise<string>;
}>;

export interface Finding {
  readonly check:
    | "sitemap"
    | "status"
    | "title"
    | "description"
    | "unique"
    | "json_ld"
    | "canonical"
    | "link"
    | "link_budget"
    | "orphan"
    | "noindex"
    | "not_in_sitemap";
  readonly page: string;
  readonly detail: string;
}

export interface Report {
  readonly origin: string;
  readonly checked: number;
  readonly findings: readonly Finding[];
}

const decode = (s: string): string =>
  s
    .replace(/\s+/g, " ")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .trim();

const head = (html: string): string => html.split("</head>")[0] ?? "";

const metaDescriptions = (html: string): string[] =>
  [...head(html).matchAll(/<meta\s+name="description"\s+content="([^"]*)"/g)].map((m) =>
    decode(m[1] ?? ""),
  );

const titles = (html: string): string[] =>
  [...head(html).matchAll(/<title>([^<]*)<\/title>/g)].map((m) => decode(m[1] ?? ""));

const canonicals = (html: string): string[] =>
  [...head(html).matchAll(/<link\s+rel="canonical"\s+href="([^"]*)"/g)].map((m) => m[1] ?? "");

const noindexed = (html: string): boolean =>
  [...head(html).matchAll(/<meta\s+name="robots"\s+content="([^"]*)"/g)].some((m) =>
    /(^|[\s,])noindex([\s,]|$)/i.test(m[1] ?? ""),
  );

const jsonLdBlocks = (html: string): string[] =>
  [...html.matchAll(/<script\s+type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)].map(
    (m) => m[1] ?? "",
  );

/** Same-origin internal addresses an `<a href>` points to, as absolute URLs without a fragment. */
export function internalLinks(html: string, pageUrl: string, origin: string): string[] {
  const found = new Set<string>();
  for (const m of html.matchAll(/<a\s[^>]*?href="([^"]*)"/g)) {
    const raw = (m[1] ?? "").trim();
    if (raw === "" || /^(mailto:|tel:|javascript:|#)/i.test(raw)) continue;
    let url: URL;
    try {
      url = new URL(raw.replace(/&amp;/g, "&"), pageUrl);
    } catch {
      continue;
    }
    if (url.origin !== origin) continue;
    url.hash = "";
    found.add(url.toString());
  }
  return [...found];
}

const sitemapLocs = (xml: string): string[] =>
  [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => decode(m[1] ?? ""));

type Got = { status: number; body: string; html: boolean } | { error: string };

/** The body of an answer, at most MAX_BODY_BYTES; `null` when it is larger. */
async function readBody(res: Awaited<ReturnType<Fetch>>): Promise<string | null> {
  const reader = res.body?.getReader();
  if (reader === undefined) {
    const text = await res.text();
    return text.length > MAX_BODY_BYTES ? null : text;
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

async function get(fetchFn: Fetch, url: string): Promise<Got> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, REQUEST_TIMEOUT_MS);
  try {
    const res = await fetchFn(url, { redirect: "manual", signal: controller.signal });
    if (res.status !== 200) {
      await res.body?.getReader().cancel();
      return { status: res.status, body: "", html: false };
    }
    const body = await readBody(res);
    if (body === null) return { error: "body too large" };
    const html = /^text\/html\b/i.test(res.headers.get("content-type") ?? "");
    return { status: 200, body, html };
  } catch (e) {
    return { error: e instanceof Error && e.name === "AbortError" ? "timeout" : "network" };
  } finally {
    clearTimeout(timer);
  }
}

export async function checkSite(fetchFn: Fetch, origin: string): Promise<Report> {
  const findings: Finding[] = [];
  const add = (check: Finding["check"], page: string, detail: string): void => {
    findings.push({ check, page, detail });
  };
  const root = new URL(origin).origin;
  const sm = await get(fetchFn, `${root}/sitemap.xml`);
  if ("error" in sm || sm.status !== 200) {
    add("sitemap", "/sitemap.xml", "error" in sm ? sm.error : `status ${String(sm.status)}`);
    return { origin: root, checked: 0, findings };
  }
  const locs = sitemapLocs(sm.body);
  if (locs.length === 0) add("sitemap", "/sitemap.xml", "no <loc> entries");
  if (locs.length > MAX_PAGES)
    add("sitemap", "/sitemap.xml", `more than ${String(MAX_PAGES)} pages`);
  const urls: string[] = [];
  const seenLocs = new Set<string>();
  for (const l of locs) {
    if (seenLocs.has(l)) {
      add("sitemap", l.slice(0, 200), "listed twice");
      continue;
    }
    seenLocs.add(l);
    let u: URL | undefined;
    try {
      u = new URL(l);
    } catch {
      u = undefined;
    }
    if (u === undefined || u.origin !== root)
      add("sitemap", l.slice(0, 200), "not an address on the origin");
    else if (urls.length < MAX_PAGES) urls.push(l);
  }

  const titleSeen = new Map<string, string>();
  const descSeen = new Map<string, string>();
  const linkedFrom = new Map<string, Set<string>>();
  const linkStatus = new Map<string, number | string>();
  const inSitemap = new Set(urls);

  for (const url of urls) {
    const page = new URL(url).pathname;
    const res = await get(fetchFn, url);
    if ("error" in res) {
      add("status", page, res.error);
      continue;
    }
    if (res.status !== 200) {
      add("status", page, `status ${String(res.status)}`);
      continue;
    }
    const html = res.body;
    if (noindexed(html)) add("noindex", page, "a sitemap page says noindex");
    const t = titles(html);
    if (t.length !== 1) add("title", page, `${String(t.length)} <title> elements`);
    else if (t[0] === "") add("title", page, "empty title");
    else {
      const first = titleSeen.get(t[0] ?? "");
      if (first !== undefined) add("unique", page, `same title as ${first}`);
      else titleSeen.set(t[0] ?? "", page);
    }
    const d = metaDescriptions(html);
    if (d.length !== 1) add("description", page, `${String(d.length)} meta descriptions`);
    else {
      const text = d[0] ?? "";
      if (text.length < DESCRIPTION_MIN || text.length > DESCRIPTION_MAX)
        add(
          "description",
          page,
          `length ${String(text.length)}, expected ${String(DESCRIPTION_MIN)} to ${String(DESCRIPTION_MAX)}`,
        );
      const first = descSeen.get(text);
      if (first !== undefined) add("unique", page, `same description as ${first}`);
      else descSeen.set(text, page);
    }
    const c = canonicals(html);
    if (c.length !== 1 || c[0] !== url)
      add(
        "canonical",
        page,
        c.length === 1
          ? "canonical is not the page's own address"
          : `${String(c.length)} canonical links`,
      );
    for (const [i, block] of jsonLdBlocks(html).entries()) {
      try {
        const parsed = JSON.parse(block) as unknown;
        const objects = Array.isArray(parsed) ? parsed : [parsed];
        const bad = objects.some(
          (o) =>
            typeof o !== "object" ||
            o === null ||
            !("@context" in o) ||
            !("@type" in o || "@graph" in o),
        );
        if (bad) add("json_ld", page, `block ${String(i + 1)} lacks @context or @type`);
      } catch {
        add("json_ld", page, `block ${String(i + 1)} is not valid JSON`);
      }
    }
    for (const link of internalLinks(html, url, root).slice(0, MAX_LINKS_PER_PAGE)) {
      const set = linkedFrom.get(link) ?? new Set<string>();
      set.add(page);
      linkedFrom.set(link, set);
    }
  }

  const probeable = [...linkedFrom.keys()].filter((l) => !inSitemap.has(l));
  for (const link of probeable.slice(0, MAX_LINK_PROBES)) {
    const res = await get(fetchFn, link);
    linkStatus.set(link, "error" in res ? res.error : res.status);
    // A page that answers HTML, is linked and is neither in the sitemap nor noindex should be indexed.
    if (!("error" in res) && res.status === 200 && res.html && !noindexed(res.body))
      add(
        "not_in_sitemap",
        new URL(link).pathname,
        "an HTML page that is linked and not in the sitemap",
      );
  }
  if (probeable.length > MAX_LINK_PROBES)
    add(
      "link_budget",
      "/",
      `${String(probeable.length - MAX_LINK_PROBES)} internal links were not probed (limit ${String(MAX_LINK_PROBES)})`,
    );
  for (const [link, status] of linkStatus) {
    // A redirect from an internal link is allowed (301/308); only a missing or failing one is a finding.
    if (typeof status === "number" && status >= 200 && status < 400) continue;
    const from = [...(linkedFrom.get(link) ?? [])].sort()[0] ?? "";
    add(
      "link",
      new URL(link).pathname,
      `${typeof status === "number" ? `status ${String(status)}` : status}, linked from ${from}`,
    );
  }
  for (const url of urls) {
    if (url === `${root}/` || url === root) continue;
    const inbound = [...(linkedFrom.get(url) ?? [])].filter((p) => p !== new URL(url).pathname);
    if (inbound.length === 0)
      add("orphan", new URL(url).pathname, "no other sitemap page links to it");
  }
  return { origin: root, checked: urls.length, findings };
}

export async function main(env: NodeJS.ProcessEnv, fetchFn: Fetch): Promise<number> {
  const origin = env["SEO_CHECK_ORIGIN"] ?? DEFAULT_ORIGIN;
  if (!/^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(origin)) {
    console.error("SEO_CHECK_ORIGIN must be an https origin without a path");
    return 2;
  }
  const report = await checkSite(fetchFn, origin);
  console.log(JSON.stringify(report, null, 2));
  if (report.checked === 0) return 2;
  return report.findings.length === 0 ? 0 : 1;
}

if (isMain(process.argv[1], import.meta.url)) {
  main(process.env, (url, init) => fetch(url, init))
    .then((code) => {
      process.exitCode = code;
    })
    .catch(() => {
      console.error("live check failed to run");
      process.exitCode = 2;
    });
}
