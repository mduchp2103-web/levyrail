import { rational, toDecimalString } from "@levyrail/money";
import type { PolicyCondition, PolicyDocument, PolicyRule } from "./policy.js";

/**
 * The policy in plain language (ADR-025). A pure, deterministic reading of a parsed
 * `PolicyDocument` that says what the evaluator does
 * (docs/lev-012/spec-policy-evaluator.md §2–§3).
 * The output is parts, never HTML: a client renders every part as text, and `code` parts as
 * identifiers. Types only from the schema, so a client bundle does not pull in zod.
 */
export interface PolicyTextPart {
  /** `code`: an identifier, never translated. `amount`: an exact decimal of a cost bound. */
  readonly kind: "text" | "code" | "amount" | "effect";
  readonly value: string;
}
export type PolicyLine = readonly PolicyTextPart[];
export interface PolicyRuleText {
  readonly id: string;
  /** One sentence: the id, the effect, then each condition, joined by an `" and "` part. */
  readonly sentence: PolicyLine;
  /** One line per condition that cannot always be evaluated, read against the caller. */
  readonly notes: readonly PolicyLine[];
}
export type PolicyText =
  | { readonly kind: "no_policy"; readonly line: PolicyLine }
  | {
      readonly kind: "policy";
      readonly summary: PolicyLine;
      readonly rules: readonly PolicyRuleText[];
      readonly default: PolicyLine;
    };

type Effect = PolicyRule["effect"];
type Cost = NonNullable<PolicyCondition["estimated_cost"]>;
type Target = NonNullable<PolicyCondition["target"]>;
type TimeWindow = NonNullable<PolicyCondition["time_utc"]>;

const text = (value: string): PolicyTextPart => ({ kind: "text", value });
const code = (value: string): PolicyTextPart => ({ kind: "code", value });

const EFFECT: Record<Effect, string> = {
  DENY: "Deny",
  REQUIRE_APPROVAL: "Ask a person before",
  ALLOW: "Allow without asking",
};
/** The order conditions are said in. A key added to the schema does not compile without one. */
const ORDER: Record<keyof PolicyCondition, number> = {
  action_type: 0,
  estimated_cost: 1,
  target: 2,
  time_utc: 3,
};
const DAY: Record<TimeWindow["days"][number], string> = {
  mon: "Mon",
  tue: "Tue",
  wed: "Wed",
  thu: "Thu",
  fri: "Fri",
  sat: "Sat",
  sun: "Sun",
};

/**
 * Display only, after the exact conversion: drops trailing zeros of the fraction down to two
 * decimals ("5.000000" is "5.00", "5.000001" stays). It removes zeros and nothing else, so the
 * value never changes; it is not a rounding step and no money computation goes through it.
 */
function trimTrailingZeros(decimal: string): string {
  const [whole = "", fraction = ""] = decimal.split(".");
  let end = fraction.length;
  while (end > 2 && fraction[end - 1] === "0") end--;
  return `${whole}.${fraction.slice(0, end)}`;
}

/** A canonical micro-unit string, exactly (rule 1): never rounded, every non-zero digit kept. */
function amount(micros: string): PolicyTextPart {
  const exact = toDecimalString(rational(BigInt(micros), 1_000_000n), 6);
  return { kind: "amount", value: trimTrailingZeros(exact) };
}

/** `lead` ("… one of: ") and every entry, as the parts `entry` gives, separated by ", or ". */
function oneOf<T>(
  lead: string,
  items: readonly T[],
  entry: (item: T) => PolicyTextPart[],
): PolicyTextPart[] {
  return [text(lead), ...items.flatMap((x, i) => [...(i > 0 ? [text(", or ")] : []), ...entry(x)])];
}

/** Evaluator §3.1. `<domain>.*` is said as the prefix `<domain>.`: a domain has no `.` in it. */
function actionTypes(patterns: readonly string[]): PolicyTextPart[] {
  const [only] = patterns;
  if (patterns.length === 1 && only !== undefined)
    return only.endsWith(".*")
      ? [text("any action whose type starts with "), code(only.slice(0, -1))]
      : [text("actions of type "), code(only)];
  return oneOf("actions whose type is one of: ", patterns, (p) =>
    p.endsWith(".*") ? [text("any type that starts with "), code(p.slice(0, -1))] : [code(p)],
  );
}

function cost(c: Cost): PolicyTextPart[] {
  const cur = [text(" "), code(c.currency)];
  if (c.gte_micros !== undefined && c.lte_micros !== undefined)
    return [
      text("with an estimated cost from "),
      amount(c.gte_micros),
      ...cur,
      text(" to "),
      amount(c.lte_micros),
      ...cur,
      text(" (both included)"),
    ];
  const [word, bound] =
    c.lte_micros !== undefined ? ["at most", c.lte_micros] : ["at least", c.gte_micros as string];
  return [
    text(`with an estimated cost of ${word} `),
    amount(bound),
    ...cur,
    text(" ("),
    amount(bound),
    text(" included)"),
  ];
}

const ANY_PORT = " over http or https, on any port and any path";
const PREFIX = /^(https?):\/\/[^/:]+(?::([0-9]+))?(\/.*)?$/;

