import { assertIsoDate, dateWindows } from "./dates.js";
import { ecbUrl, parseEcbCsv } from "./ecb.js";
import { NBP_MAX_DAYS, nbpUrl, parseNbpXml } from "./nbp.js";
import type { FxSource, PublishedRate } from "./rate.js";

export type FetchText = (url: string) => Promise<{ status: number; text: () => Promise<string> }>;

const defaultFetch: FetchText = (url) => fetch(url, { signal: AbortSignal.timeout(60_000) });

/**
 * Downloads every rate the source published in [from, to]. Days without a
 * publication simply have no rates. Both sources answer 404 for "no data".
 * Days after `today` (UTC) are not asked for: NBP rejects such ranges with 400.
 */
export async function downloadRates(
  source: FxSource,
  from: string,
  to: string,
  fetchText: FetchText = defaultFetch,
  today: string = new Date().toISOString().slice(0, 10),
): Promise<PublishedRate[]> {
  assertIsoDate(to, "to");
  const end = to < today ? to : today;
  if (from > end) return [];
  const windows = dateWindows(from, end, source === "NBP" ? NBP_MAX_DAYS : 366);
  const out: PublishedRate[] = [];
  for (const [start, end] of windows) {
    const url = source === "NBP" ? nbpUrl(start, end) : ecbUrl(start, end);
    const res = await fetchText(url);
    if (res.status === 404) continue;
    if (res.status !== 200) throw new Error(`${source}: HTTP ${res.status} for ${url}`);
    const body = await res.text();
    const rates = source === "NBP" ? parseNbpXml(body) : parseEcbCsv(body);
    out.push(...rates.filter((r) => r.rateDate >= start && r.rateDate <= end));
  }
  return out;
}
