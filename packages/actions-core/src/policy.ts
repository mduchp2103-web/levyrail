import { tooManyMarks } from "@levyrail/contracts";
import { PolicyDocument, type PolicyCondition, type PolicyRule } from "@levyrail/contracts/api";
import {
  ACTION_TYPE_PATTERN,
  type ActionTarget,
  type Estimate,
  checkedEstimate,
} from "./snapshot.js";

export type PolicyDecision = "ALLOW" | "DENY" | "REQUIRE_APPROVAL";
export type PolicyReason = "no_policy" | "rule" | "default" | "policy_unreadable";

/** The fields of the snapshot the approver would see (ADR-006 §2.8), and the clock at propose. */
export interface PolicyInput {
  readonly action_type: string;
  readonly estimate: Estimate;
  /** The adapter's output, never a separate request field. */
  readonly target: ActionTarget | null;
  readonly now: Date;
}

export interface PolicyResult {
  readonly decision: PolicyDecision;
  readonly reason: PolicyReason;
  /** Ids of every rule that matched, in document order. Empty unless `reason` is `"rule"`. */
  readonly matched_rules: readonly string[];
}

/** `unknown`: the condition cannot be evaluated, and is read against the caller (ADR-008 §2.3). */
type Tri = "match" | "no" | "unknown";

const unreadable = (): PolicyResult => ({
  decision: "DENY",
  reason: "policy_unreadable",
  matched_rules: [],
});

function actionTypeMatches(patterns: readonly string[], type: string): Tri {
  const domain = type.slice(0, type.indexOf("."));
  return patterns.some((p) => (p.endsWith(".*") ? p.slice(0, -2) === domain : p === type))
    ? "match"
    : "no";
}

function costMatches(c: NonNullable<PolicyCondition["estimated_cost"]>, e: Estimate): Tri {
  if (e.state !== "known" || e.currency !== c.currency) return "unknown";
  const amount = BigInt(e.amount_micros);
  if (c.gte_micros !== undefined && amount < BigInt(c.gte_micros)) return "no";
  if (c.lte_micros !== undefined && amount > BigInt(c.lte_micros)) return "no";
  return "match";
}

function hostMatches(pattern: string, host: string): boolean {
  if (!pattern.startsWith("*.")) return pattern === host;
  const suffix = pattern.slice(1); // ".example.org"
  return host.length > suffix.length && host.endsWith(suffix);
}

/**
 * Forms of a target path that no prefix can be compared with safely: the encodings the prefix
 * schema refuses (`.`, `/`, `\`), a backslash, a `%` that is not an escape, an encoded `%`
 * (`%2561dmin` is `admin` to a server that decodes twice), and `;` (some servers drop `;params`
 * from a segment, so `/admin;x` may be served as `/admin`).
 */
const UNCOMPARABLE_PATH = /%2e|%2f|%5c|%25|\\|;|%(?![0-9a-f]{2})/i;

/**
 * More forms that a server may read as another path (F14-18): an escaped `?`, `#` or `;` (`/admin%3Fx` is
 * `/admin` to a server that decodes before it splits), and a segment that starts or ends with a space or
 * ends with a dot (`/admin%20` and `/admin.` are `/admin` to one that trims). The segments `.` and `..`
 * are gone from the parsed path already.
 */
const TRIMMED_OR_SPLIT = /%3f|%23|%3b|\/(?: |%20)|(?: |%20|\.)(?:\/|$)/i;

/** A control character escaped (`%00` to `%1f`, `%7f`): no prefix is compared with it (L1-2). */
const CONTROL_ESCAPE = /%(?:[01][0-9a-f]|7f)/i;

/**
 * A decoded character a server may drop or fold (R7API-4): a control (C0 and C1), a format
 * character (bidi overrides and isolates, zero-width characters, U+FEFF), any other default
 * ignorable character (variation selectors, U+034F, the Hangul fillers), a separator other than
 * the plain space U+0020 (U+00A0, U+2028, U+2029 and the other spaces), or a slash look-alike
 * that best-fit conversion maps to `/` (U+2044, U+2215, U+29F8).
 */
const DROPPED_OR_FOLDED =
  /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000\u2044\u2215\u29f8]/u;

/**
 * True when no prefix can be compared with this path: the forms of `UNCOMPARABLE_PATH`, an escaped control
 * character, escapes that are not valid UTF-8 (overlong `%c0%ae` is `.` to a broken decoder;
 * L1-2), or a decoded path with a character a server may drop or fold, or that NFKC changes
 * (fullwidth `／` and `．` are `/` and `.` to a server that normalises; R7API-4).
 * `decodeURIComponent` refuses exactly the escapes that are not valid UTF-8.
 */
function uncomparable(path: string): boolean {
  if (UNCOMPARABLE_PATH.test(path) || CONTROL_ESCAPE.test(path)) return true;
  let decoded: string;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    return true;
  }
  // too many marks in a row to normalise: not compared either
  return (
    DROPPED_OR_FOLDED.test(decoded) ||
    tooManyMarks(decoded) ||
    decoded.normalize("NFKC") !== decoded
  );
}

/**
 * The one normalisation of docs/api-spec-v1.md §4.5, applied to both sides: an escape of an
 * unreserved character is decoded (`%61` is `a`), the hex of every other escape is upper-cased.
 */
function normalisedPath(path: string): string {
  return path.replace(/%([0-9A-Fa-f]{2})/g, (_escape, hex: string) => {
    const char = String.fromCharCode(Number.parseInt(hex, 16));
    return /^[A-Za-z0-9._~-]$/.test(char) ? char : `%${hex.toUpperCase()}`;
  });
}

