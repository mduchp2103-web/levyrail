// A check of a public page without an account (ADR-038 §2.1, §2.3, §2.6, §2.7): three routes, no
// credential and no cookie.
//   POST /public/checks                           ask a check (switch `LEVYRAIL_PUBLIC_CHECK=on`; off: the router's 404)
//   POST /public/checks/{public_id}/result        the asker's read, with the secret in the body
//   POST /public/checks/{public_id}/withdrawal    the asker's withdrawal, with the secret in the body
// Order of the first: switch → shape → human check configured → address → per-address counts (before
// Turnstile, so a flood costs no call to Cloudflare) → Turnstile → the database function, which looks at
// the list of refused hosts and then takes its own ceilings (1,000 a day, 200 of a domain, 50 of a host) → wait for the
// verdict. The address, the text, the token and the secret never reach a log line, an error or a bucket
// key; the address is counted only as a keyed hash. The scope (one fixed organization) is the database
// function's, never a field of the request (hard rule 2).
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { PROBLEM_CONTENT_TYPE } from "@levyrail/contracts";
import {
  PublicCheckRequest,
  PublicCheckResponse,
  PublicCheckResult,
  PublicCheckSecretRequest,
  PublicId,
  foldText,
  publicCheckExpectedSha256,
} from "@levyrail/contracts/api";
import {
  type Db,
  type PublicCheckResult as StoredResult,
  PublicCheckRefused,
  createPublicCheck,
  newPublicVerificationId,
  publicCheckResult,
  withdrawPublicCheck,
} from "@levyrail/db";
import type { Context, Hono } from "hono";
import type { Env } from "../auth.js";
import type { ClientAddressSource } from "../auth/client-address.js";
import type { HumanCheck } from "../auth/human-check.js";
import { createCounter, ipSubjectHash, positiveInt, refusal, tooMany } from "../auth/rate-limit.js";
import { requestClientIp } from "../auth/request-address.js";
import { problemResponse } from "../problems.js";
import { registrableDomain } from "../public-check-site.js";
import { readBounded } from "./actions.js";

/** The Turnstile `action` the web widget of the form sets (a token for another action is refused). */
export const PUBLIC_CHECK_HUMAN_CHECK_ACTION = "public_check";
/** Per address (IPv6 by /64): asking a check, spent before Turnstile and by a refused host too. */
export const CHECK_ASK_PER_HOUR = 5;
export const CHECK_ASK_PER_DAY = 20;
/** Per address: the asker's read (load, not guessing: the secret has 32 random bytes; §2.7). */
export const CHECK_READ_PER_HOUR = 120;
/** Per address: the withdrawal, apart from the read (the asker's page asks again after a `202`). */
export const CHECK_WITHDRAW_PER_HOUR = 30;
/** At most this many calls wait for a verdict at the same time; the next one gets its `202` at once. */
export const MAX_WAITING = 5;
/** How long a call waits for its verdict (ADR-038 §2.6). */
export const WAIT_MS = 10_000;
/** Time to answer after the wait ends: one read and the answer (the secret must reach the asker). */
const ANSWER_MARGIN_MS = 3_000;
/** A request older than its wait (and than this) writes no row: its budget is nearly spent. */
const MIN_CUTOFF_MS = 1_000;

/**
 * The request budget of `POST /public/checks`: its wait plus time to answer, as for the verification
 * call. A budget equal to the wait would end first, and the asker would lose a secret whose row exists.
 */
export function publicCheckBudgetMs(
  deps: { readonly publicChecks?: { readonly waitMs?: number } },
  timeoutMs: number,
): number {
  return Math.max(timeoutMs, (deps.publicChecks?.waitMs ?? WAIT_MS) + ANSWER_MARGIN_MS);
}

const MAX_BODY = 4 * 1024;
/** How long a check and its page are kept (ADR-038 §2.6). */
const RETENTION_MS = 90 * 86_400_000;
const HOUR = 3600;
const DAY = 86_400;

export interface PublicChecksDeps {
  /** The tenant pool (`levyrail_app`): it counts the limits and executes the check functions. */
  readonly db: Db;
  /** Only the exact value `on` of `LEVYRAIL_PUBLIC_CHECK` makes this `true` (ADR-038 §2.1). */
  readonly enabled: boolean;
  /** `null`: no human check is configured and asking a check answers `503`. */
  readonly humanCheck: HumanCheck | null;
  /** The web origin the answers name (CORS); `null` names none. Never a wildcard. */
  readonly appOrigin: string | null;
  /** `LEVYRAIL_IP_HASH_KEY`, at least 32 bytes. */
  readonly ipHashKey: string;
  readonly trustedProxyHops?: number;
  readonly clientAddress?: ClientAddressSource;
  readonly hitTimeoutMs?: number;
  readonly clock?: () => Date;
  readonly socketAddress?: (c: Context) => string | undefined;
  readonly logger?: { error(message: string, error?: unknown): void };
  /** Tests: how long to wait for a verdict, how often to look, how many may wait. */
  readonly waitMs?: number;
  readonly pollMs?: number;
  readonly maxWaiting?: number;
  readonly sleep?: (ms: number) => Promise<void>;
}

