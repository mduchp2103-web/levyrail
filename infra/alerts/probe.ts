// levyrail-probe (docs/lev-005/deploy-spec.md §6): a cron job that looks at the deployed API from
// outside and exits 1 when an enabled rule of rules.json is breached. Render e-mails (or posts to
// Slack) a failed cron run, so a breached rule reaches the founder with no provider of ours.
// Reads only: GET /health and GET /ready. Prints rule ids and fixed messages, never a URL, a
// header or a response body.
import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { RuntimeEnvError, checkRuntimeEnv } from "@levyrail/contracts";

export type Severity = "critical" | "warning";
export interface Rule {
  readonly id: string;
  readonly severity: Severity;
  readonly enabled: boolean;
  readonly source: string;
  readonly op: "equals" | "at_most";
  readonly threshold: number;
  readonly needs?: string;
  readonly message: string;
}
/** What the probe saw. `null`: seen but unusable (fail closed); absent: not observed. */
export type Observations = Readonly<Record<string, number | null>>;
export interface Breach {
  readonly id: string;
  readonly severity: Severity;
  readonly message: string;
}

/** The sources `observe` can produce today. A rule on any other source must be disabled. */
export const OBSERVABLE = [
  "api.health.status",
  "api.ready.status",
  "api.ready.latency_ms",
  "api.ready.worker_heartbeat_age_ms",
  "api.counters.http_5xx_5m",
  "api.counters.signin_code_wrong_1h",
] as const;

/** The header of `GET /ready` with the API's count of unexpected server errors (issue #302). */
export const ERRORS_HEADER = "levyrail-errors-5m";

/** The header of `GET /ready` with the API's count of refused sign-in codes in the last hour (ADR-005b §8, #2235). */
export const SIGNIN_CODE_HEADER = "levyrail-signin-code-wrong-1h";

/** A whole number of at most 15 digits, written in digits only; anything else is unusable. */
function wholeNumber(raw: string | null): number | null {
  return raw !== null && /^\d{1,15}$/.test(raw) ? Number(raw) : null;
}

export class ProbeError extends Error {
  override readonly name = "ProbeError";
}

/** An operator the code does not know is never satisfied (parseRules refuses it earlier). */
function satisfied(op: Rule["op"], got: number, threshold: number): boolean {
  switch (op) {
    case "equals":
      return got === threshold;
    case "at_most":
      return got <= threshold;
    default:
      return false;
  }
}

/** Pure: enabled rules against observations. A source that was not seen or not usable is a breach. */
export function evaluate(rules: readonly Rule[], seen: Observations): Breach[] {
  const breaches: Breach[] = [];
  for (const rule of rules) {
    if (!rule.enabled) continue;
    const got = seen[rule.source];
    const ok = typeof got === "number" && satisfied(rule.op, got, rule.threshold);
    if (!ok) breaches.push({ id: rule.id, severity: rule.severity, message: rule.message });
  }
  return breaches;
}

export interface ObserveOptions {
  readonly fetch?: typeof fetch;
  /** Milliseconds, monotonic. Injected in tests; never a sleep. */
  readonly clock?: () => number;
  readonly timeoutMs?: number;
}

/** The most of an answer the probe reads: /health and /ready are a few hundred bytes. */
export const MAX_BODY_BYTES = 64 * 1024;