function prefixMatches(prefix: string, url: URL, path: string): boolean {
  const p = new URL(prefix);
  if (p.protocol !== url.protocol || p.hostname !== url.hostname || p.port !== url.port)
    return false;
  const full = normalisedPath(p.pathname);
  const base = full.endsWith("/") ? full.slice(0, -1) : full;
  return path === base || path.startsWith(`${base}/`);
}

function targetMatches(
  c: NonNullable<PolicyCondition["target"]>,
  target: ActionTarget | null,
): Tri {
  if (target === null) return "unknown";
  if (typeof target.host !== "string" || typeof target.url !== "string") return "unknown";
  let url: URL;
  try {
    url = new URL(target.url);
  } catch {
    return "unknown";
  }
  if (url.username !== "" || url.password !== "") return "unknown";
  if (url.protocol !== "http:" && url.protocol !== "https:") return "unknown";
  // The target is one place: its `host` must be the host (with a non-default port) of its `url`.
  // Host entries are compared with the parsed URL's host name, so a port never hides a host.
  if (target.host.toLowerCase() !== url.host) return "unknown";
  // A trailing dot names the same host in DNS but compares differently.
  if (url.hostname === "" || url.hostname.endsWith(".")) return "unknown";
  if ((c.hosts ?? []).some((h) => hostMatches(h, url.hostname))) return "match";
  if (c.url_prefixes === undefined) return "no";
  const rawPath = target.url.split(/[?#]/, 1)[0] ?? "";
  if (uncomparable(rawPath) || uncomparable(url.pathname) || TRIMMED_OR_SPLIT.test(url.pathname))
    return "unknown";
  if (url.pathname.includes("//")) return "unknown";
  const path = normalisedPath(url.pathname);
  return c.url_prefixes.some((p) => prefixMatches(p, url, path)) ? "match" : "no";
}

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
const minutes = (clock: string): number =>
  Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3, 5));

function timeMatches(w: NonNullable<PolicyCondition["time_utc"]>, now: Date): Tri {
  const day = now.getUTCDay();
  const today = DAYS[day] as (typeof DAYS)[number];
  const yesterday = DAYS[(day + 6) % 7] as (typeof DAYS)[number];
  const m = now.getUTCHours() * 60 + now.getUTCMinutes();
  const from = minutes(w.from);
  const to = minutes(w.to);
  const inWindow =
    from < to
      ? w.days.includes(today) && m >= from && m < to
      : (w.days.includes(today) && m >= from) || (w.days.includes(yesterday) && m < to);
  return inWindow ? "match" : "no";
}

function ruleMatches(rule: PolicyRule, input: PolicyInput): boolean {
  const when = rule.when ?? {};
  const results: Tri[] = [];
  if (when.action_type !== undefined)
    results.push(actionTypeMatches(when.action_type, input.action_type));
  if (when.estimated_cost !== undefined)
    results.push(costMatches(when.estimated_cost, input.estimate));
  if (when.target !== undefined) results.push(targetMatches(when.target, input.target));
  if (when.time_utc !== undefined) results.push(timeMatches(when.time_utc, input.now));
  // Against the caller: what cannot be evaluated never helps an ALLOW and never spares a
  // DENY or REQUIRE_APPROVAL.
  return rule.effect === "ALLOW"
    ? results.every((r) => r === "match")
    : results.every((r) => r !== "no");
}

function usableInput(given: unknown): PolicyInput {
  // Runtime checks: the values may come from a request, whatever their static type says.
  if (typeof given !== "object" || given === null) throw new TypeError("policy input");
  const input = given as PolicyInput;
  if (!(input.now instanceof Date) || Number.isNaN(input.now.getTime()))
    throw new TypeError("policy input: now");
  if (typeof input.action_type !== "string" || !ACTION_TYPE_PATTERN.test(input.action_type))
    throw new TypeError("policy input: action_type");
  const target: unknown = input.target;
  if (target !== null) {
    const t = target as { host?: unknown; url?: unknown } | undefined;
    if (typeof t !== "object" || typeof t.host !== "string" || typeof t.url !== "string")
      throw new TypeError("policy input: target");
  }
  return { ...input, estimate: checkedEstimate(input.estimate) };
}

/**
 * Decides an action against the stored policy document of its org (ADR-008 §2.2–§2.3,
 * docs/lev-012/spec-policy-evaluator.md). Pure and total: it never throws.
 *
 * `document` is the stored JSON of the active version, or `null` when the org has none (then
 * `REQUIRE_APPROVAL`). The most restrictive matching rule wins whatever the order; with no
 * match the document's `default` decides. A document or input this code cannot read is `DENY`
 * with reason `policy_unreadable`: never `ALLOW`, never another version.
 */
export function evaluatePolicy(document: unknown, input: PolicyInput): PolicyResult {
  if (document === null) {
    return { decision: "REQUIRE_APPROVAL", reason: "no_policy", matched_rules: [] };
  }
  try {
    const parsed = PolicyDocument.safeParse(document);
    if (!parsed.success) return unreadable();
    const usable = usableInput(input);
    const matched = parsed.data.rules.filter((rule) => ruleMatches(rule, usable));
    if (matched.length === 0) {
      return { decision: parsed.data.default, reason: "default", matched_rules: [] };
    }
    const has = (effect: PolicyDecision) => matched.some((r) => r.effect === effect);
    const decision: PolicyDecision = has("DENY")
      ? "DENY"
      : has("REQUIRE_APPROVAL")
        ? "REQUIRE_APPROVAL"
        : "ALLOW";
    return { decision, reason: "rule", matched_rules: matched.map((r) => r.id) };
  } catch {
    return unreadable();
  }
}
