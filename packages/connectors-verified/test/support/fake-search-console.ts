// A fake Search Console for the verification tests: sitemaps per site in memory, and the
// `connector_read` port the worker will supply, built on it. Like the real port (ADR-011b) it reads
// only with the grant of an account whose host is the plan's canonical `site_url`, sends nothing
// for a site with no live account (`no_credential`), and reads only the plan's sitemap. A sitemap
// Google does not list is a `404`: no object.
import type {
  ConnectorRead,
  SearchConsoleReadRequest,
  SearchConsoleSitemapObject,
} from "../../src/index.js";

export interface FakeSitemap {
  site_url: string;
  path: string;
  last_submitted: string | null;
  last_downloaded?: string | null;
  is_pending?: boolean;
  errors?: string;
  warnings?: string;
  /** A broken provider that answers another sitemap's path for this one. */
  answer_path?: string;
}

export type FakeSearchConsoleMode = "ok" | "unavailable" | "truncated" | "two";

export function fakeSearchConsole(sites: string[], sitemaps: FakeSitemap[] = []) {
  const calls: { method: string; host: string; path: string }[] = [];
  const state = { mode: "ok" as FakeSearchConsoleMode };
  const port =
    (context: { token_issued_at: string; reported_object_id: string | null }) =>
    (req: SearchConsoleReadRequest): Promise<ConnectorRead<SearchConsoleSitemapObject>> => {
      const { site, feedpath } = req.params;
      // No live account of the org for this site: no grant to read with, so nothing is sent.
      if (!sites.includes(site.url))
        return Promise.resolve({ result: "unavailable", code: "no_credential" });
      if (state.mode === "unavailable")
        return Promise.resolve({ result: "unavailable", code: "provider_unavailable" });
      const enc = encodeURIComponent;
      calls.push({
        method: "GET",
        host: "searchconsole.googleapis.com",
        path: `/webmasters/v3/sites/${enc(site.url)}/sitemaps/${enc(feedpath)}`,
      });
      const found = sitemaps.find((m) => m.site_url === site.url && m.path === feedpath);
      const objects: SearchConsoleSitemapObject[] =
        found === undefined
          ? []
          : [
              {
                path: found.answer_path ?? found.path,
                last_submitted: found.last_submitted,
                last_downloaded: found.last_downloaded ?? null,
                is_pending: found.is_pending ?? false,
                errors: found.errors ?? "0",
                warnings: found.warnings ?? "0",
              },
            ];
      return Promise.resolve({
        result: "ok",
        context,
        objects: state.mode === "two" ? [...objects, ...objects] : objects,
        truncated: state.mode === "truncated",
      });
    };
  return { sitemaps, calls, state, port };
}
