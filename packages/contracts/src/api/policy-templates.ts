// ADR-026 §2.1–§2.3 (docs/api-spec-v1.md §4.5b): the static catalog of policy templates. A template
// renders an ordinary `levyrail.policy.v1` document from a closed set of typed parameters. Pure and
// deterministic: no clock, network, tenant data or model. A value out of bounds is an error, never
// clamped, so the document is always what the person typed. No route renders a template; the
// dashboard renders it here and publishes the document with `PUT /v1/policy`.
import { PolicyDocument } from "./policy.js";
import { hostReadAsWritten } from "./policy-text.js";

export type PolicyTemplateParam = "hosts" | "cost_cap";

export type PolicyTemplateErrorReason =
  "missing" | "unknown_key" | "out_of_bounds" | "invalid_host" | "duplicate";

/**
 * One refusal. `param` is `id` for an unknown or malformed template id, `params` when `params` is
 * not an object, the parameter for a missing or out-of-bounds value, or the key itself for an
 * `unknown_key` (`cost_cap.<key>` for a key inside `cost_cap`). `index` is the entry's
 * position in `hosts` for an `invalid_host` or a `duplicate`.
 */
export interface PolicyTemplateError {
  readonly param: string;
  readonly reason: PolicyTemplateErrorReason;
  readonly index?: number;
}

export interface PolicyTemplateCostCap {
  readonly currency: string;
  readonly lte_micros: string;
}

export interface PolicyTemplateParams {
  readonly hosts?: readonly string[];
  readonly cost_cap?: PolicyTemplateCostCap;
}

export type PolicyTemplateResult =
  | { readonly ok: true; readonly document: PolicyDocument }
  | { readonly ok: false; readonly errors: readonly PolicyTemplateError[] };

export interface PolicyTemplate {
  /** `^[a-z0-9-]{1,48}\.v[1-9][0-9]*$`; a published id never changes. */
  readonly id: string;
  /** A superseded version stays and still renders; the chooser lists only current ones. */
  readonly current: boolean;
  /** At most 60 characters; names a use, never what the template allows or denies. */
  readonly title: string;
  readonly params: readonly PolicyTemplateParam[];
  readonly render: (params: unknown) => PolicyTemplateResult;
}

export const POLICY_TEMPLATE_ID = /^[a-z0-9-]{1,48}\.v[1-9][0-9]*$/;
/** ADR-026 §2.2: 1 to 20 hosts; a cost cap from 1 micro-unit to 5 units of its currency. */
export const POLICY_TEMPLATE_MAX_HOSTS = 20;
export const POLICY_TEMPLATE_MAX_COST_MICROS = 5_000_000n;

const SCHEMA = "levyrail.policy.v1";
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const CURRENCY = /^[A-Z]{3}$/;
const MICROS = /^[1-9][0-9]{0,15}$/;

