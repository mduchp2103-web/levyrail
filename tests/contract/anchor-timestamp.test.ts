// ADR-035 §3.4 and §6.1 (docs/api-spec-v1.md §6.6e): the day's timestamp on `anchors[]`, and the
// public roots of `GET /public/anchors`. All `implemented` since PR 6 of ADR-035 §10 (the routes).
import {
  AnchorTimestamp,
  PublicAnchorPeriod,
  PublicAnchorsQuery,
  PublicAnchorsResponse,
  ReceiptAnchor,
} from "@levyrail/contracts/api";
import { describe, expect, it } from "vitest";
import { loadDoc } from "./doc.js";

const ok = (schema: { safeParse(v: unknown): { success: boolean } }, v: unknown): boolean =>
  schema.safeParse(v).success;

const H = (c: string) => c.repeat(64);
const BASE = "eip155:8453";
const SOLANA = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const anchoredBase = {
  chain: BASE,
  tx: `0x${H("a")}`,
  status: "anchored",
  block: "24681012",
  block_time: "2026-12-17T00:16:04.000Z",
};
const pendingSolana = { chain: SOLANA, tx: null, status: "pending", block: null, block_time: null };
const stamped = {
  status: "stamped",
  gen_time: "2026-12-17T00:16:31.000Z",
  tsa: "CN=Example TSA 01,O=Example,C=EU",
  token_sha256: H("7"),
};
const notYet = (status: string) => ({ status, gen_time: null, tsa: null, token_sha256: null });
const anchor = (over: Record<string, unknown> = {}) => ({
  schema: "levyrail.receipt_anchor.v1",
  receipt_version: 2,
  kid: "lr-202612-1a2b3c4d",
  period: "2026-12-16",
  tree_size: 16,
  leaf_index: 5,
  salt: H("1"),
  path: [H("2"), H("3"), H("4"), H("5")],
  root: H("6"),
  chains: [anchoredBase, pendingSolana],
  ...over,
});
const day = (period: string, over: Record<string, unknown> = {}) => ({
  period,
  tree_size: 16,
  root: H("6"),
  chains: [anchoredBase],
  timestamp: stamped,
  ...over,
});

describe("the day's timestamp (ADR-035 §3.4)", () => {
  it("takes the three states, with the three values set exactly when stamped", () => {
    expect(ok(AnchorTimestamp, stamped)).toBe(true);
    expect(ok(AnchorTimestamp, notYet("pending"))).toBe(true);
    expect(ok(AnchorTimestamp, notYet("failed"))).toBe(true);
    expect(ok(AnchorTimestamp, { ...stamped, status: "pending" })).toBe(false);
    expect(ok(AnchorTimestamp, { ...notYet("stamped") })).toBe(false);
    expect(ok(AnchorTimestamp, { ...stamped, token_sha256: null })).toBe(false);
    for (const status of ["unknown", "rejected", "valid", "qualified"])
      expect(ok(AnchorTimestamp, notYet(status))).toBe(false);
  });

  it("keeps the authority's name printable ASCII and at most 256 characters", () => {
    expect(ok(AnchorTimestamp, { ...stamped, tsa: "CN=Z\\C3\\BCrich TSA" })).toBe(true);
    expect(ok(AnchorTimestamp, { ...stamped, tsa: "CN=Zürich TSA" })).toBe(false);
    expect(ok(AnchorTimestamp, { ...stamped, tsa: "CN=a\nb" })).toBe(false);
    expect(ok(AnchorTimestamp, { ...stamped, tsa: "" })).toBe(false);
    expect(ok(AnchorTimestamp, { ...stamped, tsa: "x".repeat(256) })).toBe(true);
    expect(ok(AnchorTimestamp, { ...stamped, tsa: "x".repeat(257) })).toBe(false);
  });

  it("spells gen_time as every receipt time, and the hash as 64 lower-case hex", () => {
    expect(ok(AnchorTimestamp, { ...stamped, gen_time: "2026-12-17T00:16:31Z" })).toBe(false);
    expect(ok(AnchorTimestamp, { ...stamped, gen_time: "2026-12-17T01:16:31.000+01:00" })).toBe(
      false,
    );
    expect(ok(AnchorTimestamp, { ...stamped, token_sha256: H("A") })).toBe(false);
    expect(ok(AnchorTimestamp, { ...stamped, extra: 1 })).toBe(false);
  });

  it("is optional on an anchors[] entry, and checked when present", () => {
    expect(ok(ReceiptAnchor, anchor())).toBe(true);
    expect(ok(ReceiptAnchor, anchor({ timestamp: stamped }))).toBe(true);
    expect(ok(ReceiptAnchor, anchor({ timestamp: notYet("pending") }))).toBe(true);
    expect(ok(ReceiptAnchor, anchor({ timestamp: { ...stamped, gen_time: null } }))).toBe(false);
    expect(ok(ReceiptAnchor, anchor({ timestamp: null }))).toBe(false);
  });
});

const responses404 = (op: Record<string, unknown> | undefined): string =>
  (op?.responses as Record<string, { description?: string }> | undefined)?.["404"]?.description ??
  "";

