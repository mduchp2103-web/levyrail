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
});

const domainsSchema = z.record(
  z.string().regex(/^[A-Z]{2}(-[A-Z0-9]+)*$/),
  z.array(z.string().regex(/^[a-z0-9.-]+\.[a-z]{2,}$/, "must be a bare domain like gov.pl")).min(1),
);

export type Source = z.output<typeof sourceSchema> & { jurisdiction: string };

export interface Catalog {
  /** Tax type per jurisdiction, from each sources file. */
  taxTypes: Map<string, (typeof TAX_TYPES)[number]>;
  sources: Map<string, Source>;
}

/** True when `host` is `domain` or a subdomain of it. */
export const onDomain = (host: string, domain: string): boolean =>
  host === domain || host.endsWith(`.${domain}`);

/** Loads knowledge/sources/*.yaml and checks it against official-domains.yaml. */
export function loadCatalog(
  sourcesDir: string,
  domainsFile: string,
): { catalog: Catalog; issues: Issue[] } {
  const issues: Issue[] = [];
  const catalog: Catalog = { taxTypes: new Map(), sources: new Map() };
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
        const host = new URL(s.url).hostname;
        if (official === undefined) {
          issues.push({
            file,
            field: `${field}.url`,
            message: `no official domains listed for ${jur} in official-domains.yaml`,
          });
        } else if (!official.some((d) => onDomain(host, d))) {
          issues.push({
            file,
            field: `${field}.url`,
            message: `tier ${String(s.tier)} source must be on an official ${jur} domain (${official.join(", ")}), got ${host}`,
          });
        }
      }
    });
    for (const tier of [1, 2] as const) {
      if (!data.sources.some((s) => s.tier === tier)) {
        issues.push({
          file,
          field: "sources",
          message: `${jur} needs at least one tier ${String(tier)} source`,
        });
      }
    }
  }
  return { catalog, issues };
}