const isPlainObject = (v: unknown): v is Record<string, unknown> => {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

/**
 * An exact host every parser reads the same way (ADR-026 §2.2): lower-case letters, digits and
 * hyphens in labels, no `*.`, a last label that is not all digits and does not start with `0x`,
 * and read as written (ADR-025 §2.2, from `describePolicy`'s module).
 */
const isTemplateHost = (h: string): boolean => {
  if (h.length === 0 || h.length > 253) return false;
  const labels = h.split(".");
  if (!labels.every((l) => LABEL.test(l))) return false;
  const last = labels[labels.length - 1] ?? "";
  // an IPv4 form another parser may read as an address, whatever `new URL` reads here
  if (/^[0-9]+$/.test(last) || last.startsWith("0x")) return false;
  return hostReadAsWritten(h);
};

const checkHosts = (v: unknown, errors: PolicyTemplateError[]): readonly string[] | null => {
  if (!Array.isArray(v) || Object.getPrototypeOf(v) !== Array.prototype) {
    errors.push({ param: "hosts", reason: "out_of_bounds" });
    return null;
  }
  // the bound first (ADR-026 §2.2): a copy of a huge sparse array would hang or throw
  const length = (v as unknown[]).length;
  if (length < 1 || length > POLICY_TEMPLATE_MAX_HOSTS) {
    errors.push({ param: "hosts", reason: "out_of_bounds" });
    return null;
  }
  // copy by index up to the bounded length: never the iterator or a second length (what is
  // copied is what was bounded); a hole reads as undefined, which is an invalid host
  const hosts: unknown[] = [];
  for (let i = 0; i < length; i++) hosts.push((v as unknown[])[i]);
  const seen = new Set<string>();
  const before = errors.length;
  hosts.forEach((h, index) => {
    if (typeof h !== "string" || !isTemplateHost(h)) {
      errors.push({ param: "hosts", reason: "invalid_host", index });
    } else if (seen.has(h)) {
      errors.push({ param: "hosts", reason: "duplicate", index });
    } else seen.add(h);
  });
  return errors.length === before ? (hosts as string[]) : null;
};

const checkCostCap = (v: unknown, errors: PolicyTemplateError[]): PolicyTemplateCostCap | null => {
  if (!isPlainObject(v)) {
    errors.push({ param: "cost_cap", reason: "out_of_bounds" });
    return null;
  }
  const before = errors.length;
  for (const k of Object.keys(v))
    if (k !== "currency" && k !== "lte_micros")
      errors.push({ param: `cost_cap.${k}`, reason: "unknown_key" });
  const { currency, lte_micros: micros } = v;
  if (currency === undefined || micros === undefined) {
    errors.push({ param: "cost_cap", reason: "missing" });
  } else if (
    typeof currency !== "string" ||
    !CURRENCY.test(currency) ||
    typeof micros !== "string" ||
    !MICROS.test(micros) ||
    BigInt(micros) > POLICY_TEMPLATE_MAX_COST_MICROS
  ) {
    errors.push({ param: "cost_cap", reason: "out_of_bounds" });
  }
  return errors.length === before
    ? { currency: currency as string, lte_micros: micros as string }
    : null;
};

interface Checked {
  readonly hosts: readonly string[];
  readonly cost_cap: PolicyTemplateCostCap;
}

/** Checks `params` against the template's closed list; every error is collected. */
const checkParams = (
  wanted: readonly PolicyTemplateParam[],
  params: unknown,
): { ok: true; value: Partial<Checked> } | { ok: false; errors: PolicyTemplateError[] } => {
  const errors: PolicyTemplateError[] = [];
  const given = params === undefined ? {} : params;
  if (!isPlainObject(given)) {
    // the whole `params` is refused first, so the list is never empty (ADR-026 §2.1)
    return {
      ok: false,
      errors: [
        { param: "params", reason: "out_of_bounds" },
        ...wanted.map((param) => ({ param, reason: "missing" as const })),
      ],
    };
  }
  for (const k of Object.keys(given))
    if (!(wanted as readonly string[]).includes(k))
      errors.push({ param: k, reason: "unknown_key" });
  const value: { hosts?: readonly string[]; cost_cap?: PolicyTemplateCostCap } = {};
  for (const param of wanted) {
    const v = Object.hasOwn(given, param) ? given[param] : undefined;
    if (v === undefined) {
      errors.push({ param, reason: "missing" });
      continue;
    }
    if (param === "hosts") {
      const hosts = checkHosts(v, errors);
      if (hosts !== null) value.hosts = hosts;
    } else {
      const cap = checkCostCap(v, errors);
      if (cap !== null) value.cost_cap = cap;
    }
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, value };
};

const template = (
  id: string,
  current: boolean,
  title: string,
  params: readonly PolicyTemplateParam[],
  build: (p: Checked) => unknown,
): PolicyTemplate =>
  Object.freeze({
    id,
    current,
    title,
    params: Object.freeze([...params]),
    render: (given: unknown): PolicyTemplateResult => {
      const checked = checkParams(params, given);
      if (!checked.ok) return { ok: false, errors: checked.errors };
      // the values are checked; a document that does not pass is a bug of the template (§3.1)
      const document = PolicyDocument.parse(build(checked.value as Checked));
      return { ok: true, document };
    },
  });

/** The catalog of ADR-026 §2.3, in the order the chooser lists it. */
export const POLICY_TEMPLATES: readonly PolicyTemplate[] = Object.freeze([
  template("ask-first.v1", true, "Ask before every action", [], () => ({
    schema: SCHEMA,
    default: "REQUIRE_APPROVAL",
    rules: [],
  })),
  template("wordpress-ask-first.v1", true, "For WordPress posts", ["hosts"], ({ hosts }) => ({
    schema: SCHEMA,
    default: "DENY",
    rules: [
      {
        id: "tpl-wp-ask",
        effect: "REQUIRE_APPROVAL",
        when: { action_type: ["cms.*"], target: { hosts: [...hosts] } },
      },
    ],
  })),
  template(
    "own-api-calls.v1",
    true,
    "For calls to your own APIs",
    ["hosts", "cost_cap"],
    ({ hosts, cost_cap }) => ({
      schema: SCHEMA,
      default: "REQUIRE_APPROVAL",
      rules: [
        {
          id: "tpl-api-allow",
          effect: "ALLOW",
          when: {
            action_type: ["http.request"],
            target: { hosts: [...hosts] },
            estimated_cost: { currency: cost_cap.currency, lte_micros: cost_cap.lte_micros },
          },
        },
      ],
    }),
  ),
]);

/**
 * Renders template `id` with `params`: `{ ok: true, document }` or `{ ok: false, errors }`. An
 * unknown or malformed id is `{ param: "id", reason: "unknown_key" }`, never a default template.
 */
export function renderPolicyTemplate(id: unknown, params: unknown): PolicyTemplateResult {
  const t =
    typeof id === "string" && POLICY_TEMPLATE_ID.test(id)
      ? POLICY_TEMPLATES.find((x) => x.id === id)
      : undefined;
  if (t === undefined) return { ok: false, errors: [{ param: "id", reason: "unknown_key" }] };
  return t.render(params);
}
