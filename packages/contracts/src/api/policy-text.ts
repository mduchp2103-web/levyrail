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
  const cur = () => [text(" "), code(c.currency)];
  if (c.gte_micros !== undefined && c.lte_micros !== undefined)
    return [
      text("with an estimated cost from "),
      amount(c.gte_micros),
      ...cur(),
      text(" to "),
      amount(c.lte_micros),
      ...cur(),
      text(" (both included)"),
    ];
  const [word, bound] =
    c.lte_micros !== undefined ? ["at most", c.lte_micros] : ["at least", c.gte_micros as string];
  return [
    text(`with an estimated cost of ${word} `),
    amount(bound),
    ...cur(),
    text(" ("),
    amount(bound),
    text(" included)"),
  ];
}

const ANY_PORT = " over http or https, on any port and any path";
const PREFIX = /^(https?):\/\/([^/:]+)(?::([0-9]+))?(\/.*)?$/;
const NO_MATCH = "; no target can match this entry: ";

/**
 * A label with `--` in its third and fourth places, such as `xn--`: IDNA reads it, and URL parsers
 * differ there (Node 22 refuses `xn--a`, Node 24 accepts it). The text may be made on a runtime
 * that is not the evaluator's (a browser), so such an entry gets one sentence that holds whatever
 * the parser (ADR-025 §2.2). Every other label the schema accepts is lower-case ASCII letters,
 * digits and hyphens, which the URL Standard reads the same everywhere, IPv4 number forms included.
 */
const PARSER_DEPENDENT = /(?:^|\.)[a-z0-9][a-z0-9-]--/;
const MAY_DIFFER = (): PolicyTextPart[] => [
  text("; this entry may not be read as written: URL parsers differ on a label with "),
  code("--"),
  text(" in its third and fourth places, such as "),
  code("xn--"),
  text(", so "),
];
const PREVIEW = "; the policy preview shows what the server decides";

/** The host name the evaluator compares for `host`: what `new URL` reads, or `null`. */
function parsedHost(host: string): string | null {
  try {
    return new URL(`http://${host}/`).hostname;
  } catch {
    return null;
  }
}

/**
 * Whether every parser reads the exact host `h` as written (ADR-025 §2.2): not parser-dependent
 * (`--` in a label's third and fourth places) and read by `new URL` as itself. The catalog of
 * ADR-026 §2.2 refuses a host for which this is false, from this one source.
 */
export function hostReadAsWritten(h: string): boolean {
  return !PARSER_DEPENDENT.test(h) && parsedHost(h) === h;
}

/**
 * Which parsed host names can end with `.apex`. `x.apex` can, unless the apex ends in a number:
 * then every host under it is read as an IPv4 address, and only one written as four numbers from
 * 0 to 255 keeps its name (`1.1.0.1` under `0.1`), or none does. The probe `x` stands for every
 * label under the apex: which of the three it is depends on the apex only, never on the labels
 * written before it. Called only for an apex that is not `PARSER_DEPENDENT`.
 */
function subdomains(apex: string): "any" | "ipv4" | "none" {
  if (parsedHost(`x.${apex}`) === `x.${apex}`) return "any";
  const labels = apex.split(".").length;
  const ipv4 = `${"1.".repeat(Math.max(0, 4 - labels))}${apex}`;
  return labels < 4 && parsedHost(ipv4) === ipv4 ? "ipv4" : "none";
}

