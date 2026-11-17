import type { Source } from "../catalog.js";
import { type ChangeEvent, detectChange } from "./changes.js";
import { type Clock, systemClock } from "./clock.js";
import { DomainRateLimiter, type FetchOptions, fetchSource } from "./fetcher.js";
import { type SourceHealth, computeHealth } from "./health.js";
import { toText } from "./normalize.js";
import type { SnapshotMeta, SnapshotStore } from "./store.js";

export interface SourceRun {
  source: Source;
  snapshot?: SnapshotMeta;
  textLength?: number;
  change?: ChangeEvent;
  first?: boolean;
  error?: string;
}

/** Fetches each source, stores a snapshot, records the attempt and any change. */
export async function fetchSources(
  sources: readonly Source[],
  store: SnapshotStore,
  options: FetchOptions & { clock?: Clock } = {},
): Promise<SourceRun[]> {
  const clock = options.clock ?? systemClock;
  const limiter = options.limiter ?? new DomainRateLimiter(clock);
  return Promise.all(
    sources.map(async (source): Promise<SourceRun> => {
      try {
        const res = await fetchSource(source, { ...options, clock, limiter });
        const text = await toText(source.format, res.body);
        if (text.length === 0) {
          // A 200 with no readable text is a bot wall or a JavaScript-only page, not a snapshot.
          throw new Error(
            `HTTP ${String(res.status)} but no readable text (${String(res.body.length)} bytes): blocked or JavaScript-only page`,
          );
        }
        const previous = await store.latest(source.id);
        const fetchedAt = new Date(clock.now()).toISOString();
        const snapshot = await store.save({
          source_id: source.id,
          fetched_at: fetchedAt,
          url: res.url,
          final_url: res.finalUrl,
          http_status: res.status,
          content_type: res.contentType,
          raw: res.body,
          text,
        });
        await store.recordAttempt({ source_id: source.id, at: fetchedAt, ok: true });
        const change =
          previous === undefined
            ? undefined
            : detectChange(
                previous,
                await store.readText(previous),
                snapshot,
                text,
                new Date(clock.now()),
              );
        if (change !== undefined) await store.recordChange(change);
        return {
          source,
          snapshot,
          textLength: text.length,
          first: previous === undefined,
          ...(change ? { change } : {}),
        };
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        await store.recordAttempt({
          source_id: source.id,
          at: new Date(clock.now()).toISOString(),
          ok: false,
          error,
        });
        return { source, error };
      }
    }),
  );
}

export function formatFetchRuns(runs: readonly SourceRun[]): string {
  const lines = runs.map((r) => {
    if (r.error !== undefined) return `✗ ${r.source.id}: ${r.error}`;
    const s = r.snapshot;
    const status = r.first
      ? "first snapshot"
      : r.change
        ? `CHANGED +${String(r.change.lines_added)} -${String(r.change.lines_removed)}${r.change.structure_changed ? " [structure_changed]" : ""}`
        : "unchanged";
    return `✓ ${r.source.id}: HTTP ${String(s?.http_status)}, ${String(r.textLength)} chars, text ${s?.text_sha256.slice(0, 12) ?? ""}… – ${status}`;
  });
  const changes = runs.flatMap((r) => (r.change ? [r.change] : []));
  lines.push("", `Changes: ${String(changes.length)}`);
  for (const c of changes)
    lines.push(
      `--- ${c.source_id} (${c.previous.fetched_at} → ${c.current.fetched_at})`,
      c.diff_excerpt,
    );
  return lines.join("\n");
}

export async function sourceHealth(
  sources: readonly Source[],
  store: SnapshotStore,
  now: Date,
): Promise<[Source, SourceHealth][]> {
  return Promise.all(
    sources.map(
      async (s) => [s, computeHealth(await store.attempts(s.id), now)] as [Source, SourceHealth],
    ),
  );
}

export function formatHealth(rows: readonly [Source, SourceHealth][]): {
  output: string;
  failing: boolean;
} {
  const lines = [
    "source                           state        fails  last success              last error",
  ];
  for (const [s, h] of rows) {
    lines.push(
      [
        s.id.padEnd(32),
        h.state.padEnd(12),
        String(h.consecutiveFailures).padEnd(6),
        (h.lastSuccessAt ?? "never").padEnd(25),
        (h.lastError ?? "").slice(0, 80),
      ].join(" "),
    );
  }
  return {
    output: lines.join("\n"),
    failing: rows.some(([, h]) => h.state === "unreachable" || h.state === "stale"),
  };
}
