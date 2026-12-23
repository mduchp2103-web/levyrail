/**
 * Policy templates on the dashboard (ADR-026 §2.6, §3.4), the part before the review: choosing a
 * template and typing its parameters. The catalog and `renderPolicyTemplate` are C3's, in
 * `@levyrail/contracts/api` (ADR-026 §2.1, not on main yet). The screen takes them as an argument
 * in the shape the ADR fixes, and holds no copy of a template: what is rendered is only ever the
 * catalog's own document. Nothing here is mounted until the catalog, `PUT /v1/policy` and
 * `describePolicy` are on main (ADR-026 §6).
 */
import { mul, parseDecimal, rational } from "@levyrail/money";

/** The two parameter kinds of ADR-026 §2.2. A third kind needs an amendment of the ADR. */
export type TemplateParamKind = "hosts" | "cost_cap";

/** One template as the catalog gives it (ADR-026 §2.1). */
export interface PolicyTemplateInfo {
  readonly id: string;
  readonly current: boolean;
  readonly title: string;
  readonly params: readonly TemplateParamKind[];
}

/** The closed reasons of `renderPolicyTemplate` (ADR-026 §2.1). */
export type RenderReason =
  "missing" | "unknown_key" | "out_of_bounds" | "invalid_host" | "duplicate";
export interface RenderError {
  readonly param: string;
  readonly reason: RenderReason;
}
export type RenderResult =
  | { readonly ok: true; readonly document: unknown }
  | { readonly ok: false; readonly errors: readonly RenderError[] };

export interface TemplateParams {
  readonly hosts?: readonly string[];
  readonly cost_cap?: { readonly currency: string; readonly lte_micros: string };
}

/** What the screen needs from the contract package: the catalog and its pure render function. */
export interface PolicyTemplateCatalog {
  readonly templates: readonly PolicyTemplateInfo[];
  readonly render: (id: string, params: TemplateParams) => RenderResult;
}

/** The templates screen (ADR-026 §2.6). */
export const TEMPLATES_PATH = "/policies/templates";

/**
 * `PUT /v1/policy` is implemented (spec §4.5b). The screen, its link and its title still exist only
 * when the build flag `VITE_POLICY_TEMPLATES` is "1", until the maintainer turns it on; while it is
 * off the route is never asked. Read on each call, not at import.
 */
export const templatesOn = (): boolean => import.meta.env.VITE_POLICY_TEMPLATES === "1";

/** The bounds of ADR-026 §2.2, said to the person; the catalog alone enforces them. */
export const MAX_HOSTS = 20;
export const MAX_COST = "5";

/**
 * What the screen says before the form, in the ADR's words, for a template whose document cannot
 * say it (ADR-026 §2.3, AC-S1). Keyed by the exact id: a new version of a template gets its lines
 * by a reviewed change, never by matching a prefix.
 */
export const TEMPLATE_FACTS: Readonly<Record<string, readonly string[]>> = {
  "ask-first.v1": ["This version has no rules; every action waits for a person."],
  "wordpress-ask-first.v1": [
    "A cms.* action on one of these hosts waits for a person.",
    "Every other kind of action is denied, a cms.* action on another host included.",
  ],
  "own-api-calls.v1": [
    "It allows any HTTP method to those hosts, a POST or a DELETE included. The policy has no condition on the method.",
    "It allows any port and both http and https: a host entry names the host on every port and ignores the scheme.",
    "The cost condition reads the estimate the customer declared. It is not a spending limit and not a check of what the call costs. Spending is limited by the budget, never by a policy.",
  ],
};

/** The hosts as typed: one per line, blank lines dropped, nothing else changed (no lower-casing). */
export const hostsOf = (text: string): string[] =>
  text
    .split("\n")
    .map((h) => h.trim())
    .filter((h) => h !== "");

/**
 * A typed amount in micro-units of its currency, as the canonical integer string a policy holds
 * (rule 1: no `number`). `null` when it is not a plain decimal or has more than six decimals:
 * never rounded, so the document is always what the person typed. The bounds are the catalog's.
 */
export function microsOf(text: string): string | null {
  const t = text.trim();
  if (!/^[0-9]+(\.[0-9]+)?$/.test(t)) return null;
  const micros = mul(parseDecimal(t), rational(1_000_000n));
  if (micros.den !== 1n) return null;
  return micros.num.toString();
}

export const isCurrency = (text: string): boolean => /^[A-Z]{3}$/.test(text);

/** A render error in words, with the bound it broke (AC-S2). */
export function errorWords(e: RenderError, currency: string): string {
  if (e.param === "hosts")
    switch (e.reason) {
      case "missing":
        return "Enter at least one host.";
      case "out_of_bounds":
        return `Enter from 1 to ${MAX_HOSTS} hosts, at most ${MAX_HOSTS}.`;
      case "invalid_host":
        return "Enter exact hosts such as api.example.com, with only a–z, 0–9 and hyphens: no scheme, port or path, no *., no address in digits (no last label of digits only or starting with 0x), and no -- in a label's third and fourth places.";
      case "duplicate":
        return "Enter each host once.";
      case "unknown_key":
        return "This template does not take hosts.";
    }
  if (e.param === "cost_cap")
    switch (e.reason) {
      case "missing":
        return "Enter a cost cap.";
      case "out_of_bounds":
        return `Enter a cap above 0 and at most ${MAX_COST} ${currency || "units of the currency"}.`;
      case "invalid_host":
      case "duplicate":
      case "unknown_key":
        return "This cost cap cannot be used.";
    }
  return "This value cannot be used.";
}
