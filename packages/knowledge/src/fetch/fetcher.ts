import type { Source } from "../catalog.js";
import { type Clock, systemClock } from "./clock.js";

export const USER_AGENT = "LevyrailBot/0.1 (+https://levyrail.com/bot)";

export interface FetchOptions {
  clock?: Clock;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** Retries after the first attempt. */
  retries?: number;
  /** First backoff; doubles on each retry. */
  backoffMs?: number;
  limiter?: DomainRateLimiter;
}

export interface FetchResult {
  url: string;
  finalUrl: string;
  status: number;
  contentType: string;
  body: Buffer;
}

export class FetchError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

/** At most one request per `intervalMs` per host; callers for the same host queue up. */
export class DomainRateLimiter {
  private readonly last = new Map<string, number>();
  private readonly tails = new Map<string, Promise<void>>();

  constructor(
    private readonly clock: Clock = systemClock,
    private readonly intervalMs = 2000,
  ) {}

  acquire(host: string): Promise<void> {
    const turn = (this.tails.get(host) ?? Promise.resolve()).then(async () => {
      const previous = this.last.get(host);
      if (previous !== undefined) {
        const wait = previous + this.intervalMs - this.clock.now();
        if (wait > 0) await this.clock.sleep(wait);
      }
      this.last.set(host, this.clock.now());
    });
    this.tails.set(host, turn);
    return turn;
  }
}

/** 408, 429 and 5xx are worth retrying; any other non-200 answer is final. */
const retryable = (status: number) => status === 408 || status === 429 || status >= 500;

async function attempt(
  url: string,
  opts: Required<Omit<FetchOptions, "limiter">>,
): Promise<FetchResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, opts.timeoutMs);
  try {
    const res = await opts.fetchImpl(url, {
      headers: {
        "User-Agent": USER_AGENT,
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,application/pdf,*/*;q=0.8",
      },
      redirect: "follow",
      signal: controller.signal,
    });
    const body = Buffer.from(await res.arrayBuffer());
    if (res.status !== 200) {
      throw new FetchError(`HTTP ${String(res.status)} from ${url}`, res.status);
    }
    return {
      url,
      finalUrl: res.url === "" ? url : res.url,
      status: res.status,
      contentType: res.headers.get("content-type") ?? "",
      body,
    };
  } finally {
    clearTimeout(timer);
  }
}

/** Node's fetch says only "fetch failed"; the useful reason is in the cause chain. */
function describe(err: unknown): string {
  const parts: string[] = [];
  for (let e: unknown = err; e instanceof Error; e = e.cause) {
    const code = (e as NodeJS.ErrnoException).code;
    parts.push(code === undefined ? e.message : `${e.message} (${code})`);
  }
  return parts.length > 0 ? parts.join(": ") : String(err);
}

/**
 * Downloads a source: LevyrailBot user agent, 30 s timeout, up to 3 retries with
 * exponential backoff, and at most one request per host every 2 seconds.
 */
export async function fetchSource(
  source: Pick<Source, "url">,
  options: FetchOptions = {},
): Promise<FetchResult> {
  const clock = options.clock ?? systemClock;
  const opts = {
    clock,
    fetchImpl: options.fetchImpl ?? fetch,
    timeoutMs: options.timeoutMs ?? 30_000,
    retries: options.retries ?? 3,
    backoffMs: options.backoffMs ?? 1000,
  };
  const limiter = options.limiter ?? new DomainRateLimiter(clock);
  const host = new URL(source.url).host;
  let lastError: unknown;
  for (let i = 0; i <= opts.retries; i++) {
    if (i > 0) await clock.sleep(opts.backoffMs * 2 ** (i - 1));
    await limiter.acquire(host);
    try {
      return await attempt(source.url, opts);
    } catch (err) {
      lastError = err;
      if (err instanceof FetchError && err.status !== undefined && !retryable(err.status)) break;
    }
  }
  if (lastError instanceof FetchError) throw lastError;
  throw new FetchError(`${source.url}: ${describe(lastError)}`);
}