function place(entry: { host: string } | { prefix: string }): PolicyTextPart[] {
  if ("host" in entry) {
    const h = entry.host;
    if (!h.startsWith("*.")) return [code(h), text(ANY_PORT)];
    const apex = code(h.slice(2));
    return [text("any subdomain of "), apex, text(" (not "), apex, text(` itself)${ANY_PORT}`)];
  }
  // Shown without its trailing `/` (evaluator §3.3: `P`), otherwise exactly as written.
  const shown = entry.prefix.endsWith("/") ? entry.prefix.slice(0, -1) : entry.prefix;
  const m = PREFIX.exec(entry.prefix);
  const port = m?.[2] ?? (m?.[1] === "http" ? "80" : "443");
  const path = (m?.[3] ?? "").replace(/\/$/, "");
  return [
    code(shown),
    text(" or anything below it ("),
    code(`${path}/…`),
    text(`), on port ${port}; upper and lower case in the path differ, except in the hex of a `),
    code("%XX"),
    text(" escape; "),
    code("%31"),
    text(" is read as "),
    code("1"),
    text("; the query and the fragment are ignored"),
  ];
}

function target(t: Target): PolicyTextPart[] {
  const places = [
    ...(t.hosts ?? []).map((host) => ({ host })),
    ...(t.url_prefixes ?? []).map((prefix) => ({ prefix })),
  ];
  const [only] = places;
  if (places.length === 1 && only !== undefined) return [text("to "), ...place(only)];
  // Evaluator §3.3: the two lists are one list of places.
  return oneOf("to one of these places: ", places, place);
}

function time(w: TimeWindow): PolicyTextPart[] {
  const days = w.days.map((d) => DAY[d]).join(", ");
  if (w.from < w.to)
    return [text(`on ${days} from ${w.from} UTC until ${w.to} UTC (${w.to} excluded)`)];
  const each = w.days.length > 1 ? "each " : "";
  return [
    text(
      `starting ${days} at ${w.from} UTC, ${each}until ${w.to} UTC the next day (${w.to} excluded)`,
    ),
  ];
}

function condition(when: PolicyCondition, key: keyof PolicyCondition): PolicyTextPart[] {
  switch (key) {
    case "action_type":
      return when.action_type === undefined ? [] : actionTypes(when.action_type);
    case "estimated_cost":
      return when.estimated_cost === undefined ? [] : cost(when.estimated_cost);
    case "target":
      return when.target === undefined ? [] : target(when.target);
    case "time_utc":
      return when.time_utc === undefined ? [] : time(when.time_utc);
    default: {
      const unknown: never = key;
      throw new TypeError(`no plain-language template for condition ${String(unknown)}`);
    }
  }
}

const WHOLE_TARGET =
  "the target is missing or cannot be read: no target, a URL that does not parse, a user name " +
  "or password in the URL, a scheme other than http or https, a target host that is not the " +
  "URL's host and port, or a host name that ends with a dot";
const UNCOMPARABLE_PATH: PolicyTextPart[] = [
  text("the target's path has "),
  code(";"),
  text(", "),
  code("//"),
  text(", a backslash, an encoded "),
  code("."),
  text(", "),
  code("/"),
  text(", "),
  code("\\"),
  text(" or "),
  code("%"),
  text(", or a "),
  code("%"),
  text(" without two hex digits"),
];

/** Evaluator §3: a condition that cannot be evaluated counts against the caller. */
function notes(rule: PolicyRule, keys: readonly (keyof PolicyCondition)[]): PolicyLine[] {
  const allow = rule.effect === "ALLOW";
  const others = (key: keyof PolicyCondition) =>
    keys.some((k) => k !== key) ? [text(", if its other conditions match")] : [];
  const line = (key: keyof PolicyCondition, cases: PolicyTextPart[]): PolicyLine =>
    allow
      ? [text("Not allowed this way when "), ...cases]
      : [text("Also applies when "), ...cases, ...others(key)];
  const out: PolicyLine[] = [];
  const when = rule.when ?? {};
  if (when.estimated_cost !== undefined)
    out.push(line("estimated_cost", [text("the cost estimate is missing or in another currency")]));
  if (when.target !== undefined) {
    out.push(line("target", [text(WHOLE_TARGET)]));
    if (when.target.url_prefixes !== undefined)
      out.push(
        allow
          ? [
              text("Not allowed this way by a URL entry when "),
              ...UNCOMPARABLE_PATH,
              ...(when.target.hosts !== undefined ? [text("; the host entries still apply")] : []),
            ]
          : [text("Also applies, on any host, when "), ...UNCOMPARABLE_PATH, ...others("target")],
      );
  }
  return out;
}

function describeRule(rule: PolicyRule): PolicyRuleText {
  const when = rule.when ?? {};
  const keys = (Object.keys(when) as (keyof PolicyCondition)[])
    .filter((k) => when[k] !== undefined)
    .sort((a, b) => ORDER[a] - ORDER[b]);
  const head = [code(rule.id), text(": "), { kind: "effect", value: EFFECT[rule.effect] } as const];
  const body: PolicyTextPart[] =
    keys.length === 0
      ? [text(" every action")]
      : [
          text(keys[0] === "action_type" ? " " : " any action "),
          ...keys.flatMap((k, i) => [...(i > 0 ? [text(" and ")] : []), ...condition(when, k)]),
        ];
  return { id: rule.id, sentence: [...head, ...body, text(".")], notes: notes(rule, keys) };
}

/**
 * Describes a parsed policy document, or `null` for an org with no policy (ADR-025 §2). One
 * sentence per rule in document order; rules are never merged, reordered or simplified.
 */
export function describePolicy(document: PolicyDocument | null): PolicyText {
  if (document === null)
    return { kind: "no_policy", line: [text("No policy yet: every action asks a person.")] };
  return {
    kind: "policy",
    summary: [
      text(
        "When several rules match, the most restrictive wins: deny, then ask a person, then " +
          "allow. The order of the rules does not matter.",
      ),
    ],
    rules: document.rules.map(describeRule),
    default: [
      text("Any action no rule matches: "),
      { kind: "effect", value: document.default === "DENY" ? "deny" : "ask a person" },
      text("."),
    ],
  };
}
