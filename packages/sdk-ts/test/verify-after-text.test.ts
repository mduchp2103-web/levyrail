// ADR-033 §2.3–§2.5: the TS core says exactly what the Python core says. Both read the same cases.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  callIdFor,
  cleanName,
  earlierByOneSecond,
  gateMessage,
  idempotencyKey,
  line,
  phrase,
  safeCode,
  sinceString,
  traceIdFor,
  type Outcome,
} from "../src/verify-after/text.js";

interface Case {
  readonly name: string;
  readonly tool: string;
  readonly type: string;
  readonly outcome: Outcome;
  readonly line: string;
  readonly gate_message: string | null;
}
const shared = JSON.parse(
  readFileSync(
    new URL("../../../sdks/python/tests/data/verify-after-lines.json", import.meta.url),
    "utf8",
  ),
) as {
  cases: Case[];
  key_vectors: { run_id: string; call_id: string; attempt: number; since: string; key: string }[];
};

describe("the shared lines (the same strings as the Python core)", () => {
  it.each(shared.cases.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    expect(line(c.tool, c.type, c.outcome)).toBe(c.line);
    if (c.gate_message !== null) expect(gateMessage(c.tool, c.outcome)).toBe(c.gate_message);
  });

  it("gives the pinned idempotency keys", async () => {
    expect(shared.key_vectors.length).toBeGreaterThan(0);
    for (const v of shared.key_vectors)
      expect(await idempotencyKey(v.run_id, v.call_id, v.attempt, v.since)).toBe(v.key);
  });
});

describe("no customer content reaches a line", () => {
  it("names an unknown code only when it has the shape of one", () => {
    expect(phrase("brand_new")).toBe("the source did not confirm it (`brand_new`)");
    expect(phrase("Launch notes")).toBe("the source did not confirm it");
    expect(phrase("__proto__")).toBe("the source did not confirm it");
    expect(phrase("toString")).toBe("the source did not confirm it");
    expect(phrase(null)).toBe("the source did not confirm it");
    expect(safeCode("a".repeat(65))).toBeNull();
  });

  it("does not take a phrase from the object prototype", () => {
    const o: Outcome = { state: "UNVERIFIABLE", code: "constructor" };
    expect(line("t", "x.y", o)).toContain("did not confirm it (`constructor`)");
  });

  it("keeps a name printable, on one line, without backticks, at most 128 characters", () => {
    expect(cleanName("a`b\nc")).toBe("a?b?c");
    expect(cleanName("é😀")).toBe("??");
    expect(cleanName("x".repeat(200))).toHaveLength(128);
  });

  it("never echoes a verification id that is not an id", () => {
    const o: Outcome = { state: "VERIFIED", verification_id: "see https://x.y/z" };
    expect(line("t", "x.y", o)).toBe("[levyrail] VERIFIED x.y (verification unknown).");
  });
});

describe("since, attempts and ids", () => {
  it("writes since in UTC with three fraction digits, floored", () => {
    expect(sinceString(Date.parse("2026-12-23T12:00:00.000Z") + 0.9, 60_000)).toBe(
      "2026-12-23T11:59:00.000Z",
    );
    expect(earlierByOneSecond("2026-12-23T11:59:00.123Z")).toBe("2026-12-23T11:58:59.123Z");
  });

  it("keeps a framework's call id only when it is printable ASCII", () => {
    expect(callIdFor("call_1")).toBe("call_1");
    expect(callIdFor("")).toMatch(/^[0-9a-f-]{36}$/);
    expect(callIdFor("x".repeat(256))).toMatch(/^[0-9a-f-]{36}$/);
    expect(callIdFor(7)).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("keeps a trace id only when it is W3C (not all zero)", () => {
    expect(traceIdFor("a".repeat(32))).toBe("a".repeat(32));
    expect(traceIdFor("0".repeat(32))).toBeNull();
    expect(traceIdFor("A".repeat(32))).toBeNull();
  });

  it("changes the key with each part", async () => {
    const base = await idempotencyKey("r", "c", 1, "2026-12-23T11:59:00.000Z");
    expect(await idempotencyKey("r", "c", 2, "2026-12-23T11:59:00.000Z")).not.toBe(base);
    expect(await idempotencyKey("r", "c", 1, "2026-12-23T11:58:59.000Z")).not.toBe(base);
    expect(base).toMatch(/^lr-va-[0-9a-f]{64}$/);
  });
});

describe("parity edges (the Python core gives the same)", () => {
  it("phrases a MISMATCH's failed whenever it is set, even when it is not text", () => {
    const o = { state: "MISMATCH", failed: 1, code: "title" } as unknown as Outcome;
    expect(line("t", "x.y", o)).toContain(": the source did not confirm it. ");
  });

  it("cuts a name at 128 code points, not UTF-16 units", () => {
    expect(cleanName("😀".repeat(130))).toBe("?".repeat(128));
  });

  it("refuses a trailing newline in a code, a call id and a trace id", () => {
    expect(safeCode("title\n")).toBeNull();
    expect(callIdFor("call\n")).toMatch(/^[0-9a-f-]{36}$/);
    expect(traceIdFor(`${"a".repeat(32)}\n`)).toBeNull();
  });

  it("names no status out of range or not whole, and no reason from the prototype", () => {
    for (const status of [99, 600, 404.5, Number.NaN])
      expect(
        line("t", "x.y", { state: "NOT_CHECKED", reason: "rejected", status, code: "x" }),
      ).toContain("Levyrail refused the check. ");
    const o = { state: "NOT_CHECKED", reason: "hasOwnProperty" } as unknown as Outcome;
    expect(line("t", "x.y", o)).toContain(": the outcome is not confirmed. ");
  });

  it("moves since back only from the form sinceString writes", () => {
    for (const bad of [
      "2026-12-23T11:59:00Z",
      "2026-02-30T00:00:00.000Z",
      "2026-12-23T11:59:00.123",
    ])
      expect(() => earlierByOneSecond(bad)).toThrow(RangeError);
  });
});
