import { describe, expect, it } from "vitest";
import { RETRYABLE_ERRORS, httpViesClient, lookupVatNumber } from "../src/index.js";
import { FakeVies, errorReply, fixture, invalidReply, reply, validWithRef } from "./helpers.js";

const validNoRequester = () => reply(fixture("reply-valid-no-requester.json"));

describe("VIES without a requester (ADR-012 §2.2: Levyrail has no VAT number of its own)", () => {
  it("the request body carries no requester keys at all", async () => {
    const seen: string[] = [];
    const client = httpViesClient({
      fetchImpl: ((_url: string, init: RequestInit) => {
        seen.push(typeof init.body === "string" ? init.body : "");
        return Promise.resolve(new Response('{"valid":true}', { status: 200 }));
      }) as unknown as typeof fetch,
    });
    await client.check({ countryCode: "DE", vatNumber: "129274202" });
    expect(JSON.parse(seen[0] ?? "")).toEqual({ countryCode: "DE", vatNumber: "129274202" });
  });

  it("with a requester the body is what it was", async () => {
    const seen: string[] = [];
    const client = httpViesClient({
      fetchImpl: ((_url: string, init: RequestInit) => {
        seen.push(typeof init.body === "string" ? init.body : "");
        return Promise.resolve(new Response('{"valid":true}', { status: 200 }));
      }) as unknown as typeof fetch,
    });
    await client.check({
      countryCode: "DE",
      vatNumber: "129274202",
      requesterCountryCode: "PL",
      requesterVatNumber: "5260250995",
    });
    expect(seen[0]).toBe(
      '{"countryCode":"DE","vatNumber":"129274202","requesterMemberStateCode":"PL","requesterNumber":"5260250995"}',
    );
  });

  it("the type refuses half a requester (both or neither)", () => {
    const client = new FakeVies([validNoRequester()]);
    // @ts-expect-error a requester country without its number
    void client.check({ countryCode: "DE", vatNumber: "129274202", requesterCountryCode: "PL" });
    // @ts-expect-error a requester number without its country
    void client.check({
      countryCode: "DE",
      vatNumber: "129274202",
      requesterVatNumber: "5260250995",
    });
  });
});

describe("lookupVatNumber", () => {
  it("valid without a requester: valid, no consultation number; VIES is asked without one", async () => {
    const vies = new FakeVies([validNoRequester()]);
    expect(await lookupVatNumber(vies, "DE129274202")).toEqual({
      result: "valid",
      consultationNumber: null,
    });
    expect(vies.calls).toEqual([{ countryCode: "DE", vatNumber: "129274202" }]);
  });

  it("valid with a requester: the consultation number is kept, the requester is sent", async () => {
    const vies = new FakeVies([validWithRef("WAPIAAAAZ9")]);
    const answer = await lookupVatNumber(vies, "DE129274202", {
      prefix: "PL",
      national: "5260250995",
    });
    expect(answer).toEqual({ result: "valid", consultationNumber: "WAPIAAAAZ9" });
    expect(vies.calls[0]).toMatchObject({
      requesterCountryCode: "PL",
      requesterVatNumber: "5260250995",
    });
  });

  it("invalid", async () => {
    expect(await lookupVatNumber(new FakeVies([invalidReply()]), "DE129274202")).toEqual({
      result: "invalid",
      consultationNumber: null,
    });
  });

  it("separators people type are removed, a Greek number uses EL", async () => {
    const vies = new FakeVies([validNoRequester()]);
    await lookupVatNumber(vies, "de 129.274-202");
    await lookupVatNumber(vies, "EL123456789");
    expect(vies.calls.map((c) => [c.countryCode, c.vatNumber])).toEqual([
      ["DE", "129274202"],
      ["EL", "123456789"],
    ]);
  });

  it.each([
    ["a wrong national part", "DE12", "invalid_format"],
    ["no country prefix", "129274202", "invalid_format"],
    ["not a country", "ZZ123456", "invalid_format"],
    ["a Greek number with GR", "GR123456789", "invalid_format"],
    ["a real country outside the EU", "GB123456789", "not_supported"],
    ["Northern Ireland", "XI123456789", "not_supported"],
  ] as const)("%s: %s is %s and VIES is not asked", async (_what, number, result) => {
    const vies = new FakeVies([validNoRequester()]);
    expect(await lookupVatNumber(vies, number)).toEqual({ result, consultationNumber: null });
    expect(vies.calls).toEqual([]);
  });

  it("VIES rejecting the input is invalid_format, not invalid", async () => {
    const vies = new FakeVies([reply(fixture("reply-invalid-input.json"))]);
    expect((await lookupVatNumber(vies, "DE129274202")).result).toBe("invalid_format");
  });

  it.each([...RETRYABLE_ERRORS, "VAT_BLOCKED", "IP_BLOCKED", "SOMETHING_NEW"])(
    "the VIES error %s is unavailable, never valid or invalid",
    async (code) => {
      const answer = await lookupVatNumber(new FakeVies([errorReply(code)]), "DE129274202");
      expect(answer).toEqual({ result: "unavailable", consultationNumber: null });
    },
  );

  it("a network error, an HTTP 500, an HTML page and a requester rejection are unavailable", async () => {
    const cases = [
      new Error("ETIMEDOUT"),
      reply(fixture("reply-vow-err-1-http500.json"), 500),
      reply("<html>busy</html>", 503),
      reply(fixture("reply-requester-rejected.json")),
    ];
    for (const [i, c] of cases.entries()) {
      const answer = await lookupVatNumber(new FakeVies([c]), "DE129274202");
      expect(answer, `case ${i}`).toEqual({ result: "unavailable", consultationNumber: null });
    }
  });

  it("the answer holds no trader name or address (not stored, ADR-012 §2.3)", async () => {
    const answer = await lookupVatNumber(new FakeVies([validWithRef("REF1")]), "DE129274202");
    expect(Object.keys(answer).sort()).toEqual(["consultationNumber", "result"]);
    expect(JSON.stringify(answer)).not.toMatch(/ACME|MUSTERSTRASSE/);
  });
});
