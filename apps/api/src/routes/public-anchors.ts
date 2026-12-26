// `GET /public/anchors`, `/public/anchors/{period}`, `/public/anchors/{period}.tst` and `.root`
// (docs/api-spec-v1.md §6.6e, ADR-035 §6.1): the days' Merkle roots with their chain records and
// timestamp. No credential: no header or cookie is read, and nothing here is tenant data (only
// what is already public on chain or in a receipt: no leaf, salt, path, batch or tenant id).
// The gate and the per-IP limit of `/public/*` (app.ts) run before it. The days come from an
// injected reader (the real one calls `public_anchor_periods(before, limit)`, ADR-035 §6.1), so
// the routes hold no SQL. A row that does not meet the contract is a defect to see, never a wrong
// body to serve. Every refusal of a path is the one generic 404; the path is read as it was
// asked (percent-escapes are not decoded), so `/public/anchors/%32026-12-24` is not a day.
import { problem } from "@levyrail/contracts";
import {
  PublicAnchorPeriod,
  PublicAnchorsQuery,
  PublicAnchorsResponse,
} from "@levyrail/contracts/api";
import type { Context, Hono } from "hono";
import type { Env } from "../auth.js";
import type { ApiDeps } from "../deps.js";
import { problemResponse, sendProblem } from "../problems.js";
import { notFound } from "./actions.js";

/** One chain's record of a day, as the database function returns it (jsonb of `anchor_records`). */
export interface PublicAnchorChain {
  readonly chain: string;
  readonly tx: string | null;
  readonly status: "pending" | "anchored" | "unknown";
  readonly block: string | null;
  readonly block_time: string | null;
}
/** The day's RFC 3161 timestamp (ADR-035 §3.4), as stored. */
export interface PublicAnchorStamp {
  readonly status: "pending" | "stamped" | "failed";
  readonly gen_time: string | null;
  readonly tsa: string | null;
  readonly token_sha256: string | null;
}
/** One row of `public_anchor_periods`: the columns, as the function returns them. */
export interface PublicAnchorRow {
  readonly period: string;
  readonly tree_size: number;
  readonly root: Uint8Array;
  readonly chains: readonly PublicAnchorChain[];
  readonly stamp: PublicAnchorStamp | null;
  /** The stored token's DER, for the `.tst` file only; the list never serves it. */
  readonly token: Uint8Array | null;
}
/**
 * The days strictly before `before` (every day when null), newest first, at most `limit` (1 to 100).
 * A day no chain has a record of is never listed.
 */
export interface PublicAnchorsReader {
  /**
   * `withToken` is false for the list and the day's JSON and `.root`: the token (up to 16 KiB a
   * day) is read only for a `.tst` file, so the reader may leave it null otherwise.
   * `before` is always a date PostgreSQL knows (year 0001 to 9999).
   */
  days(
    before: string | null,
    limit: number,
    withToken: boolean,
  ): Promise<readonly PublicAnchorRow[]>;
}

const PUBLIC_CACHE = { "Cache-Control": "public, max-age=300" } as const;
const NO_STORE = { "Cache-Control": "no-store" } as const;
const DEFAULT_LIMIT = 25;
const PATH = /^\/public\/anchors\/([0-9]{4}-[0-9]{2}-[0-9]{2})(\.tst|\.root)?$/;

/** The generic 404, never cached (a day that has no batch yet has one later). */
const refused = (): Response => {
  const r = notFound();
  r.headers.set("Cache-Control", NO_STORE["Cache-Control"]);
  return r;
};

