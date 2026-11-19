import { describe, it } from "vitest";
import { createQuote } from "../src/index.js";
import { deps, freshDb, request } from "./harness.js";

/** Reports latency; V2.1 target p95 < 50 ms. Informational: it never fails the build. */
describe("createQuote latency (hot rule-pack cache, PGlite)", () => {
  it("1,000 quotes", { timeout: 600_000 }, async () => {
    const { db, org } = await freshDb();
    const d = await deps(db);
    await createQuote(d, org, request());
    const ms: number[] = [];
    for (let i = 0; i < 1000; i++) {
      const t = performance.now();
      const r = await createQuote(d, org, request());
      ms.push(performance.now() - t);
      if (r.status !== "calculated") throw new Error(r.status);
    }
    ms.sort((a, b) => a - b);
    const p = (q: number) =>
      (ms[Math.min(ms.length - 1, Math.floor(q * ms.length))] ?? 0).toFixed(1);
    console.log(`createQuote x1000: p50 ${p(0.5)} ms, p95 ${p(0.95)} ms, p99 ${p(0.99)} ms`);
  });
});
