// ADR-025 §2.6 test 4: the plain-language parts agree with the evaluator. A reference predicate,
// written from the parts and never from the document, says which rules describe an input; they
// must be exactly the evaluator's `matched_rules`, and the summary and default line must give its
// decision. The inputs and conditions are those of the evaluator's own tests
// (docs/lev-012/spec-policy-evaluator.md §5; packages/actions-core/test/policy.test.ts), then
// entries the evaluator reads differently (ADR-025 §2.2) and inputs that reach them.
import { type Estimate, type PolicyInput, evaluatePolicy } from "@levyrail/actions-core";
import {
  type PolicyLine,
  type PolicyRuleText,
  type PolicyTextPart,
  PolicyDocument,
  describePolicy,
} from "@levyrail/contracts/api";
import { describe, expect, it } from "vitest";

// ---- The reference predicate: it reads only parts. ----

const joined = (parts: PolicyLine) => parts.map((p) => p.value).join("");
const codes = (parts: PolicyLine) => parts.filter((p) => p.kind === "code").map((p) => p.value);
/** Splits parts on each part equal to `sep`. */
function split(parts: PolicyLine, sep: string): PolicyTextPart[][] {
  const out: PolicyTextPart[][] = [[]];
  for (const p of parts)
    if (p.kind === "text" && p.value === sep) out.push([]);
    else out[out.length - 1]?.push(p);
  return out;
}
/** "5.000001" is 5000001 micro-units: at most six decimals, read as an integer. */
const toMicros = (decimal: string) => {
  const [whole = "", fraction = ""] = decimal.split(".");
  expect(fraction.length).toBeLessThanOrEqual(6);
  return BigInt(whole + fraction.padEnd(6, "0"));
};

/** The sentence of a rule after its id and effect, without the final ".", cut into clauses. */
function clauses(rule: PolicyRuleText): PolicyTextPart[][] | null {
  const body = rule.sentence.slice(3, -1);
  const first = body[0];
  if (body.length === 1 && first?.value === " every action") return null;
  const rest = first?.value === " any action " || first?.value === " " ? body.slice(1) : body;
  return split(rest, " and ");
}

/**
 * The note that covers a clause, and what it says to do when the case applies. "Also applies"
 * holds only "if its other conditions match", which `describes` checks; the note must say so
 * exactly when the rule has other conditions.
 */
function noteFor(rule: PolicyRuleText, says: string): boolean {
  const note = rule.notes.map(joined).find((n) => n.includes(says));
  if (note === undefined) throw new Error(`no note says "${says}" for ${rule.id}`);
  if (note.startsWith("Not allowed this way")) return false;
  if (!note.startsWith("Also applies")) throw new Error(`unknown note: ${note}`);
  const others = (clauses(rule)?.length ?? 0) > 1;
  expect([note, note.endsWith(", if its other conditions match")]).toEqual([note, others]);
  return true;
}

const WHOLE =
  "the whole policy cannot be used and the action is denied, whatever the action's type, cost " +
  "or time, and whatever the other rules say";
/** Thrown when a clause reaches an entry that "cannot be parsed": the whole policy is denied. */
class PolicyCannotBeUsed extends Error {}

/** The whole-target cases the note lists, each checked as it reads. */
function unreadableTarget(t: PolicyInput["target"]): URL | null {
  if (t === null) return null; // no target
  let url: URL;
  try {
    url = new URL(t.url); // a URL that does not parse
  } catch {
    return null;
  }
  if (url.username !== "" || url.password !== "") return null; // a user name or password
  if (url.protocol !== "http:" && url.protocol !== "https:") return null; // another scheme
  if (t.host.toLowerCase() !== url.host) return null; // not the URL's host and port
  if (url.hostname.endsWith(".")) return null; // a host name that ends with a dot
  return url;
}
const TARGET_NOTE =
  "the target is missing or cannot be read: no target, a URL that does not parse, a user name " +
  "or password in the URL, a scheme other than http or https, a target host that is not the " +
  "URL's host and port, or a host name that ends with a dot";
