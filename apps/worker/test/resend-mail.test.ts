// ADR-027 §2.5: what the Resend call tells `classifyDelivery`. The network is a function of the test.
import { classifyDelivery } from "@levyrail/notify";
import { expect, it } from "vitest";
import { RESEND_MAIL_ENDPOINT, resendMailSender } from "../src/resend-mail.js";

const mail = {
  to: "owner@a.example",
  subject: "Levyrail weekly report",
  text: "body",
  idempotencyKey: "6f1f0c9e-0000-4000-8000-000000000001",
};
const sender = (f: typeof fetch) =>
  resendMailSender({
    apiKey: "re_SECRET_KEY_123456",
    from: "Levyrail <login@mail.example.com>",
    fetch: f,
  });
const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  Promise.resolve(new Response(JSON.stringify(body), { status, headers }));

it("posts once to the fixed host with the key, the idempotency key and no redirect, and a 200 with an id is sent", async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const f = ((url: string, init: RequestInit) => {
    calls.push({ url, init });
    return json(200, { id: "49a3999c-0ce1-4ea6-ab68-afcd6dc2e794" });
  }) as unknown as typeof fetch;
  const attempt = await sender(f)(mail);
  expect(calls).toHaveLength(1);
  expect(calls[0]?.url).toBe(RESEND_MAIL_ENDPOINT);
  const headers = calls[0]?.init.headers as Record<string, string>;
  expect(headers["Authorization"]).toBe("Bearer re_SECRET_KEY_123456");
  expect(headers["Idempotency-Key"]).toBe(mail.idempotencyKey);
  expect(calls[0]?.init.redirect).toBe("error");
  expect(JSON.parse(calls[0]?.init.body as string)).toEqual({
    from: "Levyrail <login@mail.example.com>",
    to: ["owner@a.example"],
    subject: "Levyrail weekly report",
    text: "body",
  });
  expect(classifyDelivery(attempt)).toMatchObject({
    result: "sent",
    messageRef: "49a3999c-0ce1-4ea6-ab68-afcd6dc2e794",
  });
});

it("a name that does not resolve, a refused connection and a refused certificate never connected: retry", async () => {
  for (const code of ["ENOTFOUND", "ECONNREFUSED", "UNABLE_TO_VERIFY_LEAF_SIGNATURE"]) {
    const f = (() =>
      Promise.reject(
        new TypeError("fetch failed", { cause: Object.assign(new Error("x"), { code }) }),
      )) as unknown as typeof fetch;
    const a = await sender(f)(mail);
    expect(a).toEqual({ provider: "email", outcome: "network_error", stage: "connect" });
    expect(classifyDelivery(a).result).toBe("retry");
  }
});

it("a reset, a timeout and any other failure may have come after the provider took the mail: unknown", async () => {
  for (const cause of [
    Object.assign(new Error("x"), { code: "ECONNRESET" }),
    Object.assign(new Error("x"), { name: "TimeoutError" }),
    new Error("redirect"),
  ]) {
    const f = (() =>
      Promise.reject(new TypeError("fetch failed", { cause }))) as unknown as typeof fetch;
    const a = await sender(f)(mail);
    expect(a).toEqual({ provider: "email", outcome: "network_error", stage: "after_connect" });
    expect(classifyDelivery(a).result).toBe("unknown");
  }
});

it("of the TLS errors only a refused certificate never connected; one that can come after the request is unknown", async () => {
  const stage = async (code: string) => {
    const f = (() =>
      Promise.reject(
        new TypeError("fetch failed", { cause: Object.assign(new Error("x"), { code }) }),
      )) as unknown as typeof fetch;
    const a = await sender(f)(mail);
    return [(a as { stage?: string }).stage, classifyDelivery(a).result];
  };
  // F16-26: a broken record, an alert after a TLS 1.3 handshake, a renegotiation.
  for (const code of [
    "ERR_SSL_DECRYPTION_FAILED_OR_BAD_RECORD_MAC",
    "ERR_SSL_SSL/TLS_ALERT_INTERNAL_ERROR",
    "ERR_SSL_TLSV13_ALERT_CERTIFICATE_REQUIRED",
    "ERR_SSL_WRONG_VERSION_NUMBER",
    "ERR_TLS_RENEGOTIATION_DISABLED",
    "ERR_TLS_SESSION_ATTACK",
  ])
    expect(await stage(code), code).toEqual(["after_connect", "unknown"]);
  for (const code of [
    "ERR_TLS_CERT_ALTNAME_INVALID",
    "ERR_TLS_HANDSHAKE_TIMEOUT",
    "CERT_HAS_EXPIRED",
    "CERT_NOT_YET_VALID",
    "DEPTH_ZERO_SELF_SIGNED_CERT",
    "SELF_SIGNED_CERT_IN_CHAIN",
    "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
    "HOSTNAME_MISMATCH",
  ])
    expect(await stage(code), code).toEqual(["connect", "retry"]);
});

it("429 carries the wait; a 422 is a refusal; a 500 and an answer that is not JSON are unknown; the key is in no answer", async () => {
  const one = (r: Promise<Response>) => sender(() => r)(mail);
  const limited = await one(json(429, { name: "rate_limit_exceeded" }, { "retry-after": "7" }));
  expect(classifyDelivery(limited)).toMatchObject({ result: "retry", retryAfterSeconds: 7 });
  expect(classifyDelivery(await one(json(422, { name: "validation_error" }))).result).toBe(
    "failed",
  );
  expect(classifyDelivery(await one(json(500, null))).result).toBe("unknown");
  const html = await one(
    Promise.resolve(new Response("<html>bad gateway</html>", { status: 200 })),
  );
  expect(classifyDelivery(html).result).toBe("unknown");
  for (const a of [limited, html]) expect(JSON.stringify(a)).not.toContain("SECRET");
});

it("a 200 whose body is longer than 16 KiB is not read to the end and is unknown", async () => {
  let pulled = 0;
  const big = new ReadableStream<Uint8Array>({
    pull(c) {
      pulled += 1;
      c.enqueue(new Uint8Array(8192).fill(65));
    },
  });
  const a = await sender(() => Promise.resolve(new Response(big, { status: 200 })))(mail);
  expect(a).toMatchObject({ outcome: "response", status: 200, body: null });
  expect(classifyDelivery(a).result).toBe("unknown");
  expect(pulled).toBeLessThan(10);
});

it("the deadline reaches fetch as a signal, and a real timeout is unknown", async () => {
  const f = ((_u: string, init: RequestInit) =>
    new Promise((_res, rej) => {
      init.signal?.addEventListener("abort", () => {
        rej(new Error("aborted", { cause: init.signal?.reason }));
      });
    })) as unknown as typeof fetch;
  const a = await resendMailSender({
    apiKey: "re_SECRET_KEY_123456",
    from: "Levyrail <login@mail.example.com>",
    fetch: f,
    timeoutMs: 20,
  })(mail);
  expect(a).toEqual({ provider: "email", outcome: "network_error", stage: "after_connect" });
});
