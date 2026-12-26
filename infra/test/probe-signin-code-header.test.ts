// levyrail-probe, issue #2235 (ADR-005b §8): the count of refused sign-in codes in the last hour is one
// more source read from the `Levyrail-Signin-Code-Wrong-1h` header of GET /ready, and the rule
// `signin_code_wrong_1h` breaches above 100 an hour. A header that is missing or not a whole number is
// unusable and breaches too (fail closed), like the 5xx count. The API is a fake `fetch`; no tenant
// data is read (two-tenant data: N/A).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { OBSERVABLE, evaluate, observe, parseRules } from "../alerts/probe.js";

const rules = parseRules(
  readFileSync(resolve(import.meta.dirname, "../alerts/rules.json"), "utf8"),
);
const rule = rules.find((r) => r.id === "signin_code_wrong_1h");

const api = (header: string | null) =>
  ((url: URL | string) => {
    const path = new URL(String(url)).pathname;
    if (path === "/health") return Promise.resolve(Response.json({ status: "ok" }));
    const headers: Record<string, string> = { "Levyrail-Errors-5m": "0" };
    if (header !== null) headers["Levyrail-Signin-Code-Wrong-1h"] = header;
    return Promise.resolve(
      Response.json({ status: "ready", worker: { heartbeat_age_ms: 10 } }, { headers }),
    );
  }) as typeof fetch;
const seen = async (header: string | null) =>
  observe(new URL("https://api.example"), { fetch: api(header), timeoutMs: 1_000 });

describe("the sign-in code rule", () => {
  it("is enabled, on an observable source, a warning, at most 100", () => {
    expect(rule?.enabled).toBe(true);
    expect(rule?.severity).toBe("warning");
    expect(rule?.op).toBe("at_most");
    expect(rule?.threshold).toBe(100);
    expect(OBSERVABLE as readonly string[]).toContain(rule?.source);
  });

  it("reads the header: 100 passes, 101 breaches", async () => {
    expect((await seen("100"))["api.counters.signin_code_wrong_1h"]).toBe(100);
    const at = async (n: string) =>
      evaluate(rules, await seen(n)).filter((b) => b.id === "signin_code_wrong_1h");
    expect(await at("0")).toEqual([]);
    expect(await at("100")).toEqual([]);
    expect((await at("101")).length).toBe(1);
  });

  it("a missing, signed or non-numeric header is unusable and breaches (fail closed)", async () => {
    for (const h of [null, "-1", "1.5", "abc", "", "1e3", "7 8"]) {
      const o = await seen(h);
      expect(o["api.counters.signin_code_wrong_1h"], String(h)).toBeNull();
      expect(
        evaluate(rules, o).some((b) => b.id === "signin_code_wrong_1h"),
        String(h),
      ).toBe(true);
    }
  });
});
