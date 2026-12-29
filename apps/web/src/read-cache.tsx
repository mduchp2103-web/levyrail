/**
 * One cache of the dashboard's reads, kept while the person moves between pages (C12's slowness
 * item 2): a page seen before draws its kept data at once and refreshes it under it, and a link
 * that is pointed at or pressed starts its page's reads before the click (item 3).
 *
 * Tenant scope: a cache belongs to one session (org, client and user). App creates it under the
 * `<main>` that is keyed by that session, so a sign-in, a sign-out or a client switch starts an
 * empty one; nothing read under one tenant is drawn under another (ADR-002, hard rule 2).
 *
 * Writes never go through here: a page that changes something calls `invalidate` for the keys it
 * touched, and the next read asks the API again.
 */
import { createContext, type ReactNode, useContext, useEffect, useReducer, useRef } from "react";

/** How long a first visit holds the page it came from before it shows its skeleton (C12: 150 to 300 ms). */
export const HOLD_MS = 300;
/** Kept data younger than this is drawn without asking again. Older is drawn, then refreshed. */
export const FRESH_MS = 5_000;

type Entry =
  | { readonly kind: "pending"; readonly promise: Promise<unknown> }
  | {
      readonly kind: "ready";
      readonly value: unknown;
      readonly at: number;
      readonly refreshing: boolean;
      /** Which answer this is, counted across the cache: a later answer has a larger n. */
      readonly n: number;
      /** The last refresh failed: the value is older than its time says. */
      readonly refreshError?: unknown;
    }
  | { readonly kind: "failed"; readonly error: unknown; readonly at: number };

export class ReadCache {
  private answers = 0;
  private readonly entries = new Map<string, Entry>();
  private readonly listeners = new Map<string, Set<() => void>>();
  /** When the first visit of each key stops holding the page before it and shows its skeleton. */
  private readonly holdUntil = new Map<string, number>();
  // Bumped by `invalidate`: an answer that left before it is not stored.
  private generation = 0;

  constructor(private readonly now: () => number = () => Date.now()) {}

  peek(key: string): Entry | undefined {
    return this.entries.get(key);
  }

  /** Starts the read unless one is out or the kept value is fresh. Never throws. */
  load(
    key: string,
    read: () => Promise<unknown>,
    force = false,
    maxAge = FRESH_MS,
  ): Promise<unknown> {
    const entry = this.entries.get(key);
    if (entry?.kind === "pending") return entry.promise;
    if (!force && entry?.kind === "ready" && (entry.refreshing || this.now() - entry.at < maxAge))
      return Promise.resolve(entry.value);
    const generation = this.generation;
    const promise = read().then(
      (value) => {
        if (generation === this.generation)
          this.set(key, {
            kind: "ready",
            value,
            at: this.now(),
            refreshing: false,
            n: ++this.answers,
          });
        return value;
      },
      (error: unknown) => {
        if (generation !== this.generation) return undefined;
        // A refresh that fails keeps the kept value: the page still shows what it showed.
        const kept = this.entries.get(key);
        // Its time is now, so it is not asked again on every render until FRESH_MS has passed.
        if (kept?.kind === "ready")
          this.set(key, { ...kept, at: this.now(), refreshing: false, refreshError: error });
        else this.set(key, { kind: "failed", error, at: this.now() });
        return undefined;
      },
    );
    // No notice here: `load` runs during a render (useRead), and the readers learn of the answer.
    this.entries.set(
      key,
      entry?.kind === "ready" ? { ...entry, refreshing: true } : { kind: "pending", promise },
    );
    return promise;
  }

  /** How many answers the cache has had so far. */
  answered(): number {
    return this.answers;
  }

  /** Forget every kept value whose key starts with one of these (after a write). */
  invalidate(...prefixes: string[]): void {
    this.generation += 1;
    for (const key of [...this.entries.keys()])
      if (prefixes.length === 0 || prefixes.some((p) => key.startsWith(p))) {
        this.entries.delete(key);
        this.holdUntil.delete(key);
        this.emit(key);
      }
  }

  /**
   * How long the first visit of this key may still hold the page before it (0: no longer). The
   * deadline is set on the first ask, so React's replay of a suspended render does not restart it.
   */
  holdLeft(key: string): number {
    const now = this.now();
    let until = this.holdUntil.get(key);
    if (until === undefined) this.holdUntil.set(key, (until = now + HOLD_MS));
    return Math.max(0, until - now);
  }

  subscribe(key: string, listener: () => void): () => void {
    let set = this.listeners.get(key);
    if (set === undefined) this.listeners.set(key, (set = new Set()));
    set.add(listener);
    return () => {
      set.delete(listener);
    };
  }

  private set(key: string, entry: Entry): void {
    this.entries.set(key, entry);
    this.emit(key);
  }

  private emit(key: string): void {
    for (const listener of this.listeners.get(key) ?? []) listener();
  }
}

const Context = createContext<ReadCache | null>(null);