/** The body as text, or null when it is longer than `max` bytes (the rest is never read). */
async function readCapped(res: Response, max: number): Promise<string | null> {
  if (res.body === null) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function get(
  base: URL,
  path: string,
  o: Required<ObserveOptions>,
): Promise<{
  status: number;
  ms: number;
  json: unknown;
  errors: number | null;
  signInCodes: number | null;
}> {
  const started = o.clock();
  try {
    const res = await o.fetch(new URL(path, base), {
      method: "GET",
      redirect: "error", // a redirect is an answer we did not expect, not one to follow
      signal: AbortSignal.timeout(o.timeoutMs),
      headers: { accept: "application/json" },
    });
    const text = await readCapped(res, MAX_BODY_BYTES);
    let json: unknown = null;
    try {
      json = text === null ? null : JSON.parse(text);
    } catch {
      json = null; // not JSON: nothing is read from it
    }
    const errors = wholeNumber(res.headers.get(ERRORS_HEADER));
    const signInCodes = wholeNumber(res.headers.get(SIGNIN_CODE_HEADER));
    return { status: res.status, ms: o.clock() - started, json, errors, signInCodes };
  } catch {
    // Network failure, timeout or refused redirect: status 0, the reason is withheld on purpose.
    return { status: 0, ms: o.clock() - started, json: null, errors: null, signInCodes: null };
  }
}

/** `GET /health` and `GET /ready`; one observation per source of OBSERVABLE. */
export async function observe(base: URL, options: ObserveOptions = {}): Promise<Observations> {
  const o: Required<ObserveOptions> = {
    fetch: options.fetch ?? fetch,
    clock: options.clock ?? (() => performance.now()),
    timeoutMs: options.timeoutMs ?? 5_000,
  };
  const [health, ready] = await Promise.all([get(base, "/health", o), get(base, "/ready", o)]);
  // /health is the API's own answer only when it says so: a 200 page of a proxy, a suspended
  // service or a wrong host is unusable (fail closed), not healthy.
  const healthOk = (health.json as { status?: unknown } | null)?.status === "ok";
  const beat = (ready.json as { worker?: { heartbeat_age_ms?: unknown } } | null)?.worker
    ?.heartbeat_age_ms;
  return {
    "api.health.status": health.status === 200 && !healthOk ? null : health.status,
    "api.ready.status": ready.status,
    "api.ready.latency_ms": ready.status === 0 ? null : Math.round(ready.ms),
    "api.ready.worker_heartbeat_age_ms":
      typeof beat === "number" && Number.isFinite(beat) && beat >= 0 ? beat : null,
    // The API's own count, on every answer of /ready (200 and 503). Missing or not a whole
    // number (an old API, a proxy page, no answer): unusable, so the rule fails closed.
    "api.counters.http_5xx_5m": ready.errors,
    // Same rule for the count of refused sign-in codes: a missing header is unusable, not zero.
    "api.counters.signin_code_wrong_1h": ready.signInCodes,
  };
}

/** The probe target: an https URL without credentials (http only in development). */
export function probeUrl(env: Readonly<Record<string, string | undefined>>): URL {
  const raw = env.LEVYRAIL_PROBE_API_URL;
  if (raw === undefined || raw === "") throw new ProbeError("LEVYRAIL_PROBE_API_URL is required");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ProbeError("LEVYRAIL_PROBE_API_URL is not a URL");
  }
  const development = env.LEVYRAIL_ENV === "development";
  if (url.protocol !== "https:" && !(development && url.protocol === "http:"))
    throw new ProbeError("LEVYRAIL_PROBE_API_URL must be https");
  if (url.username !== "" || url.password !== "")
    throw new ProbeError("LEVYRAIL_PROBE_API_URL must not carry credentials");
  if (url.pathname !== "/" || url.search !== "" || url.hash !== "")
    throw new ProbeError(
      "LEVYRAIL_PROBE_API_URL must be an origin only (no path, query or fragment)",
    );
  return url;
}

/**
 * The rules file, checked at run time: a typo must not turn a rule into one that passes during an
 * outage (an unknown operator, `enabled` as a string, an enabled rule on a source the probe cannot
 * observe, a disabled rule that does not say what it waits for).
 */
