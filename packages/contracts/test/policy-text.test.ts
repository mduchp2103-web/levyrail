// describePolicy: the policy in plain language (ADR-025 §2.6, tests 1, 2, 3 and 5; test 4 is
// tests/contract/policy-text-agreement.test.ts).
import { parseDecimal } from "@levyrail/money";
import { describe, expect, it } from "vitest";

const RealURL = globalThis.URL;
import {
  type PolicyLine,
  type PolicyText,
  PolicyCondition,
  PolicyDocument,
  describePolicy,
} from "../src/api/index.js";

/** Text as is, `code` in backticks, [amount], *effect*: the table below is written this way. */
const show = (line: PolicyLine) =>
  line
    .map((p) =>
      p.kind === "code"
        ? `\`${p.value}\``
        : p.kind === "amount"
          ? `[${p.value}]`
          : p.kind === "effect"
            ? `*${p.value}*`
            : p.value,
    )
    .join("");
const describeDoc = (doc: unknown) => describePolicy(PolicyDocument.parse(doc));
const policy = (t: PolicyText) => {
  if (t.kind !== "policy") throw new Error("expected a policy");
  return t;
};
type Rule = { id: string; effect: string; when?: Record<string, unknown> };
const doc = (rules: Rule[], dflt = "REQUIRE_APPROVAL") => ({
  schema: "levyrail.policy.v1",
  default: dflt,
  rules,
});
/** The rule's sentence and its notes, one string each. */
const lines = (rule: Rule) => {
  const [r] = policy(describeDoc(doc([rule]))).rules;
  return r === undefined ? [] : [show(r.sentence), ...r.notes.map(show)];
};

const ANY = " over http or https, on any port and any path";
const PATH =
  "; upper and lower case in the path differ, except in the hex of a `%XX` escape; `%31` is " +
  "read as `1`; the query and the fragment are ignored";
const TARGET =
  "the target is missing or cannot be read: no target, a URL that does not parse, a user name " +
  "or password in the URL, a scheme other than http or https, a target host that is not the " +
  "URL's host and port, or a host name that ends with a dot";
const BAD_PATH =
  "the target's URL before `?` or `#`, or its path, has `;`, a backslash, an encoded `.`, `/`, " +
  "`\\` or `%`, a `%` without two hex digits, an escaped control character (`%00` to `%1f`, " +
  "`%7f`) or escapes that are not valid UTF-8, or its path has `//`, an escaped `?`, `#` or `;`, " +
  "or a segment that starts or ends with a space or ends with a dot";
const NEVER = "; no target can match this entry: ";
const BY_PREFIX =
  "; no target can match this entry by prefix: this path and every path below it have ";
const WHOLE =
  ", the whole policy cannot be used and the action is denied, whatever the action's type, cost " +
  "or time, and whatever the other rules say";
const COST = "the cost estimate is missing or in another currency";
const HTTP = { action_type: ["http.request"] };

