import { readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { z } from "zod";
import { type Issue, readYaml } from "./issues.js";

export const TAX_TYPES = ["vat", "gst", "consumption_tax", "sales_tax"] as const;
export const SOURCE_KINDS = [
  "law",
  "gazette",
  "guidance",
  "ruling",
  "rates_page",
  "einvoice_spec",
  "intergov",
  "secondary",
  "bill",
] as const;

const sourceSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]+$/, "id must match ^[a-z0-9-]+$"),
  /** 1 law/gazette · 2 tax authority guidance · 3 intergovernmental · 4 secondary summary */
  tier: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
  kind: z.enum(SOURCE_KINDS),
  title: z.string().min(1),
  url: z.url({ protocol: /^https$/, error: "url must be https://" }),
  language: z.string().regex(/^[a-z]{2}$/, "language must be a 2-letter ISO 639-1 code"),
  format: z.enum(["html", "pdf", "rss", "atom"]),
  frequency: z.enum(["hourly", "daily", "weekly"]),
  notes: z.string().optional(),
});

const sourceFileSchema = z.strictObject({
  jurisdiction: z.string().regex(/^[A-Z]{2}(-[A-Z0-9]+)*$/),
  tax_type: z.enum(TAX_TYPES),
  sources: z.array(sourceSchema).min(1),
  /** Tier 1 or 2 that has no readable official source yet, with the reason. */
  missing_tiers: z
    .array(
      z.strictObject({ tier: z.union([z.literal(1), z.literal(2)]), reason: z.string().min(10) }),
    )
    .default([]),
});

const domainsSchema = z.record(
  z.string().regex(/^[A-Z]{2}(-[A-Z0-9]+)*$/),
  z
    .array(
      z
        .string()
        .regex(
          /^[a-z0-9.-]+\.[a-z]{2,}(?:(?:\/[a-z0-9_~-][a-z0-9._~-]*)+\/?)?$/,
          "must be a bare domain like gov.pl, or a domain with a path like www.gov.cy/mof/",
        ),
    )
    .min(1),
);

export type Source = z.output<typeof sourceSchema> & { jurisdiction: string };

export interface TierGap {
  jurisdiction: string;
  tier: 1 | 2;
  reason: string;
}

export interface Catalog {
  /** Tax type per jurisdiction, from each sources file. */
  taxTypes: Map<string, (typeof TAX_TYPES)[number]>;
  sources: Map<string, Source>;
  /** Declared missing tiers: allowed, but always reported. */
  gaps: TierGap[];
}

/** True when `host` is `domain` or a subdomain of it. */
export const onDomain = (host: string, domain: string): boolean =>
  host === domain || host.endsWith(`.${domain}`);

/**
 * True when `url` is on an official entry. A plain entry (`gov.pl`) opens the domain and its
 * subdomains, any path. An entry with a path (`www.gov.cy/mof/`) opens that path on that exact host
 * and nothing else (founder, 7 Dec 2026): no subdomain, and a dot segment cannot leave the path
 * (`URL` resolves `..` and `%2e%2e` before the path is read).
 */
export const onOfficial = (url: URL, entry: string): boolean => {
  const slash = entry.indexOf("/");
  if (slash === -1) return onDomain(url.hostname, entry);
  if (url.hostname !== entry.slice(0, slash) || url.port !== "") return false;
  // A server may decode %2f, %5c or %2e before it resolves the path (`URL` does not): refuse them.
  if (/%2f|%5c|%2e/i.test(url.pathname)) return false;
  const prefix = entry.slice(slash).replace(/\/+$/, "");
  return url.pathname === prefix || url.pathname.startsWith(`${prefix}/`);
};

/** Loads knowledge/sources/*.yaml and checks it against official-domains.yaml. */
export function loadCatalog(
  sourcesDir: string,
  domainsFile: string,
): { catalog: Catalog; issues: Issue[] } {
  const issues: Issue[] = [];
  const catalog: Catalog = { taxTypes: new Map(), sources: new Map(), gaps: [] };
  const domains = readYaml(domainsFile, domainsSchema);
  issues.push(...domains.issues);
  const files = readdirSync(sourcesDir)
    .filter((f) => f.endsWith(".yaml"))
    .sort();
  for (const name of files) {
    const file = join(sourcesDir, name);
    const { data, issues: fileIssues } = readYaml(file, sourceFileSchema);
    issues.push(...fileIssues);
    if (data === undefined) continue;
    const jur = data.jurisdiction;
    if (basename(name, ".yaml") !== jur) {
      issues.push({ file, field: "jurisdiction", message: `"${jur}" must match the file name` });
    }
    catalog.taxTypes.set(jur, data.tax_type);
    const official = domains.data?.[jur];
    data.sources.forEach((s, i) => {
      const field = `sources.${String(i)}`;
      const first = catalog.sources.get(s.id);
      if (first !== undefined) {
        issues.push({
          file,
          field: `${field}.id`,
          message: `duplicate source id "${s.id}" (also in ${first.jurisdiction})`,
        });
      } else {
        catalog.sources.set(s.id, { ...s, jurisdiction: jur });
      }
      if (s.tier <= 2) {
        const parsed = new URL(s.url);
        const host = parsed.hostname;
        if (official === undefined) {
          issues.push({
            file,
            field: `${field}.url`,
            message: `no official domains listed for ${jur} in official-domains.yaml`,
          });
        } else if (!official.some((d) => onOfficial(parsed, d))) {
          issues.push({
            file,
            field: `${field}.url`,
            message: `tier ${String(s.tier)} source must be on an official ${jur} domain (${official.join(", ")}), got ${host}`,
          });
        }
      }
    });
    for (const tier of [1, 2] as const) {
      const present = data.sources.some((s) => s.tier === tier);
      const declared = data.missing_tiers.find((m) => m.tier === tier);
      if (!present && declared === undefined) {
        issues.push({
          file,
          field: "sources",
          message: `${jur} needs at least one tier ${String(tier)} source, or a missing_tiers entry saying why there is none`,
        });
      } else if (present && declared !== undefined) {
        issues.push({
          file,
          field: "missing_tiers",
          message: `tier ${String(tier)} is declared missing but ${jur} has a tier ${String(tier)} source: remove the entry`,
        });
      } else if (declared !== undefined) {
        catalog.gaps.push({ jurisdiction: jur, tier, reason: declared.reason });
      }
    }
  }
  return { catalog, issues };
}