export function parseRules(text: string): Rule[] {
  let doc: { version?: unknown; rules?: unknown };
  try {
    doc = JSON.parse(text) as { version?: unknown; rules?: unknown };
  } catch {
    throw new ProbeError("rules.json: not JSON");
  }
  if (doc.version !== 1 || !Array.isArray(doc.rules)) throw new ProbeError("rules.json: bad shape");
  const seen = new Set<string>();
  const rules: Rule[] = [];
  for (const [i, raw] of doc.rules.entries()) {
    const r = raw as Partial<Record<keyof Rule, unknown>> | null;
    const at = `rules.json: rule ${String(i)}`;
    if (r === null || typeof r !== "object") throw new ProbeError(`${at} is not an object`);
    if (typeof r.id !== "string" || r.id === "" || seen.has(r.id))
      throw new ProbeError(`${at}: id missing or repeated`);
    seen.add(r.id);
    const here = `rules.json: rule ${r.id}`;
    if (r.severity !== "critical" && r.severity !== "warning")
      throw new ProbeError(`${here}: severity must be critical or warning`);
    if (typeof r.enabled !== "boolean")
      throw new ProbeError(`${here}: enabled must be true or false`);
    if (r.op !== "equals" && r.op !== "at_most")
      throw new ProbeError(`${here}: op must be equals or at_most`);
    if (typeof r.threshold !== "number" || !Number.isFinite(r.threshold))
      throw new ProbeError(`${here}: threshold must be a number`);
    if (typeof r.source !== "string" || typeof r.message !== "string" || r.message === "")
      throw new ProbeError(`${here}: source and message are required`);
    if (r.enabled && !(OBSERVABLE as readonly string[]).includes(r.source))
      throw new ProbeError(`${here}: enabled, but the probe cannot observe its source`);
    if (!r.enabled && (typeof r.needs !== "string" || r.needs === ""))
      throw new ProbeError(`${here}: disabled without the reason in "needs"`);
    rules.push({
      id: r.id,
      severity: r.severity,
      enabled: r.enabled,
      source: r.source,
      op: r.op,
      threshold: r.threshold,
      ...(typeof r.needs === "string" ? { needs: r.needs } : {}),
      message: r.message,
    });
  }
  return rules;
}

/** Where the API publishes the keys that sign receipts (api-spec §6.6d). */
export const KEY_LIST_PATH = "/.well-known/levyrail-receipt-keys.json";

/**
 * The pinned keys of `LEVYRAIL_PROBE_PINNED_KIDS` (R9-9): comma-separated `kid:x` pairs, `x` being the
 * public key as the key list shows it (base64url), for every key this issuer ever published (retired
 * and revoked ones stay listed for ever). The key is pinned, not only its id: the id carries 32 bits of
 * a hash, and a row can be replaced under it. Unset or empty: the check is off (nothing to compare,
 * and nothing printed). Set but with a malformed pair: the run stops, so a typo cannot pass as a pin.
 */
export function pinnedKids(
  env: Readonly<Record<string, string | undefined>>,
): ReadonlySet<string> | null {
  const raw = env.LEVYRAIL_PROBE_PINNED_KIDS;
  if (raw === undefined || raw.trim() === "") return null;
  const kids = raw.split(",").map((k) => k.trim());
  if (kids.some((k) => !/^[A-Za-z0-9._-]{1,64}:[A-Za-z0-9_-]{20,64}$/.test(k)))
    throw new ProbeError(
      "LEVYRAIL_PROBE_PINNED_KIDS is not a comma-separated list of kid:key pairs",
    );
  return new Set(kids);
}

/**
 * How many keys the published key list holds that are not pinned (R9-9; a kid with another key
 * counts as not pinned). An empty list is as unusable as an unreadable one. `null`: the list could not
 * be read or is not the expected shape, which is a breach like any other unusable answer. A pinned
 * kid that is not (yet) listed is not counted: a key is pinned before it is added.
 */
export async function unpinnedKids(
  base: URL,
  pinned: ReadonlySet<string>,
  options: ObserveOptions = {},
): Promise<number | null> {
  const o: Required<ObserveOptions> = {
    fetch: options.fetch ?? fetch,
    clock: options.clock ?? (() => performance.now()),
    timeoutMs: options.timeoutMs ?? 5_000,
  };
  const res = await get(base, KEY_LIST_PATH, o);
  const keys = (res.json as { keys?: unknown } | null)?.keys;
  if (res.status !== 200 || !Array.isArray(keys) || keys.length === 0) return null;
  let unpinned = 0;
  for (const k of keys) {
    const { kid, x } = (k ?? {}) as { kid?: unknown; x?: unknown };
    if (typeof kid !== "string" || typeof x !== "string") return null;
    if (!pinned.has(`${kid}:${x}`)) unpinned += 1;
  }
  return unpinned;
}