/** Test 1: documents and their expected parts, by hand. */
const TABLE: [string, Rule, string[]][] = [
  ["no when", { id: "all", effect: "DENY" }, ["`all`: *Deny* every action."]],
  [
    "empty when",
    { id: "ask", effect: "REQUIRE_APPROVAL", when: {} },
    ["`ask`: *Ask a person before* every action."],
  ],
  [
    "action type, exact",
    { id: "pub", effect: "ALLOW", when: { action_type: ["wordpress.publish_post"] } },
    ["`pub`: *Allow without asking* actions of type `wordpress.publish_post`."],
  ],
  [
    "action type, domain",
    { id: "wp", effect: "DENY", when: { action_type: ["wordpress.*"] } },
    ["`wp`: *Deny* any action whose type starts with `wordpress.`."],
  ],
  [
    "action types, a list",
    { id: "l", effect: "ALLOW", when: { action_type: ["cms.publish", "http.*"] } },
    [
      "`l`: *Allow without asking* actions whose type is one of: `cms.publish`, or any type " +
        "that starts with `http.`.",
    ],
  ],
  [
    "cost at most, on ALLOW",
    {
      id: "c",
      effect: "ALLOW",
      when: { ...HTTP, estimated_cost: { currency: "EUR", lte_micros: "5000000" } },
    },
    [
      "`c`: *Allow without asking* actions of type `http.request` and with an estimated cost of " +
        "at most [5.00] `EUR` ([5.00] included).",
      `Not allowed this way when ${COST}`,
    ],
  ],
  [
    "cost at least, on DENY, alone",
    { id: "c", effect: "DENY", when: { estimated_cost: { currency: "USD", gte_micros: "1" } } },
    [
      "`c`: *Deny* any action with an estimated cost of at least [0.000001] `USD` ([0.000001] " +
        "included).",
      `Also applies when ${COST}`,
    ],
  ],
  [
    "cost from and to, on REQUIRE_APPROVAL, with another condition",
    {
      id: "c",
      effect: "REQUIRE_APPROVAL",
      when: {
        ...HTTP,
        estimated_cost: { currency: "USD", gte_micros: "10", lte_micros: "20000000" },
      },
    },
    [
      "`c`: *Ask a person before* actions of type `http.request` and with an estimated cost from " +
        "[0.00001] `USD` to [20.00] `USD` (both included).",
      `Also applies when ${COST}, if its other conditions match`,
    ],
  ],
  [
    "host, exact",
    { id: "h", effect: "ALLOW", when: { ...HTTP, target: { hosts: ["example.com"] } } },
    [
      "`h`: *Allow without asking* actions of type `http.request` and to " +
        `\`example.com\`${ANY}.`,
      `Not allowed this way when ${TARGET}`,
    ],
  ],
  [
    "host, wildcard: not the apex",
    { id: "h", effect: "DENY", when: { target: { hosts: ["*.example.com"] } } },
    [
      "`h`: *Deny* any action to any subdomain of `example.com` (not `example.com` " +
        `itself)${ANY}.`,
      `Also applies when ${TARGET}`,
    ],
  ],
  [
    "URL prefix with a trailing slash: shown without it",
    {
      id: "u",
      effect: "ALLOW",
      when: { ...HTTP, target: { url_prefixes: ["https://api.example.com/v1/"] } },
    },
    [
      "`u`: *Allow without asking* actions of type `http.request` and to " +
        `\`https://api.example.com/v1\` or anything below it (\`/v1/…\`), on port 443${PATH}.`,
      `Not allowed this way when ${TARGET}`,
      `Not allowed this way by a URL entry when ${BAD_PATH}`,
    ],
  ],
  [
    "URL prefix, the root of http, and an explicit port",
    {
      id: "u",
      effect: "DENY",
      when: { target: { url_prefixes: ["http://a.example.com/", "https://b.example.com:8443/x"] } },
    },
    [
      "`u`: *Deny* any action to one of these places: `http://a.example.com` or anything below " +
        `it (\`/…\`), on port 80${PATH}, or \`https://b.example.com:8443/x\` or anything below ` +
        `it (\`/x/…\`), on port 8443${PATH}.`,
      `Also applies when ${TARGET}`,
      `Also applies, on any host, when ${BAD_PATH}`,
    ],
  ],
  [
    "hosts and URL prefixes are one list",
    {
      id: "b",
      effect: "ALLOW",
      when: {
        ...HTTP,
        target: { hosts: ["a.example.org"], url_prefixes: ["https://api.example.com/v1"] },
      },
    },
    [
      "`b`: *Allow without asking* actions of type `http.request` and to one of these places: " +
        `\`a.example.org\`${ANY}, or \`https://api.example.com/v1\` or anything below it ` +
        `(\`/v1/…\`), on port 443${PATH}.`,
      `Not allowed this way when ${TARGET}`,
      `Not allowed this way by a URL entry when ${BAD_PATH}; the host entries still apply`,
    ],
  ],
  [
    "URL prefix on DENY with another condition: the path note waits for it",
    { id: "u", effect: "DENY", when: { ...HTTP, target: { url_prefixes: ["https://a.test/x"] } } },
    [
      "`u`: *Deny* actions of type `http.request` and to `https://a.test/x` or anything below " +
        `it (\`/x/…\`), on port 443${PATH}.`,
      `Also applies when ${TARGET}, if its other conditions match`,
      `Also applies, on any host, when ${BAD_PATH}, if its other conditions match`,
    ],
  ],
  [
    "URL prefix on REQUIRE_APPROVAL with another condition, and the default port written",
    {
      id: "u",
      effect: "REQUIRE_APPROVAL",
      when: {
        target: { url_prefixes: ["https://a.test:443/x"] },
        time_utc: { days: ["wed"], from: "09:00", to: "10:00" },
      },
    },
    [
      "`u`: *Ask a person before* any action to `https://a.test:443/x` or anything below it " +
        `(\`/x/…\`), on port 443${PATH} and on Wed from 09:00 UTC until 10:00 UTC ` +
        "(10:00 excluded).",
      `Also applies when ${TARGET}, if its other conditions match`,
      `Also applies, on any host, when ${BAD_PATH}, if its other conditions match`,
    ],
  ],
  [
    "hosts the evaluator reads as another host, or cannot parse",
    {
      id: "n",
      effect: "DENY",
      when: { target: { hosts: ["1.2", "2130706433", "a.256", "*.a.1", "*.0.1", "10.0.0.1"] } },
    },
    [
      `\`n\`: *Deny* any action to one of these places: \`1.2\`${ANY}${NEVER}a URL with this ` +
        `host is read as \`1.0.0.2\`, or \`2130706433\`${ANY}${NEVER}a URL with this host is ` +
        `read as \`127.0.0.1\`, or \`a.256\`${ANY}${NEVER}a URL with this host cannot be ` +
        "parsed, or any subdomain of `a.1` (not `a.1` itself)" +
        `${ANY}${NEVER}a URL with a host under it cannot be parsed or is read as another host, ` +
        `or any subdomain of \`0.1\` (not \`0.1\` itself)${ANY}; only IPv4 addresses that end in ` +
        `\`.0.1\` match, or \`10.0.0.1\`${ANY}.`,
      `Also applies when ${TARGET}`,
    ],
  ],
  [
    "URL prefixes the evaluator reads as another host",
    {
      id: "r",
      effect: "DENY",
      when: { target: { url_prefixes: ["https://0x7f.1/x/", "http://1.2:80"] } },
    },
    [
      "`r`: *Deny* any action to one of these places: `https://0x7f.1/x` (read as " +
        `\`https://127.0.0.1/x\`) or anything below it (\`/x/…\`), on port 443${PATH}, or ` +
        "`http://1.2:80` (read as `http://1.0.0.2`) or anything below it (`/…`), on port " +
        `80${PATH}.`,
      `Also applies when ${TARGET}`,
      `Also applies, on any host, when ${BAD_PATH}`,
    ],
  ],
  [
    "URL prefixes that can never match by prefix, or cannot be parsed",
    {
      id: "p",
      effect: "ALLOW",
      when: {
        ...HTTP,
        target: {
          url_prefixes: ["https://a.test/a;b", "https://a.test/c%25d;e", "https://a.256/x"],
        },
      },
    },
    [
      "`p`: *Allow without asking* actions of type `http.request` and to one of these places: " +
        `\`https://a.test/a;b\` or anything below it (\`/a;b/…\`), on port 443${PATH}${BY_PREFIX}` +
        "`;`, which cannot be compared, or `https://a.test/c%25d;e` or anything below it " +
        `(\`/c%25d;e/…\`), on port 443${PATH}${BY_PREFIX}\`;\` and \`%25\`, which cannot be ` +
        "compared, or `https://a.256/x`; this entry cannot be parsed: when a target that " +
        "can be read and compared reaches it, because no entry before it in this list " +
        `matches${WHOLE}.`,
      `Not allowed this way when ${TARGET}`,
      `Not allowed this way by a URL entry when ${BAD_PATH}`,
    ],
  ],
  [
    "a URL prefix that cannot be parsed, alone: the denial ignores the other conditions",
    {
      id: "x",
      effect: "DENY",
      when: { ...HTTP, target: { url_prefixes: ["https://a.1/x"] } },
    },
    [
      "`x`: *Deny* actions of type `http.request` and to `https://a.1/x`; this entry cannot be " +
        `parsed: when a target that can be read and compared reaches it${WHOLE}.`,
      `Also applies when ${TARGET}, if its other conditions match`,
      `Also applies, on any host, when ${BAD_PATH}, if its other conditions match`,
    ],
  ],
  [
    "time window",
    {
      id: "t",
      effect: "ALLOW",
      when: { ...HTTP, time_utc: { days: ["mon", "tue"], from: "09:00", to: "17:00" } },
    },
    [
      "`t`: *Allow without asking* actions of type `http.request` and on Mon, Tue from 09:00 UTC " +
        "until 17:00 UTC (17:00 excluded).",
    ],
  ],
  [
    "a window across midnight belongs to the day it starts on",
    { id: "n", effect: "DENY", when: { time_utc: { days: ["fri"], from: "22:00", to: "06:00" } } },
    [
      "`n`: *Deny* any action starting Fri at 22:00 UTC until 06:00 UTC the next day " +
        "(06:00 excluded).",
    ],
  ],
  [
    "several days across midnight; conditions said in one order",
    {
      id: "n",
      effect: "REQUIRE_APPROVAL",
      when: {
        time_utc: { days: ["sat", "mon"], from: "23:30", to: "00:15" },
        target: { hosts: ["x.test"] },
      },
    },
    [
      `\`n\`: *Ask a person before* any action to \`x.test\`${ANY} and starting Sat, Mon at ` +
        "23:30 UTC, each until 00:15 UTC the next day (00:15 excluded).",
      `Also applies when ${TARGET}, if its other conditions match`,
    ],
  ],
];