const nodeSocketAddress = (c: Context): string | undefined =>
  (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming?.socket
    ?.remoteAddress;

const TURNSTILE_FAILED = JSON.stringify({
  type: "https://levyrail.com/problems/turnstile_failed",
  title: "The human check failed",
  status: 400,
  code: "turnstile_failed",
  retryable: false,
});

const HOST_REFUSED = JSON.stringify({
  type: "https://levyrail.com/problems/host_refused",
  title: "This site asked not to be read",
  status: 422,
  code: "host_refused",
  retryable: false,
});

/** Seconds until the next UTC midnight, at least 1. */
const secondsToMidnight = (now: Date): number =>
  Math.max(
    1,
    Math.ceil(
      (Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1) - now.getTime()) /
        1000,
    ),
  );

/** The hash the database keeps of a secret: SHA-256 over its 32 bytes, lower-case hex. */
export const secretHash = (secret: string): string =>
  createHash("sha256").update(Buffer.from(secret, "base64url")).digest("hex");

const orNull = (r: StoredResult | null | "failed"): StoredResult | null =>
  r === "failed" ? null : r;

const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

export function registerPublicCheckRoutes(app: Hono<Env>, deps: PublicChecksDeps): void {
  // A short key makes the stored address hashes reversible by trying every address.
  if (Buffer.byteLength(deps.ipHashKey, "utf8") < 32)
    throw new RangeError("LEVYRAIL_IP_HASH_KEY must be at least 32 bytes");
  const hops = deps.trustedProxyHops ?? 0;
  const clock = deps.clock ?? (() => new Date());
  const socketAddress = deps.socketAddress ?? nodeSocketAddress;
  const budgetMs = positiveInt("hitTimeoutMs", deps.hitTimeoutMs ?? 2_000);
  const waitMs = deps.waitMs ?? WAIT_MS;
  const pollMs = positiveInt("pollMs", deps.pollMs ?? 250);
  const maxWaiting = deps.maxWaiting ?? MAX_WAITING;
  const sleep = deps.sleep ?? wait;
  const counter = (windowSeconds: number, max: number) =>
    createCounter(deps.db, { windowSeconds, max, budgetMs, clock });
  const askHour = counter(HOUR, CHECK_ASK_PER_HOUR);
  const askDay = counter(DAY, CHECK_ASK_PER_DAY);
  const readHour = counter(HOUR, CHECK_READ_PER_HOUR);
  const withdrawHour = counter(HOUR, CHECK_WITHDRAW_PER_HOUR);
  let waiting = 0;

  /** Every answer is `no-store` and names the web origin only; no wildcard. */
  const answer = (res: Response): Response => {
    res.headers.set("Cache-Control", "no-store");
    if (deps.appOrigin !== null) {
      res.headers.set("Access-Control-Allow-Origin", deps.appOrigin);
      res.headers.append("Vary", "Origin");
    }
    return res;
  };
  const notFound = (c: Context<Env>): Response => answer(problemResponse(c, "not_found"));
  const invalid = (c: Context<Env>, detail: string): Response =>
    answer(problemResponse(c, "validation_failed", { detail }));
  const unavailable = (retryAfter: number): Response =>
    answer(refusal("service_unavailable", { "Retry-After": String(retryAfter) }));

  const preflight = () =>
    answer(
      (() => {
        const res = new Response(null, { status: 204 });
        if (deps.appOrigin !== null) {
          res.headers.set("Access-Control-Allow-Methods", "POST");
          res.headers.set("Access-Control-Allow-Headers", "Content-Type");
          res.headers.set("Access-Control-Max-Age", "600");
        }
        return res;
      })(),
    );
  // Off, the preflight of the asking route is the router's own 404 too; the other two stay (the read and
  // the withdrawal must work after a switch-off).
  app.options("/public/checks", (c) =>
    deps.enabled ? preflight() : problemResponse(c, "not_found"),
  );
  app.options("/public/checks/:id/result", preflight);
  app.options("/public/checks/:id/withdrawal", preflight);

  /** The body, bounded and parsed; a `Response` when it cannot be. */
  const readJson = async (c: Context<Env>): Promise<unknown> => {
    if (!/^application\/json\s*(;|$)/i.test(c.req.header("Content-Type") ?? ""))
      return invalid(c, "Content-Type must be application/json");
    if (Number(c.req.header("Content-Length") ?? "0") > MAX_BODY)
      return invalid(c, "body too large");
    const text = await readBounded(c.req.raw, MAX_BODY);
    if (text === null) return invalid(c, "body too large");
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return invalid(c, "body is not JSON");
    }
  };

  const addressOf = (c: Context<Env>): string | null =>
    requestClientIp(c, {
      source: deps.clientAddress,
      hops,
      socketAddress: socketAddress(c),
      logger: deps.logger,
    });

  const bucketOf = (kind: string, ip: string): string =>
    `${kind}:${ipSubjectHash(deps.ipHashKey, ip)}`;

  const resultBody = (r: StoredResult, publicId: string) => ({
    verification_id: r.verificationId,
    public_id: publicId,
    state: r.state,
    verdict: r.verdict,
    code: r.code,
    retention_until: r.retentionUntil.toISOString(),
  });

  app.post("/public/checks", async (c) => {
    // 1. The brake (§2.1): off, this is the router's own 404 and nothing is read or written.
    if (!deps.enabled) return problemResponse(c, "not_found");
    const started = Date.now();
    const humanCheck = deps.humanCheck;
    if (humanCheck === null) return unavailable(300);
    const json = await readJson(c);
    if (json instanceof Response) return json;
    const parsed = PublicCheckRequest.safeParse(json);
    if (!parsed.success) return invalid(c, "the body does not match the request");
    const body = parsed.data;
    // The domain of the host, before anything is spent: a name that the contract's form lets through
    // but the URL parser refuses can never work, so it is a 400, not a retry. (Whether a parser refuses
    // `xn--a.com` depends on the Node version; with one that takes it, the check is made and ends
    // `transport`, and one ask is spent. No test depends on the parser.)
    let site: string;
    try {
      site = registrableDomain(new URL(body.url).hostname);
    } catch {
      return invalid(c, "the address is not a public name");
    }

    const ip = addressOf(c);
    if (ip === null) {
      deps.logger?.error("public check: client address unavailable");
      return unavailable(30);
    }

    // 2. The counts per address, before the call to Cloudflare. (A daily refusal has spent the hourly count.)
    const hourly = await askHour(bucketOf("check_ask_h", ip));
    if (hourly === "error" || hourly === "late") {
      deps.logger?.error("public check: rate-limit counter unavailable");
      return unavailable(30);
    }
    if (!hourly.allowed) return answer(tooMany(hourly, clock(), HOUR));
    const daily = await askDay(bucketOf("check_ask_d", ip));
    if (daily === "error" || daily === "late") {
      deps.logger?.error("public check: rate-limit counter unavailable");
      return unavailable(30);
    }
    if (!daily.allowed) return answer(tooMany(daily, clock(), DAY));

    // 3. The human check: works once; nothing more is spent or stored for a script.
    if (!(await humanCheck.verify(body.turnstile_token, ip, PUBLIC_CHECK_HUMAN_CHECK_ACTION)))
      return answer(
        new Response(TURNSTILE_FAILED, {
          status: 400,
          headers: { "Content-Type": PROBLEM_CONTENT_TYPE },
        }),
      );

    // 4. The row, its event and its job, in one transaction (hard rule 3). The function takes no
    // organization: the system one is fixed inside it.
    const salt = randomBytes(32).toString("base64url");
    const secret = randomBytes(32).toString("base64url");
    const folded = foldText(body.contains);
    const verificationId = randomUUID();
    const publicId = newPublicVerificationId();
    const secretSha256 = secretHash(secret);
    const read = async (): Promise<StoredResult | null | "failed"> => {
      try {
        return await publicCheckResult(deps.db, publicId, secretSha256);
      } catch (e) {
        deps.logger?.error(`public check: the read failed (${e instanceof Error ? e.name : "?"})`);
        return "failed";
      }
    };
    // Out of time before the row: the app's budget is near its end and would answer 503 while this
    // handler went on to write a check nobody could withdraw. Nothing is stored yet, so the 503 is true.
    if (Date.now() - started >= Math.max(waitMs, MIN_CUTOFF_MS)) return unavailable(30);
    let askedAt: Date | null = null;
    // Set when the call failed after the commit: the row is there, its answer was lost.
    let existing: StoredResult | null = null;
    try {
      askedAt = await createPublicCheck(deps.db, {
        verificationId,
        publicId,
        url: body.url,
        // The registrable domain of the host: the database counts 200 a day for it, next to 50 a host.
        site,
        contains: folded,
        expectedSha256: publicCheckExpectedSha256(salt, folded),
        secretSha256: secretHash(secret),
      });
    } catch (e) {
      if (e instanceof PublicCheckRefused) {
        if (e.refusal === "host_refused")
          return answer(
            new Response(HOST_REFUSED, {
              status: 422,
              headers: { "Content-Type": PROBLEM_CONTENT_TYPE },
            }),
          );
        return unavailable(secondsToMidnight(clock()));
      }
      // The class only: the driver's text could carry the address or the text.
      deps.logger?.error(
        `public check: the database refused (${e instanceof Error ? e.name : "?"})`,
      );
      // A commit whose answer was lost leaves a check nobody could withdraw: one read (hard rule 5
      // holds, it is a read) tells whether the row is there; if so the normal answer follows.
      // A read that fails is not a row that is absent: it is tried again briefly. What remains (the
      // connection down for the whole second) is a 503 without the secret; the check, if it exists,
      // ends on its own.
      let again: StoredResult | null | "failed" = "failed";
      for (let tries = 0; tries < 4 && again === "failed"; tries += 1) {
        if (tries > 0) await sleep(250);
        again = await read();
      }
      if (again === null || again === "failed") return unavailable(30);
      existing = again;
    }

    // From here the row exists: the answer always carries the identifier, the salt and the secret, or
    // the asker could neither withdraw the check nor read it. A read that fails is a check still
    // `reading`; its retention is the database's 90 days from the moment it was asked, and the
    // asker's own read gives the exact time later.
    // 5. The verdict: wait up to 10 s, at most `maxWaiting` calls at a time; the next one is told to ask later.
    let latest: StoredResult = existing ??
      orNull(await read()) ?? {
        verificationId,
        state: "reading",
        verdict: null,
        code: null,
        retentionUntil: new Date((askedAt ?? clock()).getTime() + RETENTION_MS),
      };
    if (latest.state !== "done" && waiting < maxWaiting) {
      waiting += 1;
      try {
        const until = started + waitMs; // from the start of the request, not from the row
        while (latest.state !== "done" && Date.now() < until && !c.req.raw.signal.aborted) {
          await sleep(pollMs);
          latest = orNull(await read()) ?? latest;
        }
      } finally {
        waiting -= 1;
      }
    }
    const out = {
      ...resultBody(latest, publicId),
      salt,
      check_secret: secret,
    };
    const checked = PublicCheckResponse.safeParse(out);
    // A form that does not meet the contract is logged, never turned into an answer without the secret.
    if (!checked.success) deps.logger?.error("public check: the answer does not meet the contract");
    return answer(
      c.json(checked.success ? checked.data : out, latest.state === "done" ? 201 : 202),
    );
  });

  /**
   * The asker's read and the withdrawal: the same generic 404 for a wrong secret and for a withdrawn,
   * expired or unknown check, both counted per address (§2.6, §2.7).
   */
  const withSecret = (
    count: (bucket: string) => ReturnType<typeof readHour>,
    kind: string,
    window: number,
    run: (c: Context<Env>, publicId: string, secretSha256: string) => Promise<Response>,
  ) => {
    return async (c: Context<Env>): Promise<Response> => {
      const publicId = PublicId.safeParse(c.req.param("id"));
      const json = await readJson(c);
      if (json instanceof Response) return json;
      const ip = addressOf(c);
      if (ip === null) {
        deps.logger?.error("public check: client address unavailable");
        return unavailable(30);
      }
      const counted = await count(bucketOf(kind, ip));
      if (counted === "error" || counted === "late") {
        deps.logger?.error("public check: rate-limit counter unavailable");
        return unavailable(30);
      }
      if (!counted.allowed) return answer(tooMany(counted, clock(), window));
      const body = PublicCheckSecretRequest.safeParse(json);
      // A body of another form, or an identifier of another form, is the same 404 as a wrong secret.
      if (!publicId.success || !body.success) return notFound(c);
      return run(c, publicId.data, secretHash(body.data.check_secret));
    };
  };

  app.post(
    "/public/checks/:id/result",
    withSecret(readHour, "check_read_h", HOUR, async (c, publicId, secretSha256) => {
      let stored: StoredResult | null;
      try {
        stored = await publicCheckResult(deps.db, publicId, secretSha256);
      } catch (e) {
        deps.logger?.error(`public check: the read failed (${e instanceof Error ? e.name : "?"})`);
        return unavailable(30);
      }
      if (stored === null) return notFound(c);
      const checked = PublicCheckResult.safeParse(resultBody(stored, publicId));
      if (!checked.success) {
        deps.logger?.error("public check: the answer does not meet the contract");
        return unavailable(30);
      }
      return answer(c.json(checked.data, 200));
    }),
  );

  app.post(
    "/public/checks/:id/withdrawal",
    withSecret(withdrawHour, "check_withdraw_h", HOUR, async (c, publicId, secretSha256) => {
      let done: boolean;
      try {
        done = await withdrawPublicCheck(deps.db, publicId, secretSha256);
      } catch (e) {
        deps.logger?.error(
          `public check: the withdrawal failed (${e instanceof Error ? e.name : "?"})`,
        );
        return unavailable(30);
      }
      return done ? answer(new Response(null, { status: 204 })) : notFound(c);
    }),
  );
}