/** Evaluator §3.3: a host entry is compared with the host name of the parsed target URL. */
function hostPlace(h: string): PolicyTextPart[] {
  const mayDiffer = PARSER_DEPENDENT.test(h)
    ? [...MAY_DIFFER(), text(`it may never match${PREVIEW}`)]
    : null;
  if (!h.startsWith("*.")) {
    // one source with the template catalog (ADR-026 AC-C1): a host read as written has no caveat
    if (hostReadAsWritten(h)) return [code(h), text(ANY_PORT)];
    if (mayDiffer !== null) return [code(h), text(ANY_PORT), ...mayDiffer];
    const read = parsedHost(h);
    const never =
      read === null
        ? [text(`${NO_MATCH}a URL with this host cannot be parsed`)]
        : read !== h
          ? [text(`${NO_MATCH}a URL with this host is read as `), code(read)]
          : [];
    return [code(h), text(ANY_PORT), ...never];
  }
  const apex = h.slice(2);
  return [
    text("any subdomain of "),
    code(apex),
    text(" (not "),
    code(apex),
    text(` itself)${ANY_PORT}`),
    ...(mayDiffer ??
      {
        any: [],
        ipv4: [text("; only IPv4 addresses that end in "), code(`.${apex}`), text(" match")],
        none: [
          text(`${NO_MATCH}a URL with a host under it cannot be parsed or is read as another host`),
        ],
      }[subdomains(apex)]),
  ];
}

/**
 * Evaluator §3.3: a URL entry is compared as `new URL` reads it. An entry it cannot parse throws
 * inside the evaluator, which then reads the whole policy as unreadable (`DENY`).
 */
function prefixPlace(prefix: string, alone: boolean): PolicyTextPart[] {
  const m = PREFIX.exec(prefix);
  if (m === null) throw new TypeError(`not a URL prefix of the schema: ${prefix}`);
  const [, scheme, host = "", port, path = ""] = m;
  // Shown without its trailing `/` (evaluator §3.3: `P`), otherwise exactly as written.
  const shown = prefix.endsWith("/") ? prefix.slice(0, -1) : prefix;
  const unusable =
    "when a target that can be read and compared reaches it" +
    (alone ? "" : ", because no entry before it in this list matches") +
    ", the whole policy cannot be used and the action is denied, whatever the action's " +
    "type, cost or time, and whatever the other rules say";
  if (PARSER_DEPENDENT.test(host))
    return [
      code(shown),
      text(" or anything below it"),
      ...MAY_DIFFER(),
      text(`it may never match, or, ${unusable}${PREVIEW}`),
    ];
  let url: URL;
  try {
    url = new URL(prefix);
  } catch {
    return [code(shown), text(`; this entry cannot be parsed: ${unusable}`)];
  }
  const defaultPort = scheme === "http" ? "80" : "443";
  const base = url.pathname.replace(/\/$/, "");
  const read = `${url.protocol}//${url.host}${base}`;
  const same =
    url.hostname === host &&
    url.port === (port === defaultPort ? "" : (port ?? "")) &&
    base === path.replace(/\/$/, "");
  // The evaluator's forms a stored path itself can hold (spec-policy-evaluator, L1-2): a path with
  // one of them can never be compared, so no target matches this entry by prefix.
  const uncomparable: PolicyTextPart[][] = [
    ...[";", "%25"].filter((s) => path.includes(s)).map((s) => [code(s)]),
    ...(CONTROL_ESCAPE.test(path) ? [[text("an escaped control character")]] : []),
    ...(validUtf8Escapes(path) ? [] : [[text("escapes that are not valid UTF-8")]]),
    ...(SPLIT_ESCAPE.test(url.pathname) ? [ESCAPED_SPLIT()] : []),
    ...(TRIMMED_SEGMENT.test(url.pathname) ? [[text(TRIMMED_TEXT)]] : []),
  ];
  return [
    code(shown),
    ...(same ? [] : [text(" (read as "), code(read), text(")")]),
    text(" or anything below it ("),
    code(`${base}/…`),
    text(
      `), on port ${url.port || defaultPort}; upper and lower case in the path differ, except ` +
        "in the hex of a ",
    ),
    code("%XX"),
    text(" escape; "),
    code("%31"),
    text(" is read as "),
    code("1"),
    text("; the query and the fragment are ignored"),
    ...(uncomparable.length === 0
      ? []
      : [
          text(
            "; no target can match this entry by prefix: this path and every path below it have ",
          ),
          ...uncomparable.flatMap((s, i) => [...(i > 0 ? [text(" and ")] : []), ...s]),
          text(", which cannot be compared"),
        ]),
  ];
}