describe("describePolicy", () => {
  it.each(TABLE)("%s", (_name, rule, expected) => {
    expect(lines(rule)).toEqual(expected);
  });

  it("the summary, the default line, and no policy", () => {
    const t = policy(describeDoc(doc([], "DENY")));
    expect(show(t.summary)).toBe(
      "When several rules match, the most restrictive wins: deny, then ask a person, then " +
        "allow. The order of the rules does not matter.",
    );
    expect(show(t.default)).toBe("Any action no rule matches: *deny*.");
    expect(t.rules).toEqual([]);
    expect(show(policy(describeDoc(doc([]))).default)).toBe(
      "Any action no rule matches: *ask a person*.",
    );
    const none = describePolicy(null);
    expect(none.kind === "no_policy" && show(none.line)).toBe(
      "No policy yet: every action asks a person.",
    );
  });

  it("rules keep document order and are never merged", () => {
    const same = { action_type: ["http.*"] };
    const t = policy(
      describeDoc(
        doc([
          { id: "z", effect: "DENY", when: same },
          { id: "a", effect: "DENY", when: same },
        ]),
      ),
    );
    expect(t.rules.map((r) => r.id)).toEqual(["z", "a"]);
    expect(show(t.rules[0]?.sentence ?? [])).toBe(
      "`z`: *Deny* any action whose type starts with `http.`.",
    );
  });

  it("every key of the condition shapes has a case in the table", () => {
    const shape = PolicyCondition.shape;
    const schemaKeys = [
      ...Object.keys(shape),
      ...Object.keys(shape.estimated_cost.unwrap().shape).map((k) => `estimated_cost.${k}`),
      ...Object.keys(shape.target.unwrap().shape).map((k) => `target.${k}`),
      ...Object.keys(shape.time_utc.unwrap().shape).map((k) => `time_utc.${k}`),
    ];
    const used = new Set<string>();
    for (const [, rule] of TABLE)
      for (const [k, v] of Object.entries(rule.when ?? {})) {
        used.add(k);
        if (!Array.isArray(v)) for (const sub of Object.keys(v as object)) used.add(`${k}.${sub}`);
      }
    expect(schemaKeys.filter((k) => !used.has(k))).toEqual([]);
    expect(schemaKeys.length).toBeGreaterThanOrEqual(11);
  });

  it("test 3: cost bounds are exact, never rounded, whatever the currency", () => {
    const bound = (lte: string, currency = "EUR") =>
      lines({
        id: "c",
        effect: "DENY",
        when: { estimated_cost: { currency, lte_micros: lte } },
      })[0];
    const cases: [string, string][] = [
      ["0", "0.00"],
      ["1", "0.000001"],
      ["999999", "0.999999"],
      ["1000000", "1.00"],
      ["5000000", "5.00"],
      ["5000001", "5.000001"],
      ["5100000", "5.10"],
      ["5120000", "5.12"],
      ["5123000", "5.123"],
      ["9007199254740993", "9007199254.740993"],
      ["9".repeat(30), `${"9".repeat(24)}.999999`],
    ];
    for (const [micros, decimal] of cases)
      expect(bound(micros)).toBe(
        "`c`: *Deny* any action with an estimated cost of at most " +
          `[${decimal}] \`EUR\` ([${decimal}] included).`,
      );
    // Trimming keeps two decimals for every currency, also one written with fewer (JPY has none):
    // the amount is micro-units of the currency, so the minor unit of the currency plays no part.
    expect(bound("5000000", "JPY")).toContain("[5.00] `JPY`");
    expect(bound("5000001", "JPY")).toContain("[5.000001] `JPY`");
    expect(bound("1", "BHD")).toContain("[0.000001] `BHD`");
  });

  it("test 5: hostile values stay data, one part each, unchanged and not decoded", () => {
    const prefix = "https://a.example.com/x&y'z;k=v@w/%41%2B%3c";
    const t = policy(
      describeDoc(doc([{ id: "h", effect: "DENY", when: { target: { url_prefixes: [prefix] } } }])),
    );
    expect(t.rules[0]?.sentence.filter((p) => p.value === prefix)).toEqual([
      { kind: "code", value: prefix },
    ]);
    // The schema refuses markup and non-ASCII where a part would carry it.
    const refused: Rule[] = [
      { id: "<b>", effect: "DENY" },
      { id: "r", effect: "DENY", when: { action_type: ['x."y'] } },
      { id: "r", effect: "DENY", when: { target: { hosts: ["exämple.com"] } } },
      {
        id: "r",
        effect: "DENY",
        when: { target: { url_prefixes: ['https://a.example.com/"<x>'] } },
      },
      { id: "r", effect: "DENY", when: { target: { url_prefixes: ["https://a.example.com/é"] } } },
    ];
    for (const r of refused) expect(PolicyDocument.safeParse(doc([r])).success).toBe(false);
  });
});

