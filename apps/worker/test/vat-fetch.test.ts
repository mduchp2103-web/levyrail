// The bounded reader of the VIES call and the back-off of its retry (ADR-012 §2.4).
import { lookupVatNumber } from "@levyrail/taxid";
import { describe, expect, it } from "vitest";
import { VIES_MAX_BYTES, cappedFetch, viesClient, viesRetryDelayMs } from "../src/vat.js";

const MIN = 60_000;

describe("cappedFetch", () => {
  it("never follows a redirect and passes the rest of the request on", async () => {
    let seen: RequestInit | undefined;
    const f = cappedFetch(100, (_u, init) => {
      seen = init;
      return Promise.resolve(new Response("{}", { status: 200 }));
    });
    const res = await f("https://vies.example/x", { method: "POST", body: "b" });
    expect(seen).toMatchObject({ method: "POST", body: "b", redirect: "error" });
    expect(await res.text()).toBe("{}");
  });

  it("refuses a reply longer than the cap", async () => {
    const f = cappedFetch(10, () => Promise.resolve(new Response("x".repeat(11))));
    await expect(f("https://vies.example/x")).rejects.toThrow("too large");
    const ok = cappedFetch(10, () => Promise.resolve(new Response("x".repeat(10))));
    expect(await (await ok("https://vies.example/x")).text()).toBe("x".repeat(10));
  });

  it("a too long VIES reply is unavailable, never valid", async () => {
    const big = JSON.stringify({ valid: true, pad: "x".repeat(VIES_MAX_BYTES) });
    const client = viesClient(() => Promise.resolve(new Response(big)));
    expect(await lookupVatNumber(client, "DE123456789")).toEqual({
      result: "unavailable",
      consultationNumber: null,
    });
  });
});

describe("viesRetryDelayMs", () => {
  it("doubles from 15 minutes and stops at 6 hours", () => {
    expect([0, 1, 2, 3, 4, 5, 50].map((a) => viesRetryDelayMs(a) / MIN)).toEqual([
      15, 30, 60, 120, 240, 360, 360,
    ]);
  });
});