function place(entry: { host: string } | { prefix: string }, alone: boolean): PolicyTextPart[] {
  return "host" in entry ? hostPlace(entry.host) : prefixPlace(entry.prefix, alone);
}

function target(t: Target): PolicyTextPart[] {
  const places = [
    ...(t.hosts ?? []).map((host) => ({ host })),
    ...(t.url_prefixes ?? []).map((prefix) => ({ prefix })),
  ];
  const [only] = places;
  if (places.length === 1 && only !== undefined) return [text("to "), ...place(only, true)];
  // Evaluator §3.3: the two lists are one list of places.
  return oneOf("to one of these places: ", places, (p) => place(p, false));
}

function time(w: TimeWindow): PolicyTextPart[] {
  const days = w.days.map((d) => DAY[d]).join(", ");
  if (w.from < w.to)
    return [text(`on ${days} from ${w.from} UTC until ${w.to} UTC (${w.to} excluded)`)];
  const each = w.days.length > 1 ? ", each " : " ";
  return [
    text(
      `starting ${days} at ${w.from} UTC${each}until ${w.to} UTC the next day (${w.to} excluded)`,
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
/** An escaped control character (`%00` to `%1f`, `%7f`), as the evaluator reads it (L1-2). */
const CONTROL_ESCAPE = /%(?:[01][0-9a-f]|7f)/i;

/**
 * The evaluator's forms a server may split or trim (F14-18, `TRIMMED_OR_SPLIT` in actions-core):
 * an escaped `?`, `#` or `;`, and a segment that starts or ends with a space or ends with a dot.
 */
const SPLIT_ESCAPE = /%3f|%23|%3b/i;
const TRIMMED_SEGMENT = /\/(?: |%20)|(?: |%20|\.)(?:\/|$)/i;
const TRIMMED_TEXT = "a segment that starts or ends with a space or ends with a dot";
const ESCAPED_SPLIT = (): PolicyTextPart[] => [
  text("an escaped "),
  code("?"),
  text(", "),
  code("#"),
  text(" or "),
  code(";"),
];

/** Whether every escape of a path decodes as UTF-8 (the evaluator's `decodeURIComponent` test). */
const validUtf8Escapes = (path: string): boolean => {
  try {
    decodeURIComponent(path);
    return true;
  } catch {
    return false;
  }
};

/** Fresh parts on each call: a line never shares a part object with another line. */
const uncomparablePath = (): PolicyTextPart[] => [
  text("the target's URL before "),
  code("?"),
  text(" or "),
  code("#"),
  text(", or its path, has "),
  code(";"),
  text(", a backslash, an encoded "),
  code("."),
  text(", "),
  code("/"),
  text(", "),
  code("\\"),
  text(" or "),
  code("%"),
  text(", a "),
  code("%"),
  text(" without two hex digits, an escaped control character ("),
  code("%00"),
  text(" to "),
  code("%1f"),
  text(", "),
  code("%7f"),
  text(") or escapes that are not valid UTF-8, or its path has "),
  code("//"),
  text(", "),
  ...ESCAPED_SPLIT(),
  text(`, or ${TRIMMED_TEXT}`),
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
              ...uncomparablePath(),
              ...(when.target.hosts !== undefined ? [text("; the host entries still apply")] : []),
            ]
          : [text("Also applies, on any host, when "), ...uncomparablePath(), ...others("target")],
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
 * F14-15: a refund's estimate is always 0, and a payment's is the number the agent gives, so a cost
 * limit never caps the amount an action moves. Said once, in the summary, when a rule has one.
 */
const NOT_THE_AMOUNT =
  "A cost limit caps what an action may cost to run, not the amount it moves. A refund of any " +
  "size passes it. For stablecoin payments, set the limits of the wallet.";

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
      ...(document.rules.some((r) => r.when?.estimated_cost !== undefined)
        ? [text(` ${NOT_THE_AMOUNT}`)]
        : []),
    ],
    rules: document.rules.map(describeRule),
    default: [
      text("Any action no rule matches: "),
      { kind: "effect", value: document.default === "DENY" ? "deny" : "ask a person" },
      text("."),
    ],
  };
}