// Test 2: a seeded generator of valid documents (a linear congruential generator, fixed seed).
let seed = 20_261_216;
const rnd = (n: number) => {
  seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
  return seed % n;
};
const pick = <T>(xs: readonly T[]): T => xs[rnd(xs.length)] as T;
const some = <T>(xs: readonly T[], max: number): T[] =>
  Array.from({ length: 1 + rnd(max) }, () => pick(xs));
const digits = () =>
  rnd(4) === 0 ? "0" : String(1 + rnd(9)) + Array.from({ length: rnd(30) }, () => rnd(10)).join("");
const clock = () => `${String(rnd(24)).padStart(2, "0")}:${String(rnd(60)).padStart(2, "0")}`;
const DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
const host = () =>
  `${pick(["a", "api", "x-1"])}.${pick(["example.com", "example.org", "test.co.uk"])}`;

function generate(): Record<string, unknown> {
  const rules = Array.from({ length: rnd(7) }, (_, i): Rule => {
    const effect = pick(["ALLOW", "DENY", "REQUIRE_APPROVAL"]);
    const when: Record<string, unknown> = {};
    if (effect === "ALLOW" || rnd(2) === 0)
      when.action_type = some(
        ["http.request", "http.*", "cms.publish", "wordpress.*", "x_1.y_2"],
        3,
      );
    if (rnd(2) === 0) {
      const [a, b] = [BigInt(digits()), BigInt(digits())].sort((x, y) =>
        x < y ? -1 : x > y ? 1 : 0,
      );
      const kind = rnd(3);
      when.estimated_cost = {
        currency: pick(["USD", "EUR", "JPY"]),
        ...(kind !== 1 ? { gte_micros: String(a) } : {}),
        ...(kind !== 0 ? { lte_micros: String(b) } : {}),
      };
    }
    if (rnd(2) === 0) {
      const t: Record<string, unknown> = {};
      const which = rnd(3);
      if (which !== 1) t.hosts = some([host(), `*.${host()}`, host()], 3);
      if (which !== 0)
        t.url_prefixes = some(
          [
            `https://${host()}${pick(["", ":443", ":8443"])}` +
              pick(["", "/", "/v1", "/a%20b;c=d", "/~u/%41/"]),
            `http://${host()}${pick(["", ":80", ":8080"])}${pick(["", "/x", "/x/y/"])}`,
          ],
          3,
        );
      when.target = t;
    }
    if (rnd(2) === 0) {
      const from = clock();
      let to = clock();
      while (to === from) to = clock();
      when.time_utc = { days: [...new Set(some(DAYS, 7))], from, to };
    }
    return {
      id: `r${String(i)}${pick(["", "_x", "-9"])}`,
      effect,
      ...(effect === "ALLOW" || rnd(5) > 0 ? { when } : {}),
    };
  });
  return doc(rules, pick(["DENY", "REQUIRE_APPROVAL"]));
}