const UNPINNED_BREACH: Breach = {
  id: "receipt_keys_unpinned",
  severity: "critical",
  message:
    "the published receipt key list holds a key that is not in LEVYRAIL_PROBE_PINNED_KIDS (or the list is empty or could not be read): somebody added a signing key, or a new one was not pinned first",
};

export interface ProbeResult {
  readonly breaches: readonly Breach[];
  readonly exitCode: 0 | 1;
  readonly lines: readonly string[];
}

/** How long a run waits before it looks a second time at a breach (a restart during a deploy). */
export const RETRY_AFTER_MS = 10_000;

export interface RunOptions extends ObserveOptions {
  /** Injected in tests; the default waits on a timer. */
  readonly sleep?: (ms: number) => Promise<void>;
}

/**
 * One run: the start-up check, the observation, the verdict. A breach is looked at once more after
 * RETRY_AFTER_MS (both requests are read-only GETs), and only a breach seen the second time is an
 * alert. Never throws on a bad answer.
 */
export async function runProbe(
  env: Readonly<Record<string, string | undefined>>,
  rules: readonly Rule[],
  options: RunOptions = {},
): Promise<ProbeResult> {
  checkRuntimeEnv(env); // a development allowance on a production probe is refused, even empty
  const base = probeUrl(env);
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const pinned = pinnedKids(env);
  const look = async (): Promise<Breach[]> => {
    const found = evaluate(rules, await observe(base, options));
    if (pinned !== null && (await unpinnedKids(base, pinned, options)) !== 0)
      found.push(UNPINNED_BREACH);
    return found;
  };
  let breaches = await look();
  if (breaches.length > 0) {
    await sleep(RETRY_AFTER_MS);
    breaches = await look();
  }
  // A rule that is off must be visible: "ok" must not read as full coverage.
  const off = rules.filter((r) => !r.enabled).map((r) => r.id);
  const notWatched =
    off.length === 0 ? [] : [`NOT watched, needs code elsewhere: ${off.join(", ")}`];
  const lines =
    breaches.length === 0
      ? [
          `probe ok (${String(rules.length - off.length)} rules checked${off.length === 0 ? "" : `; ${notWatched[0] ?? ""}`}${pinned === null ? "" : "; pinned signing keys checked"})`,
        ]
      : [
          `probe: ${String(breaches.length)} alert(s): ${breaches.map((b) => b.id).join(", ")}`,
          ...breaches.map((b) => `[${b.severity}] ${b.id}: ${b.message}`),
          ...notWatched,
        ];
  return { breaches, exitCode: breaches.length === 0 ? 0 : 1, lines };
}

/** What the entry point prints when it cannot run at all: fixed text, no value. */
export function probeDiagnostic(e: unknown): string {
  if (e instanceof ProbeError || e instanceof RuntimeEnvError) return `${e.name}: ${e.message}`;
  return "probe stopped: unexpected error (details withheld)";
}

/** True when this file is the script being run, also through a symlink or a path that needs escaping. */
export function isMain(argv1: string | undefined, moduleUrl: string): boolean {
  if (argv1 === undefined) return false;
  try {
    return realpathSync(argv1) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}

if (isMain(process.argv[1], import.meta.url)) {
  const rulesPath = resolve(import.meta.dirname, "rules.json");
  Promise.resolve()
    .then(() => runProbe(process.env, parseRules(readFileSync(rulesPath, "utf8"))))
    .then((r) => {
      for (const line of r.lines) console.log(line);
      process.exitCode = r.exitCode; // not process.exit(): a piped stdout is flushed first
    })
    .catch((e: unknown) => {
      console.error(probeDiagnostic(e));
      process.exitCode = 1;
    });
}
