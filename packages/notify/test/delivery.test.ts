import { describe, expect, it } from "vitest";
import { classifyDelivery, type DeliveryAttempt } from "../src/index.js";

const tg = (status: number, body: unknown, extra: object = {}): DeliveryAttempt => ({
  provider: "telegram",
  outcome: "response",
  status,
  body,
  ...extra,
});
const sl = (status: number, body: unknown, extra: object = {}): DeliveryAttempt => ({
  provider: "slack",
  outcome: "response",
  status,
  body,
  ...extra,
});

describe("classifyDelivery: the network", () => {
  it.each(["telegram", "slack"] as const)("%s: never connected is a retry", (provider) => {
    expect(classifyDelivery({ provider, outcome: "network_error", stage: "connect" }).result).toBe(
      "retry",
    );
  });
  it.each(["telegram", "slack"] as const)(
    "%s: a timeout or a cut answer is unknown, never a retry (rule 5)",
    (provider) => {
      const v = classifyDelivery({ provider, outcome: "network_error", stage: "after_connect" });
      expect(v).toEqual({ result: "unknown", reason: "no_answer" });
    },
  );
});

describe("classifyDelivery: Telegram", () => {
  it("200 with ok:false is unknown, never failed or retried (rule 5)", () => {
    for (const body of [{ ok: false }, { ok: false, description: "x" }])
      expect(classifyDelivery(tg(200, body)).result).toBe("unknown");
  });
  it("sent, with the message id for the later edit", () => {
    expect(classifyDelivery(tg(200, { ok: true, result: { message_id: 42 } }))).toEqual({
      result: "sent",
      reason: "ok",
      messageRef: "42",
    });
  });
  it("429 is a retry and carries retry_after", () => {
    expect(classifyDelivery(tg(429, { ok: false }, { retryAfterSeconds: 3.2 }))).toEqual({
      result: "retry",
      reason: "rate_limited",
      retryAfterSeconds: 4,
    });
    expect(classifyDelivery(tg(429, null, { retryAfterSeconds: -1 })).retryAfterSeconds).toBe(
      undefined,
    );
  });
  it("a refusal (blocked bot, chat not found, bad token) is failed", () => {
    for (const status of [400, 401, 403, 404])
      expect(classifyDelivery(tg(status, { ok: false, description: "x" })).result).toBe("failed");
  });
  it("a server error, or 200 without a readable message id, is unknown", () => {
    for (const status of [500, 502, 503, 504])
      expect(classifyDelivery(tg(status, null)).result).toBe("unknown");
    for (const body of [
      null,
      "x",
      {},
      { ok: true },
      { ok: true, result: {} },
      { ok: true, result: { message_id: "1" } },
    ])
      expect(classifyDelivery(tg(200, body)).result).toBe("unknown");
    expect(classifyDelivery(tg(400, "<html>")).result).toBe("unknown");
  });
});

describe("classifyDelivery: Slack", () => {
  it("sent, with the ts for the later edit", () => {
    expect(classifyDelivery(sl(200, { ok: true, ts: "1700000000.000200", channel: "D1" }))).toEqual(
      { result: "sent", reason: "ok", messageRef: "1700000000.000200" },
    );
  });
  it("ratelimited is a retry (the header wins nothing: the code or 429 both retry)", () => {
    expect(classifyDelivery(sl(429, null, { retryAfterSeconds: 30 }))).toEqual({
      result: "retry",
      reason: "rate_limited",
      retryAfterSeconds: 30,
    });
    expect(classifyDelivery(sl(200, { ok: false, error: "ratelimited" })).result).toBe("retry");
  });
  it("a refusal is failed", () => {
    for (const error of [
      "channel_not_found",
      "invalid_auth",
      "token_revoked",
      "is_archived",
      "weird",
    ])
      expect(classifyDelivery(sl(200, { ok: false, error })).result).toBe("failed");
    expect(classifyDelivery(sl(403, null)).result).toBe("failed");
  });
  it("Slack's own failures, 5xx and unreadable answers are unknown", () => {
    for (const error of ["internal_error", "fatal_error", "service_unavailable", "request_timeout"])
      expect(classifyDelivery(sl(200, { ok: false, error })).result).toBe("unknown");
    expect(classifyDelivery(sl(503, null)).result).toBe("unknown");
    for (const body of [null, {}, { ok: true }, { ok: true, ts: 5 }, { ok: true, ts: "x" }])
      expect(classifyDelivery(sl(200, body)).result).toBe("unknown");
    expect(classifyDelivery(sl(302, null)).result).toBe("unknown");
  });
});

describe("classifyDelivery: e-mail (ADR-027 §2.5, AC-D10)", () => {
  const mail = (status: number, body: unknown, extra: object = {}): DeliveryAttempt => ({
    provider: "email",
    outcome: "response",
    status,
    body,
    ...extra,
  });
  it("never connected is a retry; a timeout or a cut answer is unknown (rule 5)", () => {
    expect(
      classifyDelivery({ provider: "email", outcome: "network_error", stage: "connect" }).result,
    ).toBe("retry");
    expect(
      classifyDelivery({ provider: "email", outcome: "network_error", stage: "after_connect" }),
    ).toEqual({ result: "unknown", reason: "no_answer" });
  });
  it("a 2xx with the provider's message id is sent, and the id is kept as it is", () => {
    expect(classifyDelivery(mail(200, { id: "49a3999c-0ce1-4ea6-ab68-afcd6dc2e794" }))).toEqual({
      result: "sent",
      reason: "ok",
      messageRef: "49a3999c-0ce1-4ea6-ab68-afcd6dc2e794",
    });
    expect(classifyDelivery(mail(202, { id: "x".repeat(64) })).result).toBe("sent");
  });
  it("a 2xx without a usable id is unknown: an id of 65 characters, with a space, empty or missing", () => {
    for (const id of ["x".repeat(65), "a b", "", undefined, 7, null, "é"])
      expect(classifyDelivery(mail(200, { id })).result).toBe("unknown");
    for (const body of [null, "ok", [], 42])
      expect(classifyDelivery(mail(200, body)).result).toBe("unknown");
  });
  it("429 is a retry and carries the provider's wait", () => {
    expect(
      classifyDelivery(mail(429, { name: "rate_limit_exceeded" }, { retryAfterSeconds: 2 })),
    ).toEqual({
      result: "retry",
      reason: "rate_limited",
      retryAfterSeconds: 2,
    });
  });
  it("another 4xx is a refusal (failed); a 5xx and anything else is unknown", () => {
    for (const s of [400, 401, 403, 404, 422])
      expect(classifyDelivery(mail(s, { name: "validation_error" }))).toEqual({
        result: "failed",
        reason: "refused",
      });
    for (const s of [500, 502, 503, 504])
      expect(classifyDelivery(mail(s, null)).result).toBe("unknown");
    // 408 and 409 say nothing about the message (a timeout; a request with this key was done).
    for (const s of [408, 409])
      expect(classifyDelivery(mail(s, { name: "x" })).result).toBe("unknown");
    for (const s of [100, 301, 302, 399])
      expect(classifyDelivery(mail(s, { id: "abc" })).result).toBe("unknown");
  });
  it("a wait of more than a day is cut to a day: the queue refuses a longer one", () => {
    expect(
      classifyDelivery(mail(429, null, { retryAfterSeconds: 10 ** 9 })).retryAfterSeconds,
    ).toBe(86_400);
  });
});