const EFFECT = {
  ALLOW: "Allow without asking",
  DENY: "Deny",
  REQUIRE_APPROVAL: "Ask a person before",
};
const micros = (decimal: string) => {
  const r = parseDecimal(decimal);
  expect((r.num * 1_000_000n) % r.den).toBe(0n);
  return String((r.num * 1_000_000n) / r.den);
};

describe("describePolicy over generated documents", () => {
  it("says every rule, entry, bound and note, and nothing else", () => {
    for (let round = 0; round < 300; round++) {
      const parsed = PolicyDocument.parse(generate());
      const t = policy(describePolicy(parsed));
      expect(describePolicy(structuredClone(parsed))).toEqual(t);
      expect(t.rules.map((r) => r.id)).toEqual(parsed.rules.map((r) => r.id));
      parsed.rules.forEach((rule, i) => {
        const { sentence, notes } = t.rules[i] ?? { sentence: [], notes: [] };
        expect(sentence.slice(0, 3)).toEqual([
          { kind: "code", value: rule.id },
          { kind: "text", value: ": " },
          { kind: "effect", value: EFFECT[rule.effect] },
        ]);
        expect(sentence.filter((p) => p.kind === "effect")).toHaveLength(1);
        const codes = new Set(sentence.filter((p) => p.kind === "code").map((p) => p.value));
        const words = sentence.map((p) => p.value).join("");
        const w = rule.when ?? {};
        for (const a of w.action_type ?? [])
          expect(codes).toContain(a.endsWith(".*") ? a.slice(0, -1) : a);
        for (const h of w.target?.hosts ?? []) expect(codes).toContain(h.replace(/^\*\./, ""));
        for (const p of w.target?.url_prefixes ?? []) expect(codes).toContain(p.replace(/\/$/, ""));
        for (const d of w.time_utc?.days ?? [])
          expect(words).toContain(`${(d[0] ?? "").toUpperCase()}${d.slice(1)}`);
        if (w.time_utc) expect(words).toContain(`${w.time_utc.from} UTC`);
        if (w.time_utc) expect(words).toContain(`${w.time_utc.to} UTC`);
        if (w.time_utc) expect(words).toContain(`(${w.time_utc.to} excluded).`);
        const c = w.estimated_cost;
        const bounds = c ? [c.gte_micros, c.lte_micros].filter((b) => b !== undefined) : [];
        const amounts = sentence.filter((p) => p.kind === "amount").map((p) => micros(p.value));
        expect(new Set(amounts)).toEqual(new Set(bounds));
        if (c) expect(codes).toContain(c.currency);
        const lead = rule.effect === "ALLOW" ? "Not allowed this way" : "Also applies";
        const expected = (c ? 1 : 0) + (w.target ? 1 : 0) + (w.target?.url_prefixes ? 1 : 0);
        expect(notes).toHaveLength(expected);
        for (const n of notes) expect(n[0]?.value.startsWith(lead)).toBe(true);
      });
    }
  });
});