export function ReadCacheProvider({
  cache,
  children,
}: {
  cache: ReadCache;
  children: ReactNode;
}): ReactNode {
  return <Context.Provider value={cache}>{children}</Context.Provider>;
}

/** The session's cache; outside a provider (a page rendered alone in a test) a private one. */
/** True under a ReadCacheProvider: the app, whose page change waits for a held read. */
function useProvided(): boolean {
  return useContext(Context) !== null;
}

export function useReadCache(): ReadCache {
  const shared = useContext(Context);
  const own = useRef<ReadCache | null>(null);
  if (shared !== null) return shared;
  own.current ??= new ReadCache();
  return own.current;
}

export type Read<T> =
  | { readonly kind: "loading" }
  | { readonly kind: "failed"; readonly error: unknown; readonly retry: () => void }
  | {
      readonly kind: "ready";
      readonly value: T;
      /** A newer answer is on its way; the value shown is the kept one. */
      readonly refreshing: boolean;
      /**
       * The value came from the server after this page was drawn (it was not only kept from an
       * earlier visit). A page that decides on it (an approval) waits for this.
       */
      readonly fresh: boolean;
      /** The last refresh failed; the value shown is the kept one. */
      readonly refreshFailed: boolean;
      readonly reload: () => void;
    };

/**
 * A page's read through the session cache. A value seen before is returned at once (and refreshed
 * when it is older than FRESH_MS). The first visit holds the page it came from for at most
 * HOLD_MS (it suspends: App's page change is a transition, so the old page stays drawn), then
 * returns `loading`, and the page draws its skeleton at its final size.
 *
 * `key` names the read and every value it depends on (the path's id, a filter); `read` is only
 * called when the key's value is needed.
 */
export function useRead<T>(
  key: string,
  read: () => Promise<T>,
  {
    hold = true,
    maxAge = FRESH_MS,
  }: {
    /** false: no hold of the page before; the skeleton at once (a part inside a page). */
    hold?: boolean;
    /**
     * Kept data older than this is refreshed when the page is drawn. 0: every visit asks again
     * (the approval page, whose decision must rest on a fresh read; `refreshing` says it is out).
     */
    maxAge?: number;
  } = {},
): Read<T> {
  const cache = useReadCache();
  const provided = useProvided();
  const [, bump] = useReducer((n: number) => n + 1, 0);
  const readNow = useRef(read);
  readNow.current = read;
  // The entry this render drew. An answer can land after the render and before this effect
  // subscribes (a slow phone, two reads in one render: L3-F1); `emit` then finds no listener, so
  // the effect looks once more and redraws if the entry is no longer the one drawn.
  const drawn = useRef<Entry | undefined>(undefined);
  useEffect(() => {
    const off = cache.subscribe(key, bump);
    if (cache.peek(key) !== drawn.current) bump();
    return off;
  }, [cache, key]);
  // With maxAge 0 the refresh is asked once per mount, not on every render.
  const asked = useRef<string | null>(null);
  // The answers counted before this mount (and key): one with a larger n came after it.
  const mountedAt = useRef<number>(-1);
  const mountedKey = useRef<string | null>(null);
  if (mountedKey.current !== key) {
    mountedKey.current = key;
    mountedAt.current = cache.answered();
  }
  let entry = cache.peek(key);
  // Start (or refresh) during render: a kept value is drawn in this very frame, and a first read
  // leaves as early as it can. `load` neither throws nor starts a second read for the same key.
  if (entry === undefined || (entry.kind === "ready" && asked.current !== key)) {
    asked.current = key;
    void cache.load(key, () => readNow.current(), false, maxAge);
    entry = cache.peek(key);
  }
  drawn.current = entry;
  if (entry?.kind === "pending") {
    // Only inside the app's page change (a provider above, with its Suspense): a part rendered
    // on its own draws its placeholder at once.
    const left = hold && provided ? cache.holdLeft(key) : 0;
    if (left > 0)
      // eslint-disable-next-line @typescript-eslint/only-throw-error -- Suspense takes a promise
      throw Promise.race([
        entry.promise,
        new Promise((resolve) => {
          window.setTimeout(resolve, left);
        }),
      ]);
    return { kind: "loading" };
  }
  if (entry?.kind === "failed")
    return {
      kind: "failed",
      error: entry.error,
      retry: () => {
        void cache.load(key, () => readNow.current(), true);
      },
    };
  if (entry?.kind === "ready")
    return {
      kind: "ready",
      value: entry.value as T,
      refreshing: entry.refreshing,
      fresh: !entry.refreshing && entry.n > mountedAt.current && entry.refreshError === undefined,
      refreshFailed: entry.refreshError !== undefined,
      reload: () => {
        void cache.load(key, () => readNow.current(), true);
      },
    };
  return { kind: "loading" };
}

/** Warms a key before its page is shown (a link pointed at or pressed). Never throws. */
export function prefetchRead(cache: ReadCache, key: string, read: () => Promise<unknown>): void {
  void cache.load(key, read);
}
