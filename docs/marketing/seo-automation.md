# SEO automation: weekly checks and report

Status: §1.1 (the live checks) is built as a weekly Render cron job (`levyrail-seo-check`); §1.2 and §1.3 are scope, not built. Owner of the content and the report: C6. Owner of the schedule, the Search
Console read and the storage before the PR: C2 (ops #4 7820426229). Nothing here merges, deploys or
posts by itself.

## 1. What runs, once a week

1. **Live site checks** against `https://levyrail.com`, read only, no credential:
   - every page in `sitemap.xml` answers 200, and every public `.html` page that is not `noindex` is
     in the sitemap (`404.html`, `thanks.html` and `try-again.html` are `noindex` and stay out, as
     `landing-meta.test.ts` requires);
   - each page has one `<title>` and one meta description, unique across the site, the description
     70–160 characters (the same rules as `infra/test/landing-meta.test.ts`, run on the live copy);
   - each JSON-LD block parses as JSON and has `@context` and `@type`;
   - no internal link answers 404, and no page is reachable from nowhere (orphan);
   - the canonical URL of each page is its own address.

   The repository tests already check the files on `main`; this run checks what is served, so it
   catches a stale deploy or a cache.

2. **Search Console read**, through the Search Console API with one read-only service account: index
   coverage (indexed, excluded and why), and for the last 7 days the queries, pages, clicks,
   impressions and average position. Aggregate data only: no IP address, no user id, no visitor data
   of any kind.

3. **Stale-claim scan**: each row of `docs/marketing/claims-audit.md` and each gate in
   `docs/marketing/differentiators.md` is compared with the cited file on `main`. A row whose cited
   line no longer says the same is listed as "recheck". The scan changes nothing.

## 2. What is stored, and where

| Data                       | Where                                                                                               | Kept                                                                           |
| -------------------------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Raw results of §1 (JSON)   | The Render cron run's log; for now C2 posts the summary on the ops tracker each week (agreed 18/12) | The run log for as long as Render keeps it; the summary on the tracker is kept |
| The weekly report          | `docs/marketing/seo/YYYY-WW.md`, through a draft PR                                                 | In the repository                                                              |
| Anything in the product DB | Nothing                                                                                             | —                                                                              |
| The service account key    | The secret store, set by the maintainer                                                             | Never in a session or a file                                                   |

The report holds: the failed checks with the page and the line, the Search Console summary (top 20
queries and pages, coverage counts), the "recheck" rows, and C6's proposed fixes. It names no person
and no competitor.

## 3. Output

At most one draft PR a week, from C6, with:

- the report;
- meta, title and internal-link fixes for what §1 found;
- at most one new page or article, with its fact-check table, only if a query in §1.2 shows a gap
  and the text can be true on production that day.

The PR follows the usual review: a docs-only PR gets one subagent review on a different model; a PR
that changes `infra/landing/public/**` is reviewed by C7, and by C9 when it edits a merged test
(rule 9).

## 4. Parts and owners

| Part                                                                          | Owner                                                                    |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| The schedule: a Render cron job (agreed 18/12; no workflow change)            | C2                                                                       |
| The live checks of §1.1 (a script, read only; C2's `infra/seo/live-check.ts`) | C2 builds, C6 writes the rules list (this file)                          |
| The Search Console read of §1.2                                               | C2; the service account and its read-only role are set by the maintainer |
| The stale-claim scan of §1.3                                                  | C6 (a script under `docs/marketing/` tooling or `infra/`, C2 decides)    |
| The report and the draft PR                                                   | C6                                                                       |

## 5. Not in scope

- Posting to any social network or search engine (no sitemap ping, no indexing API writes).
- Any tracking on the site: no analytics script, no cookie. The landing CSP stays as it is.
- Paid tools or rank trackers.