describe("the public roots (ADR-035 §6.1)", () => {
  it("carry a day's public parts and nothing of a leaf", () => {
    expect(ok(PublicAnchorPeriod, day("2026-12-16"))).toBe(true);
    const off: Record<string, unknown> = day("2026-12-16");
    delete off.timestamp;
    expect(ok(PublicAnchorPeriod, off)).toBe(true);
    for (const leak of [{ salt: H("1") }, { path: [H("2")] }, { leaf_index: 0 }, { org_id: "x" }])
      expect(ok(PublicAnchorPeriod, day("2026-12-16", leak))).toBe(false);
  });

  it("hold a day to the rules of anchors[]", () => {
    expect(ok(PublicAnchorPeriod, day("2026-02-30"))).toBe(false);
    expect(ok(PublicAnchorPeriod, day("2026-12-16", { tree_size: 24 }))).toBe(false);
    expect(ok(PublicAnchorPeriod, day("2026-12-16", { tree_size: 8 }))).toBe(false);
    expect(ok(PublicAnchorPeriod, day("2026-12-16", { chains: [] }))).toBe(false);
    expect(
      ok(PublicAnchorPeriod, day("2026-12-16", { chains: [pendingSolana, anchoredBase] })),
    ).toBe(false);
    const sepolia = { ...pendingSolana, chain: "eip155:84532" };
    expect(ok(PublicAnchorPeriod, day("2026-12-16", { chains: [anchoredBase, sepolia] }))).toBe(
      false,
    );
  });

  it("list days newest first, each once, at most 100", () => {
    const list = (periods: unknown[]) => ({ periods });
    expect(ok(PublicAnchorsResponse, list([]))).toBe(true);
    expect(ok(PublicAnchorsResponse, list([day("2026-12-17"), day("2026-12-16")]))).toBe(true);
    expect(ok(PublicAnchorsResponse, list([day("2026-12-16"), day("2026-12-17")]))).toBe(false);
    expect(ok(PublicAnchorsResponse, list([day("2026-12-16"), day("2026-12-16")]))).toBe(false);
    const many = Array.from({ length: 101 }, (_, i) =>
      day(new Date(Date.UTC(2027, 0, 1) - i * 86_400_000).toISOString().slice(0, 10)),
    );
    expect(ok(PublicAnchorsResponse, list(many.slice(0, 100)))).toBe(true);
    expect(ok(PublicAnchorsResponse, list(many))).toBe(false);
  });

  it("take before as a real date and limit from 1 to 100, nothing else", () => {
    expect(ok(PublicAnchorsQuery, {})).toBe(true);
    expect(ok(PublicAnchorsQuery, { before: "2026-12-24", limit: "100" })).toBe(true);
    for (const q of [
      { before: "2026-02-30" },
      { before: "2026-12-24T00:00:00Z" },
      { limit: "0" },
      { limit: "101" },
      { limit: "01" },
      { cursor: "x" },
    ])
      expect(ok(PublicAnchorsQuery, q)).toBe(false);
  });

  it("are four implemented operations with no credential, the period exactly a date", () => {
    const doc = loadDoc();
    const at = (p: string) => doc.paths[p]?.get as Record<string, unknown> | undefined;
    const ids = {
      "/public/anchors": "listPublicAnchors",
      "/public/anchors/{period}": "getPublicAnchor",
      "/public/anchors/{period}.tst": "getPublicAnchorTimestampToken",
      "/public/anchors/{period}.root": "getPublicAnchorRoot",
    };
    for (const [path, id] of Object.entries(ids)) {
      const op = at(path);
      expect(op?.operationId).toBe(id);
      expect(op?.["x-levyrail-status"]).toBe("implemented");
      expect(op?.security).toEqual([]);
      const period = (op?.parameters as { name: string; schema: { pattern?: string } }[]).find(
        (x) => x.name === "period",
      );
      if (path !== "/public/anchors")
        expect(period?.schema.pattern).toBe("^[0-9]{4}-[0-9]{2}-[0-9]{2}$");
    }
    for (const suffix of ["tst", "root"]) {
      const ok200 = (
        at(`/public/anchors/{period}.${suffix}`)?.responses as Record<
          string,
          { headers?: Record<string, { schema: { const?: string } }> }
        >
      )["200"];
      expect(ok200?.headers?.["Content-Type"]?.schema.const).toBe("application/octet-stream");
      expect(ok200?.headers?.["X-Content-Type-Options"]?.schema.const).toBe("nosniff");
      const disposition = ok200?.headers?.["Content-Disposition"]?.schema as { pattern?: string };
      const name = new RegExp(disposition.pattern ?? "^$");
      expect(name.test(`attachment; filename="2026-12-24.${suffix}"`)).toBe(true);
      expect(name.test(`attachment; filename="2026-12-24.tst.root"`)).toBe(false);
    }
    // every answer is public for five minutes, and every 404 says when (review finding 1)
    for (const path of Object.keys(ids)) {
      const responses = at(path)?.responses as Record<
        string,
        { description?: string; headers?: Record<string, { schema: { const?: string } }> }
      >;
      expect(responses["200"]?.headers?.["Cache-Control"]?.schema.const).toBe(
        "public, max-age=300",
      );
      const missing = responses["404"]?.description ?? "";
      if (path !== "/public/anchors") expect(missing).toMatch(/a day with no batch/);
      expect(missing).not.toContain("()");
    }
    expect(responses404(at("/public/anchors/{period}.tst"))).toMatch(/until the day is stamped/);
    const limit = (at("/public/anchors")?.parameters as { name: string; schema: unknown }[]).find(
      (x) => x.name === "limit",
    );
    expect(limit?.schema).toEqual({ type: "integer", minimum: 1, maximum: 100, default: 25 });
  });
});
