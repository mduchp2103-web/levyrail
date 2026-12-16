/**
 * Each agent's verified rate (ADR-016, docs/api-spec-v1.md §4.18), session only:
 * `GET /v1/agents/verified-rate?since&until`. The org is the session's; no org id is ever sent
 * (hard rule 2). The route is `planned` and not yet in the OpenAPI document, so its answer is read
 * here by hand, exactly as §4.18 gives it; an answer of another shape, or one whose counts do not
 * add up, is `ApiProblem` 200 `invalid_response` and nothing is shown from it.
 */
import { ApiProblem, type ApiClient } from "./api.js";

export const VERIFIED_RATE_PATH = "/v1/agents/verified-rate";
/** The dashboard page (not an API path). */
export const VERIFIED_RATE_PAGE = "/verified-rate";

/**
 * The route is `planned` (§4.18): the screen exists only when the build flag `VITE_VERIFIED_RATE`
 * is "1", so the route is never asked while it is off. Read on each call, not at import.
 */
export const verifiedRateOn = (): boolean => import.meta.env.VITE_VERIFIED_RATE === "1";

/** The ten classes of ADR-016 §2.1, each action in exactly one. */
export const CLASSES = [
  "denied_by_policy",
  "rejected",
  "invalidated",
  "lapsed",
  "pending",
  "execution_failed",
  "unknown",
  "verification_failed",
  "verified",
  "not_checked",
] as const;
export type RateClass = (typeof CLASSES)[number];

/** The five classes of `finished`, the rate's denominator (§4.18). */
const FINISHED: readonly RateClass[] = [
  "verified",
  "verification_failed",
  "execution_failed",
  "unknown",
  "not_checked",
];
/** Below this many finished actions the rate is `null`: not enough data (ADR-016 §2.3). */
export const MIN_FINISHED = 5;

export type AgentRate = {
  readonly agent_id: string;
  readonly agent_name: string;
  readonly proposed: number;
  readonly sandbox: number;
  readonly finished: number;
  readonly verified_rate_bp: number | null;
} & { readonly [K in RateClass]: number };

export interface VerifiedRates {
  readonly window: { readonly since: string; readonly until: string };
  readonly agents: readonly AgentRate[];
}

export interface RateWindow {
  readonly since: Date;
  readonly until: Date;
}

export interface VerifiedRateApi {
  verifiedRates: (w: RateWindow) => Promise<VerifiedRates>;
}

const unreadable = () => new ApiProblem({ status: 200, code: "invalid_response" });

const isObject = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x);
const isCount = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) >= 0;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;
const isInstant = (x: unknown): x is string =>
  typeof x === "string" && INSTANT.test(x) && !Number.isNaN(Date.parse(x));

/** One row: every count a non-negative integer, and the totals and the rate as §4.18 defines them. */
function isAgentRate(x: unknown): x is AgentRate {
  if (!isObject(x)) return false;
  const { agent_id, agent_name, proposed, sandbox, finished, verified_rate_bp } = x;
  if (typeof agent_id !== "string" || agent_id === "") return false;
  if (typeof agent_name !== "string") return false;
  if (![proposed, sandbox, finished, ...CLASSES.map((c) => x[c])].every(isCount)) return false;
  const n = (c: RateClass) => x[c] as number;
  // `proposed` is the total of the classes; a later class (§1.9) is counted there and nowhere
  // here, so the ten known ones may add up to less, never to more.
  if (CLASSES.reduce((sum, c) => sum + n(c), 0) > (proposed as number)) return false;
  const done = FINISHED.reduce((sum, c) => sum + n(c), 0);
  if (done !== finished) return false;
  if (finished < MIN_FINISHED) return verified_rate_bp === null;
  return verified_rate_bp === Math.floor((10000 * n("verified")) / finished);
}

/** The answer must be for the window asked: the page names that window beside every rate. */
function read(x: unknown, asked: RateWindow): VerifiedRates {
  if (!isObject(x) || !isObject(x["window"]) || !Array.isArray(x["agents"])) throw unreadable();
  const { since, until } = x["window"];
  if (!isInstant(since) || !isInstant(until) || Date.parse(since) >= Date.parse(until))
    throw unreadable();
  if (Date.parse(since) !== asked.since.getTime() || Date.parse(until) !== asked.until.getTime())
    throw unreadable();
  const agents: unknown[] = x["agents"];
  if (!agents.every(isAgentRate)) throw unreadable();
  if (new Set(agents.map((a) => a.agent_id)).size !== agents.length) throw unreadable();
  return { window: { since, until }, agents };
}

export async function verifiedRates(client: ApiClient, w: RateWindow): Promise<VerifiedRates> {
  const query = new URLSearchParams({
    since: w.since.toISOString(),
    until: w.until.toISOString(),
  });
  const answer = await client.request<unknown>("GET", `${VERIFIED_RATE_PATH}?${query.toString()}`);
  return read(answer, w);
}

export function createVerifiedRateApi(client: ApiClient): VerifiedRateApi {
  return { verifiedRates: (w) => verifiedRates(client, w) };
}