// The text may be made on a runtime that is not the evaluator's (the dashboard renders it in a
// browser; ADR-025 §2.2). A label with `--` in its third and fourth places (`xn--`) is read by
// IDNA, where parsers differ (Node 22 refuses `xn--a`, Node 24 accepts it): such an entry gets one
// sentence that holds whatever the parser. Every other host the schema accepts is read the same by
// every parser that follows the URL Standard, so its sentence comes from `new URL`.
const MAY_DIFFER =
  "; this entry may not be read as written: URL parsers differ on a label with `--` in its " +
  "third and fourth places, such as `xn--`, so it may never match";
const PREVIEW = "; the policy preview shows what the server decides";
const hostRule = (host: string): Rule => ({
  id: "h",
  effect: "DENY",
  when: { target: { hosts: [host] } },
});
const prefixRule = (...prefixes: string[]): Rule => ({
  id: "u",
  effect: "DENY",
  when: { target: { url_prefixes: prefixes } },
});
const UNUSABLE =
  "the whole policy cannot be used and the action is denied, whatever the action's type, cost " +
  "or time, and whatever the other rules say";

describe("entries whose reading depends on the URL parser (ADR-025 §2.2)", () => {
  it.each(["xn--a", "xn--ls8h", "a.xn--a", "ab--c.test", "a---b.test"])("host %s", (host) => {
    expect(lines(hostRule(host))[0]).toBe(
      `\`h\`: *Deny* any action to \`${host}\`${ANY}${MAY_DIFFER}${PREVIEW}.`,
    );
  });

  it("a wildcard over such a label", () => {
    expect(lines(hostRule("*.xn--a.test"))[0]).toBe(
      `\`h\`: *Deny* any action to any subdomain of \`xn--a.test\` (not \`xn--a.test\` ` +
        `itself)${ANY}${MAY_DIFFER}${PREVIEW}.`,
    );
  });

  it("a URL prefix with such a label, alone and in a list", () => {
    expect(lines(prefixRule("https://xn--a/x"))[0]).toBe(
      `\`u\`: *Deny* any action to \`https://xn--a/x\` or anything below it${MAY_DIFFER}, or, ` +
        `when a target that can be read and compared reaches it, ${UNUSABLE}${PREVIEW}.`,
    );
    expect(lines(prefixRule("https://a.test/x", "https://xn--a/y/"))[0]).toContain(
      `\`https://xn--a/y\` or anything below it${MAY_DIFFER}, or, when a target that can be ` +
        `read and compared reaches it, because no entry before it in this list matches, ` +
        `${UNUSABLE}${PREVIEW}.`,
    );
  });

  it("not a label with -- elsewhere", () => {
    for (const host of ["a-b--c.test", "abc--d.test"]) {
      expect(lines(hostRule(host))[0]).toBe(`\`h\`: *Deny* any action to \`${host}\`${ANY}.`);
    }
  });

  // A parser that refuses every such label, and one that reads it as another host: the text is
  // the same, so it does not depend on the runtime it is made on.
  it.each([
    [
      "refuses",
      (): never => {
        throw new TypeError("Invalid URL");
      },
    ],
    ["reads as another host", () => new RealURL("http://other.test/")],
  ] as const)("the same text with a parser that %s such a label", (_name, parse) => {
    const rules = [
      hostRule("xn--a"),
      hostRule("*.xn--a.test"),
      prefixRule("https://xn--a/x"),
      prefixRule("https://a.test/x", "https://xn--a/y/"),
    ];
    const before = rules.map(lines);
    const Stub = function (url: string | URL, base?: string | URL) {
      const s = String(url);
      return /\/\/[^/]*--/.test(s) ? parse() : new RealURL(url, base);
    } as unknown as typeof URL;
    globalThis.URL = Stub;
    try {
      expect(rules.map(lines)).toEqual(before);
    } finally {
      globalThis.URL = RealURL;
    }
  });
});

describe("other entries follow new URL, which the URL Standard fixes", () => {
  const parses = (url: string): boolean => {
    try {
      new URL(url);
      return true;
    } catch {
      return false;
    }
  };
  for (const host of ["a.256", "a.test", "4294967296", "0x7f.1"]) {
    it(host, () => {
      const prefix = `https://${host}/x`;
      expect(lines(hostRule(host)).join(" ").includes("cannot be parsed")).toBe(
        !parses(`http://${host}/`),
      );
      expect(lines(prefixRule(prefix)).join(" ").includes("cannot be parsed")).toBe(
        !parses(prefix),
      );
      expect(lines(hostRule(host)).join(" ")).not.toContain("may not be read as written");
    });
  }
});
