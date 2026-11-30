// levyrail-probe (docs/lev-005/deploy-spec.md §6): a cron job that looks at the deployed API from
// outside and exits 1 when an enabled rule of rules.json is breached. Render e-mails (or posts to
// Slack) a failed cron run, so a breached rule reaches the founder with no provider of ours.
// Reads only: GET /health and GET /ready. Prints rule ids and fixed messages, never a URL, a
// header or a response body.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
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
] as const;

export class ProbeError extends Error {
  override readonly name = "ProbeError";
}

/** Pure: enabled rules against observations. A source that was not seen or not usable is a breach. */
export function evaluate(rules: readonly Rule[], seen: Observations): Breach[] {
  const breaches: Breach[] = [];
  for (const rule of rules) {
    if (!rule.enabled) continue;
    const got = seen[rule.source];
    const ok =
      typeof got === "number" &&
      (rule.op === "equals" ? got === rule.threshold : got <= rule.threshold);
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

async function get(
  base: URL,
  path: string,
  o: Required<ObserveOptions>,
): Promise<{ status: number; ms: number; json: unknown }> {
  const started = o.clock();
  try {
    const res = await o.fetch(new URL(path, base), {
      method: "GET",
      redirect: "error", // a redirect is an answer we did not expect, not one to follow
      signal: AbortSignal.timeout(o.timeoutMs),
      headers: { accept: "application/json" },
    });
    const text = await res.text();
    let json: unknown = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null; // not JSON: nothing is read from it
    }
    return { status: res.status, ms: o.clock() - started, json };
  } catch {
    // Network failure, timeout or refused redirect: status 0, the reason is withheld on purpose.
    return { status: 0, ms: o.clock() - started, json: null };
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
  const beat = (ready.json as { worker?: { heartbeat_age_ms?: unknown } } | null)?.worker
    ?.heartbeat_age_ms;
  return {
    "api.health.status": health.status,
    "api.ready.status": ready.status,
    "api.ready.latency_ms": ready.status === 0 ? null : Math.round(ready.ms),
    "api.ready.worker_heartbeat_age_ms":
      typeof beat === "number" && Number.isFinite(beat) && beat >= 0 ? beat : null,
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
  return url;
}

export function parseRules(text: string): Rule[] {
  const doc = JSON.parse(text) as { version?: unknown; rules?: unknown };
  if (doc.version !== 1 || !Array.isArray(doc.rules)) throw new ProbeError("rules.json: bad shape");
  return doc.rules as Rule[];
}

export interface ProbeResult {
  readonly breaches: readonly Breach[];
  readonly exitCode: 0 | 1;
  readonly lines: readonly string[];
}

/** One run: the start-up check, the observation, the verdict. Never throws on a bad answer. */
export async function runProbe(
  env: Readonly<Record<string, string | undefined>>,
  rules: readonly Rule[],
  options: ObserveOptions = {},
): Promise<ProbeResult> {
  checkRuntimeEnv(env); // a development allowance on a production probe is refused, even empty
  const seen = await observe(probeUrl(env), options);
  const breaches = evaluate(rules, seen);
  const lines =
    breaches.length === 0
      ? ["probe ok"]
      : [
          `probe: ${String(breaches.length)} alert(s): ${breaches.map((b) => b.id).join(", ")}`,
          ...breaches.map((b) => `[${b.severity}] ${b.id}: ${b.message}`),
        ];
  return { breaches, exitCode: breaches.length === 0 ? 0 : 1, lines };
}

/** What the entry point prints when it cannot run at all: fixed text, no value. */
export function probeDiagnostic(e: unknown): string {
  if (e instanceof ProbeError || e instanceof RuntimeEnvError) return `${e.name}: ${e.message}`;
  return "probe stopped: unexpected error (details withheld)";
}

if (import.meta.url === `file://${process.argv[1] ?? ""}`) {
  const rulesPath = resolve(import.meta.dirname, "rules.json");
  Promise.resolve()
    .then(() => runProbe(process.env, parseRules(readFileSync(rulesPath, "utf8"))))
    .then((r) => {
      for (const line of r.lines) console.log(line);
      process.exit(r.exitCode);
    })
    .catch((e: unknown) => {
      console.error(probeDiagnostic(e));
      process.exit(1);
    });
}