const DATE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
/** A day of the calendar that PostgreSQL's `date` takes: year 0001 to 9999. */
const knownDate = (d: string): boolean => {
  const t = Date.parse(`${d}T00:00:00Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === d && !d.startsWith("0000");
};
/** The day after `period`, or null when `period` is no known day or the next one is out of range. */
function nextDay(period: string): string | null {
  if (!knownDate(period)) return null;
  const next = new Date(Date.parse(`${period}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  return DATE.test(next) ? next : null;
}

/** RFC 3339 UTC with milliseconds, as every time of a receipt (ADR-018 §2). */
const time = (v: string | null): string | null => (v === null ? null : new Date(v).toISOString());

/** A row as the contract has it, as `anchorEntries` shapes a receipt's days (packages/db anchor). */
function shape(r: PublicAnchorRow): unknown {
  return {
    period: r.period,
    tree_size: r.tree_size,
    root: Buffer.from(r.root).toString("hex"),
    chains: r.chains.map((c) => ({ ...c, block_time: time(c.block_time) })),
    ...(r.stamp === null ? {} : { timestamp: { ...r.stamp, gen_time: time(r.stamp.gen_time) } }),
  };
}

export function registerPublicAnchorsRoutes(app: Hono<Env>, deps: ApiDeps): void {
  const reader = deps.publicAnchors;
  // Not wired: not mounted, so no empty list is served that would look complete.
  if (reader === undefined) return;

  const failed = (what: string, e: unknown): Response => {
    // The class only: the driver's message names the query and its parameters.
    deps.logger?.error(`public anchors: ${what} (${e instanceof Error ? e.name : "?"})`);
    return sendProblem(problem("internal"), NO_STORE);
  };

  app.get("/public/anchors", async (c: Context<Env>) => {
    const params = new URL(c.req.url).searchParams;
    const keys = [...params.keys()];
    // A parameter given twice is not one of the forms the spec names.
    if (new Set(keys).size !== keys.length)
      return problemResponse(c, "validation_failed", { detail: "a query parameter is repeated" });
    const query = PublicAnchorsQuery.safeParse(Object.fromEntries(params));
    // The contract takes year 0000; PostgreSQL's `date` does not, and no day is that old.
    if (!query.success || (query.data.before !== undefined && !knownDate(query.data.before)))
      return problemResponse(c, "validation_failed", { detail: "invalid query parameter" });
    const limit = query.data.limit === undefined ? DEFAULT_LIMIT : Number(query.data.limit);
    let rows: readonly PublicAnchorRow[];
    try {
      rows = await reader.days(query.data.before ?? null, limit, false);
    } catch (e) {
      return failed("the read failed", e);
    }
    try {
      const body = PublicAnchorsResponse.safeParse({ periods: rows.map(shape) });
      if (!body.success) return failed("a row does not meet the contract", new Error("contract"));
      return c.json(body.data, 200, PUBLIC_CACHE);
    } catch (e) {
      return failed("a row could not be shaped", e);
    }
  });

  // One handler for the three day paths: the date and the suffix are read from the path as asked,
  // so a path that is not exactly `{period}`, `{period}.tst` or `{period}.root` is the generic 404.
  const day = async (c: Context<Env>): Promise<Response> => {
    const m = PATH.exec(new URL(c.req.url).pathname);
    const period = m?.[1];
    const next = period === undefined ? null : nextDay(period);
    if (m === null || period === undefined || next === null) return refused();
    let row: PublicAnchorRow | undefined;
    try {
      // One day is (period + 1 day, 1), served only when the row is the day asked: a gap never
      // serves the day before it.
      row = (await reader.days(next, 1, m[2] === ".tst")).find((r) => r.period === period);
    } catch (e) {
      return failed("the read failed", e);
    }
    if (row === undefined) return refused();
    const file = (bytes: Uint8Array, ext: string): Response =>
      new Response(Buffer.from(bytes), {
        status: 200,
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Disposition": `attachment; filename="${period}.${ext}"`,
          "X-Content-Type-Options": "nosniff",
          ...PUBLIC_CACHE,
        },
      });
    try {
      // Whatever form is asked, a row that does not meet the contract is never served.
      const day = PublicAnchorPeriod.safeParse(shape(row));
      if (!day.success) return failed("a row does not meet the contract", new Error("contract"));
      if (m[2] === ".root") return file(row.root, "root");
      if (m[2] === ".tst") {
        // A token exactly when the day is stamped (ADR-035 §3.4): else a defect to see.
        if ((row.token !== null) !== (row.stamp?.status === "stamped"))
          return failed("a row does not meet the contract", new Error("contract"));
        return row.token === null ? refused() : file(row.token, "tst");
      }
      return c.json(day.data, 200, PUBLIC_CACHE);
    } catch (e) {
      return failed("a row could not be shaped", e);
    }
  };
  // The three documented paths, as the OpenAPI document names them, then every other path below
  // `/public/anchors/`, and any other method on these paths: a 404 (`no-store`), never a 405 and never
  // a call to the reader.
  app.get("/public/anchors/:period", day);
  app.get("/public/anchors/:period.tst", day);
  app.get("/public/anchors/:period.root", day);
  app.all("/public/anchors/*", () => refused());
}