/** The cases of the URL-entry note: `;`, `\`, encoded `.` `/` `\` `%`, a stray `%`. */
const bad = (p: string) => /;|\\|%2e|%2f|%5c|%25|%(?![0-9a-f]{2})/i.test(p);
/** "the target's URL before `?` or `#`, or its path, has …, or its path has `//`". */
const badUrl = (raw: string, url: URL) =>
  bad(raw.split(/[?#]/, 1)[0] ?? "") || bad(url.pathname) || url.pathname.includes("//");
const PATH_NOTE =
  "the target's URL before ? or #, or its path, has ;, a backslash, an encoded ., /, \\ or %, " +
  "or a % without two hex digits, or its path has //";
/** "`%31` is read as `1`; case differs except in the hex of a `%XX` escape". */
const normal = (path: string) =>
  path.replace(/%([0-9A-Fa-f]{2})/g, (_e, hex: string) => {
    const c = String.fromCharCode(Number.parseInt(hex, 16));
    return /^[A-Za-z0-9._~-]$/.test(c) ? c : `%${hex.toUpperCase()}`;
  });

type Place = "host" | "prefix" | "cannot be parsed" | false;
function placeMatches(place: PolicyTextPart[], url: URL): Place {
  const [first, second] = place;
  const all = joined(place);
  if (all.includes("; no target can match this entry: ")) return false;
  if (first?.kind === "text" && first.value === "any subdomain of ") {
    const apex = second?.value ?? "";
    // "; only IPv4 addresses that end in `.apex` match"
    const ipv4 = all.includes("; only IPv4 addresses that end in ");
    if (ipv4 && !/^\d{1,3}(\.\d{1,3}){3}$/.test(url.hostname)) return false;
    return url.hostname.endsWith(`.${apex}`) ? "host" : false; // "(not … itself)"
  }
  if (all.includes("; this entry cannot be parsed: ")) {
    // The policy is denied whatever the other clauses and rules say: `describes` reads them all.
    expect(all).toContain(WHOLE);
    return "cannot be parsed";
  }
  if (all.includes("; no target can match this entry by prefix: ")) return false;
  // "(read as …)": the entry the evaluator compares.
  const readAs = place[1]?.value === " (read as " ? 3 : 0;
  const words = joined(place.slice(1 + readAs));
  if (words.startsWith(" over http or https, on any port and any path"))
    return url.hostname === first?.value ? "host" : false;
  const entry = readAs > 0 ? place[2]?.value : first?.value;
  const m = /^(https?):\/\/([^/:]+)(?::[0-9]+)?(.*)$/.exec(entry ?? "");
  const port = /on port ([0-9]+)/.exec(words)?.[1];
  if (m === null || port === undefined || !words.startsWith(" or anything below it"))
    throw new Error(`unread place: ${joined(place)}`);
  const urlPort = url.port || (url.protocol === "http:" ? "80" : "443");
  if (`${m[1]}:` !== url.protocol || m[2] !== url.hostname || port !== urlPort) return false;
  const [base, path] = [normal(m[3] ?? ""), normal(url.pathname)];
  return path === base || path.startsWith(`${base}/`) ? "prefix" : false;
}

function targetClause(rule: PolicyRuleText, clause: PolicyTextPart[], i: PolicyInput): boolean {
  const url = unreadableTarget(i.target);
  if (url === null) return noteFor(rule, TARGET_NOTE);
  // "to " and one place, or "to one of these places: " and places separated by ", or ".
  const places = split(clause.slice(1), ", or ");
  const kinds = places.map((p) => placeMatches(p, url));
  if (kinds.includes("host")) return true;
  const isUrl = places.map((p) => /^https?:\/\//.test(p[0]?.value ?? ""));
  if (!isUrl.includes(true)) return false;
  if (badUrl(i.target?.url ?? "", url)) return noteFor(rule, PATH_NOTE);
  // In list order: the first URL entry that matches, or one that cannot be parsed, decides.
  const decisive = kinds.find((k, n) => isUrl[n] && (k === "prefix" || k === "cannot be parsed"));
  if (decisive === "cannot be parsed") throw new PolicyCannotBeUsed();
  return decisive === "prefix";
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
function timeClause(words: string, now: Date): boolean {
  const minutes = (c: string) => Number(c.slice(0, 2)) * 60 + Number(c.slice(3));
  const [today, yesterday] = [DAYS[now.getUTCDay()], DAYS[(now.getUTCDay() + 6) % 7]];
  const m = now.getUTCHours() * 60 + now.getUTCMinutes();
  const same = /^on ([A-Za-z, ]+) from (\d\d:\d\d) UTC until (\d\d:\d\d) UTC \(\3 excluded\)$/;
  const wrap =
    /^starting ([A-Za-z, ]+) at (\d\d:\d\d) UTC(?:, each)? until (\d\d:\d\d) UTC the next day/;
  const wrapEnd = / \((\d\d:\d\d) excluded\)$/;
  const s = same.exec(words);
  if (s) {
    const days = (s[1] ?? "").split(", ");
    return days.includes(today ?? "") && m >= minutes(s[2] ?? "") && m < minutes(s[3] ?? "");
  }
  const w = wrap.exec(words);
  if (!w || wrapEnd.exec(words)?.[1] !== w[3]) throw new Error(`unread time: ${words}`);
  const days = (w[1] ?? "").split(", ");
  return (
    (days.includes(today ?? "") && m >= minutes(w[2] ?? "")) ||
    (days.includes(yesterday ?? "") && m < minutes(w[3] ?? ""))
  );
}

function costClause(rule: PolicyRuleText, clause: PolicyTextPart[], e: Estimate): boolean {
  const [currency] = codes(clause);
  if (e.state !== "known" || e.currency !== currency)
    return noteFor(rule, "the cost estimate is missing or in another currency");
  const bounds = clause.filter((p) => p.kind === "amount").map((p) => toMicros(p.value));
  const amount = BigInt(e.amount_micros);
  const words = joined(clause);
  const [b0 = 0n, b1 = 0n] = bounds;
  if (words.startsWith("with an estimated cost from ")) return amount >= b0 && amount <= b1;
  if (words.startsWith("with an estimated cost of at most ")) return amount <= b0;
  if (words.startsWith("with an estimated cost of at least ")) return amount >= b0;
  throw new Error(`unread cost: ${words}`);
}

function actionClause(clause: PolicyTextPart[], type: string): boolean {
  return clause.some(
    (p, k) =>
      p.kind === "code" &&
      (clause[k - 1]?.value.endsWith("starts with ") ? type.startsWith(p.value) : type === p.value),
  );
}

/** Does this rule's text describe the input? Every clause is read, as the evaluator does. */
function describes(rule: PolicyRuleText, i: PolicyInput): boolean {
  const all = clauses(rule);
  if (all === null) return true;
  const read = all.map((clause) => {
    const words = joined(clause);
    if (/^(actions of type |any action whose type |actions whose type is )/.test(words))
      return actionClause(clause, i.action_type);
    if (words.startsWith("with an estimated cost ")) return costClause(rule, clause, i.estimate);
    if (words.startsWith("to ")) return targetClause(rule, clause, i);
    if (/^(on |starting )/.test(words)) return timeClause(words, i.now);
    throw new Error(`unread clause: ${words}`);
  });
  return read.every(Boolean);
}

// ---- The conditions and inputs of the evaluator's own tests, then this view's own. ----

const usd = (amount: string): Estimate => ({
  state: "known",
  amount_micros: amount,
  currency: "USD",
  basis: "customer_estimate",
});
const NOON = new Date("2027-03-10T12:00:30Z");
const base: PolicyInput = {
  action_type: "http.request",
  estimate: usd("400000"),
  target: { host: "api.example.com", url: "https://api.example.com/v1/orders" },
  now: NOON,
};
const at = (url: string): PolicyInput["target"] => ({ host: new URL(url).host, url });
const usdCost = (c: Record<string, string>) => ({ estimated_cost: { currency: "USD", ...c } });
const prefixes = (...p: string[]) => ({ target: { url_prefixes: p } });
const A = "https://api.example.com";
const COPIED_WHENS: Record<string, unknown>[] = [
  ...[
    ["http.request"],
    ["cms.publish", "http.request"],
    ["http.*"],
    ["cms.*"],
    ["http.requests"],
  ].map((action_type) => ({ action_type })),
  usdCost({ lte_micros: "500000" }),
  usdCost({ gte_micros: "500000" }),
  usdCost({ gte_micros: "10", lte_micros: "20" }),
  usdCost({ lte_micros: "9007199254740992" }),
  usdCost({ gte_micros: "9007199254740993" }),
  usdCost({ lte_micros: "9223372036854775807" }),
  { estimated_cost: { currency: "EUR", lte_micros: "100" } },
  ...[["api.example.com"], ["*.example.org"], ["one.test", "*.example.org"], ["*.example.com"]].map(
    (hosts) => ({ target: { hosts } }),
  ),
  ...[
    [`${A}/v1`],
    [`${A}/v1/`],
    [A],
    [`${A}/`],
    [`${A}:443/v1`],
    [`${A}:8443/v1`],
    ["http://api.example.com/v1"],
    ["https://one.test/a", `${A}/v1`],
    [`${A}/admin`],
    [`${A}/%7Euser`],
    [`${A}/%61dmin`],
    [`${A}/caf%c3%a9`],
    [`${A}/a%20b`],
    [`${A}/v2`],
  ].map((p) => prefixes(...p)),
  { target: { hosts: ["a.example.org"], url_prefixes: [`${A}/v1`] } },
  { target: { hosts: ["api.example.com"], url_prefixes: [`${A}/v1`] } },
  { target: { hosts: ["other.example.com"], url_prefixes: [`${A}/v1`] } },
  ...[
    { days: ["wed"], from: "11:00", to: "13:00" },
    { days: ["mon", "tue", "wed", "thu", "fri"], from: "08:00", to: "18:00" },
    { days: ["wed"], from: "23:00", to: "23:59" },
    { days: ["thu"], from: "01:00", to: "02:00" },
    { days: ["fri"], from: "22:00", to: "02:00" },
    { days: ["sun"], from: "23:00", to: "01:00" },
  ].map((time_utc) => ({ time_utc })),
  {
    action_type: ["http.*"],
    estimated_cost: { currency: "USD", lte_micros: "500000" },
    target: { hosts: ["api.example.com"] },
    time_utc: { days: ["wed"], from: "08:00", to: "18:00" },
  },
  {},
];
/** Entries the evaluator reads as another host, or that can never match. */
const OWN_WHENS: Record<string, unknown>[] = [
  ...[
    ["2130706433"],
    ["0x7f.1"],
    ["1.2"],
    ["127.0.0.1"],
    ["xn--a"],
    ["*.a.1"],
    ["*.0.1"],
    ["*.1.2.3"],
    ["*.255.255"],
    ["*.example.com", "*.0.1"],
  ].map((hosts) => ({ target: { hosts } })),
  ...[
    ["https://2130706433/x"],
    ["https://0x7f.1/x/"],
    ["http://1.2:80"],
    [`${A}/a;b`],
    [`${A}/p%25`],
    [`${A}:443/v1`, "https://0x7f.1:8443/x"],
  ].map((p) => prefixes(...p)),
  { action_type: ["http.*"], ...prefixes(`${A}/v1`) },
  { time_utc: { days: ["wed"], from: "11:00", to: "13:00" }, ...prefixes(`${A}/v1`) },
];
/** Entries that cannot be parsed: a target that reaches one makes the whole policy unusable. */
const UNPARSABLE_WHENS: Record<string, unknown>[] = [
  prefixes(`${A}/v1`, "https://xn--a.example.com/x"),
  { target: { hosts: ["api.example.com"], url_prefixes: ["https://a.1/x"] } },
  { action_type: ["cms.*"], ...prefixes("https://xn--a.example.com/x", `${A}/v1`) },
  {
    action_type: ["http.request"],
    time_utc: { days: ["mon"], from: "01:00", to: "02:00" },
    ...prefixes("https://a.1/x"),
  },
];
const COPIED_INPUTS: PolicyInput[] = [
  base,
  ...["cms.publish", "cmsx.publish", "http_x.get", "http.requests"].map((action_type) => ({
    ...base,
    action_type,
  })),
  ...[
    "500000",
    "500001",
    "0",
    "499999",
    "15",
    "21",
    "9",
    "9007199254740993",
    "9007199254740992",
    "9223372036854775807",
  ].map((a) => ({ ...base, estimate: usd(a) })),
  { ...base, estimate: { state: "not_applicable", note: "free" } },
  {
    ...base,
    estimate: { state: "known", amount_micros: "1", currency: "EUR", basis: "server_cap" },
  },
  ...[
    "API.Example.COM",
    "example.com",
    "x.api.example.com",
    "a.example.org",
    "a.b.example.org",
    "example.org",
    "badexample.org",
    "example.org.evil.test",
  ].map((h) => ({ ...base, target: { host: h, url: `https://${h}/` } })),
  ...[
    `${A}/v1`,
    `${A}/v1/`,
    `${A}/v10`,
    `${A}/v1x/orders`,
    `${A}/V1`,
    `${A}/`,
    "http://api.example.com/v1",
    "http://api.example.com:80/v1",
    "https://evil.example.com/v1",
    "https://api.example.com.evil.test/v1",
    `${A}/anything/at/all`,
    `${A}:443/v1`,
    `${A}:8443/v1`,
    `${A}:8443/v1/x`,
    `${A}/v1/x?next=/v2#frag`,
    `${A}/v2?p=/v1`,
    `${A}/v1/x?next=%2Fv2%2E#a%5Cb`,
    `${A}:8443/x`,
    "https://a.example.com:8443/x",
    "https://other.example.com:8443/x",
    `${A}/%61dmin`,
    `${A}/%61dmin/users`,
    `${A}/adm%69n`,
    `${A}/~user/x`,
    `${A}/admin`,
    `${A}/café`,
    `${A}/a%20b/c`,
    `${A}/admin;x`,
    `${A}/admin;x=1/users`,
    `${A}/a%zzb`,
    `${A}/%2561dmin/x`,
    `${A}/public%25`,
    `${A}/public`,
    `${A}/%61dminx`,
    `${A}/v%31/orders`,
    `${A}/v1;x/orders`,
    `${A}/v1/orders%25`,
    "https://a.example.org/anything",
    "https://b.example.org/v1",
    `${A}/v1/%2e%2e/admin`,
    `${A}/v1/a%2Fb`,
    `${A}/v1/a%5cb`,
    `${A}/v1\\admin`,
    `${A}/v1//admin`,
    `${A}/v1/x%2Ey`,
  ].map((u) => ({ ...base, target: at(u) })),
  { ...base, target: { host: "api.example.com.", url: "https://api.example.com./x" } },
  { ...base, target: { host: "api.example.com.", url: "https://api.example.com./admin" } },
  { ...base, target: { host: "api.example.com", url: "https://evil.example.net/" } },
  { ...base, target: { host: "api.example.com", url: "https://api.example.com:8443/v1" } },
  { ...base, target: null },
  { ...base, target: { host: "api.example.com", url: "not a url" } },
  { ...base, target: { host: "api.example.com", url: "https://api.example.com@evil.test/v1" } },
  { ...base, target: { host: "api.example.com", url: "https://user:pw@api.example.com/v1" } },
  { ...base, target: { host: "api.example.com", url: "ftp://api.example.com/v1" } },
  ...[
    "2027-03-10T12:00:00Z",
    "2027-03-10T13:00:00Z",
    "2027-03-10T08:00:00Z",
    "2027-03-10T07:59:59Z",
    "2027-03-10T17:59:59.999Z",
    "2027-03-10T18:00:00Z",
    "2027-03-13T12:00:00Z",
    "2027-03-14T12:00:00Z",
    "2027-03-15T12:00:00Z",
    "2027-03-11T01:30:00+02:00",
    "2027-03-12T21:59:59Z",
    "2027-03-12T22:00:00Z",
    "2027-03-13T00:00:00Z",
    "2027-03-13T01:59:59Z",
    "2027-03-13T02:00:00Z",
    "2027-03-13T22:30:00Z",
    "2027-03-12T01:00:00Z",
    "2027-03-15T00:30:00Z",
    "2027-03-14T00:30:00Z",
    "2027-03-13T03:00:00Z",
  ].map((iso) => ({ ...base, now: new Date(iso) })),
];
const OWN_INPUTS: PolicyInput[] = [
  ...[
    "https://127.0.0.1/x",
    "https://127.0.0.1/x/y",
    "https://127.0.0.1:8443/x",
    "https://127.0.0.1/",
    "https://1.0.0.2/x",
    "http://1.0.0.2/x",
    "https://1.1.0.1/",
    "https://0.0.0.1/",
    `${A}/a;b/c`,
    `${A}/a`,
    `${A}/p%25/x`,
    `${A}/p`,
    `${A}/v2`,
    "https://b.example.com/v1",
    "https://10.20.0.1/",
    "https://9.1.2.3/x",
    "https://1.1.255.255/",
    "https://other.test/",
  ].map((u) => ({ ...base, target: at(u) })),
  ...["2130706433", "0x7f.1", "1.2", "xn--a", "x.a.1", "x.0.1", "x.1.2.3"].map((h) => ({
    ...base,
    target: { host: h, url: `https://${h}/x` },
  })),
  // The host is decoded, so it is the URL's host; the URL before `?` still has `%2e`.
  { ...base, target: { host: "api.example.com", url: "https://api%2eexample.com/v1" } },
  { ...base, target: { host: "api.example.com", url: "https://api%2Eexample.com/v2" } },
  { ...base, action_type: "cms.publish", target: at(`${A}/v2`) },
  // Another type, cost and time than any rule names: an unparsable entry still denies it.
  {
    action_type: "other.thing",
    estimate: { state: "not_applicable", note: "free" },
    target: at("https://other.test/"),
    now: new Date("2027-03-13T22:30:00Z"),
  },
];
const INPUTS = [...COPIED_INPUTS, ...OWN_INPUTS];

const EFFECTS = ["ALLOW", "DENY", "REQUIRE_APPROVAL"] as const;
/** Every condition with every effect; an ALLOW rule gets the action type the schema requires. */
const rulesOf = (whens: Record<string, unknown>[], tag: string) =>
  whens.flatMap((when, n) =>
    EFFECTS.map((effect) => ({
      id: `${tag}${String(n)}-${effect.toLowerCase()}`,
      effect,
      when:
        effect === "ALLOW" && !("action_type" in when)
          ? { action_type: ["http.*"], ...when }
          : when,
    })),
  );
const RULES = rulesOf([...COPIED_WHENS, ...OWN_WHENS], "r");
const document = (rules: unknown[], k: number) =>
  PolicyDocument.parse({
    schema: "levyrail.policy.v1",
    default: k % 2 === 1 ? "DENY" : "REQUIRE_APPROVAL",
    rules,
  });
const DOCS = [
  ...Array.from({ length: Math.ceil(RULES.length / 50) }, (_, k) =>
    document(RULES.slice(k * 50, k * 50 + 50), k),
  ),
  // Alone in its document, so the other rules keep their decisions.
  ...UNPARSABLE_WHENS.map((when, k) => document(rulesOf([when], `u${String(k)}-`), k)),
];

describe("describePolicy agrees with evaluatePolicy", () => {
  it("covers every rule, in documents the schema accepts", () => {
    const all = RULES.length + 3 * UNPARSABLE_WHENS.length;
    expect(DOCS.reduce((n, d) => n + d.rules.length, 0)).toBe(all);
  });

  it("copies every condition and input of the evaluator's tests (policy.test.ts)", () => {
    expect([COPIED_WHENS.length, COPIED_INPUTS.length]).toEqual([41, 99]);
  });

  let unusable = 0;
  it.each(DOCS.map((d, k) => [k, d] as const))("document %i: rules and decision", (_k, doc) => {
    const text = describePolicy(doc);
    if (text.kind !== "policy") throw new Error("expected a policy");
    const order = /deny, then ask a person, then allow/.test(joined(text.summary));
    expect(order).toBe(true);
    const rank: Record<string, number> = { Deny: 0, "Ask a person before": 1 };
    const decisionOf = ["DENY", "REQUIRE_APPROVAL", "ALLOW"];
    const dflt = text.default.find((p) => p.kind === "effect")?.value;
    for (const i of INPUTS) {
      const result = evaluatePolicy(doc, i);
      const name = JSON.stringify([i.action_type, i.estimate, i.target, i.now.toISOString()]);
      let selected: PolicyRuleText[];
      try {
        selected = text.rules.filter((r) => describes(r, i));
      } catch (e) {
        if (!(e instanceof PolicyCannotBeUsed)) throw e;
        // "the whole policy cannot be used and the action is denied"
        expect([name, result]).toEqual([
          name,
          { decision: "DENY", reason: "policy_unreadable", matched_rules: [] },
        ]);
        unusable++;
        continue;
      }
      expect([name, selected.map((r) => r.id)]).toEqual([name, result.matched_rules]);
      const effects = selected.map((r) => rank[r.sentence[2]?.value ?? ""] ?? 2);
      const decision =
        effects.length > 0
          ? decisionOf[Math.min(...effects)]
          : dflt === "deny"
            ? "DENY"
            : "REQUIRE_APPROVAL";
      const reason = effects.length > 0 ? "rule" : "default";
      expect([name, decision, reason]).toEqual([name, result.decision, result.reason]);
    }
  });

  it("an entry that cannot be parsed was reached, and not by every input", () => {
    expect(unusable).toBeGreaterThan(0);
    expect(unusable).toBeLessThan(INPUTS.length * UNPARSABLE_WHENS.length);
  });

  it("no policy: every action asks a person, as the evaluator decides", () => {
    const none = describePolicy(null);
    expect(none.kind === "no_policy" && joined(none.line)).toBe(
      "No policy yet: every action asks a person.",
    );
    expect(evaluatePolicy(null, base).decision).toBe("REQUIRE_APPROVAL");
  });
});
