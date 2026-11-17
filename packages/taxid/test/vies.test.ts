import { describe, expect, it } from "vitest";
import {
  RETRYABLE_ERRORS,
  VIES_CHECK_URL,
  httpViesClient,
  interpretViesReply,
} from "../src/index.js";
import { errorReply, fixture, invalidReply, reply, validWithRef } from "./helpers.js";

describe("interpretViesReply", () => {
  it("valid with consultation number, trader name and address", () => {
    expect(interpretViesReply(validWithRef("WAPIAAAAZ1"))).toMatchObject({
      outcome: "valid",
      consultationRef: "WAPIAAAAZ1",
      traderName: "ACME GMBH",
      traderAddress: "MUSTERSTRASSE 1\n80331 MUENCHEN",
    });
  });

  it("real reply without a requester: valid, no consultation number, '---' becomes null", () => {
    const r = interpretViesReply(reply(fixture("reply-valid-no-requester.json")));
    expect(r).toMatchObject({
      outcome: "valid",
      consultationRef: null,
      traderName: null,
      traderAddress: null,
    });
  });

  it("real reply for an invalid number", () => {
    expect(interpretViesReply(invalidReply())).toMatchObject({
      outcome: "invalid",
      consultationRef: null,
    });
  });

  it("keeps only the evidence fields of the raw reply", () => {
    const r = interpretViesReply(validWithRef("REF1"));
    expect(r.raw).toEqual({
      httpStatus: 200,
      countryCode: "DE",
      vatNumber: "129274202",
      requestDate: expect.stringMatching(/^2026-/) as unknown,
      valid: true,
      requestIdentifier: "REF1",
    });
    expect(JSON.stringify(r.raw)).not.toMatch(/ACME|MUSTERSTRASSE|trader/);
  });

  it.each([...RETRYABLE_ERRORS, "VAT_BLOCKED", "IP_BLOCKED", "SOMETHING_NEW"])(
    "error %s is unavailable (never valid or invalid)",
    (code) => {
      const r = interpretViesReply(errorReply(code));
      expect(r).toMatchObject({ outcome: "unavailable", reason: code });
      expect(r.raw).toEqual({ httpStatus: 200, errors: [code] });
    },
  );

  it("real HTTP 500 VOW-ERR-1 is unavailable", () => {
    expect(interpretViesReply(reply(fixture("reply-vow-err-1-http500.json"), 500))).toMatchObject({
      outcome: "unavailable",
      reason: "VOW-ERR-1",
    });
  });

  it("INVALID_INPUT and INVALID_REQUESTER_INFO are their own outcomes", () => {
    expect(interpretViesReply(reply(fixture("reply-invalid-input.json"))).outcome).toBe(
      "invalid_input",
    );
    expect(interpretViesReply(reply(fixture("reply-requester-rejected.json"))).outcome).toBe(
      "requester_rejected",
    );
  });

  it("an answer we cannot read is unavailable", () => {
    for (const bad of [
      reply("<html>Service Unavailable</html>", 503),
      reply(null),
      reply([]),
      reply({ valid: "yes" }),
      reply({ valid: true }, 502),
      reply({ actionSucceed: false }, 500),
    ]) {
      expect(interpretViesReply(bad).outcome).toBe("unavailable");
    }
  });
});

describe("httpViesClient", () => {
  const okFetch =
    (text: string, status = 200) =>
    (url: string | URL | Request, init?: RequestInit) => {
      seen.push({
        url: typeof url === "string" ? url : url instanceof URL ? url.href : url.url,
        init,
      });
      return Promise.resolve(new Response(text, { status }));
    };
  const seen: { url: string; init: RequestInit | undefined }[] = [];

  it("posts the official request body to the VIES endpoint", async () => {
    seen.length = 0;
    const client = httpViesClient({ fetchImpl: okFetch('{"valid":true}') });
    const out = await client.check({
      countryCode: "DE",
      vatNumber: "129274202",
      requesterCountryCode: "PL",
      requesterVatNumber: "5260250995",
    });
    expect(out).toEqual({ httpStatus: 200, body: { valid: true } });
    expect(seen[0]?.url).toBe(VIES_CHECK_URL);
    expect(seen[0]?.init?.method).toBe("POST");
    expect(JSON.parse(typeof seen[0]?.init?.body === "string" ? seen[0].init.body : "")).toEqual({
      countryCode: "DE",
      vatNumber: "129274202",
      requesterMemberStateCode: "PL",
      requesterNumber: "5260250995",
    });
  });

  it("returns the text of a non-JSON answer, with its HTTP status", async () => {
    const client = httpViesClient({ fetchImpl: okFetch("<html>busy</html>", 503) });
    const out = await client.check({
      countryCode: "DE",
      vatNumber: "1",
      requesterCountryCode: "PL",
      requesterVatNumber: "1",
    });
    expect(out).toEqual({ httpStatus: 503, body: "<html>busy</html>" });
  });
});
