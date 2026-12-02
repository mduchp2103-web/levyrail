// The Resend sender (ADR-005 §2.7): what leaves, where it goes, and what a failure may say.
// No network: `fetch` is injected. Two-tenant data: N/A (the sender sees one message and no
// tenant; who may ask for a link is the route's matter, tested in magic-link.test.ts).
import { describe, expect, it } from "vitest";
import {
  EmailSendError,
  RESEND_ENDPOINT,
  RESEND_TIMEOUT_MS,
  resendEmailSender,
} from "../../src/auth/resend-sender.js";

const KEY = "re_test_key_do_not_leak_0123456789";
const FROM = "Levyrail <login@mail.example.com>";
const message = {
  to: "ada@example.org",
  subject: "Your Levyrail sign-in link",
  text: "Open this link\n\nhttps://app.example.com/auth/callback#token=secret-token-canary",
};

interface Call {
  readonly url: string;
  readonly init: RequestInit;
}
function recorder(answer: () => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetchStub: typeof fetch = (input, init) => {
    calls.push({ url: input instanceof Request ? input.url : input.toString(), init: init ?? {} });
    return Promise.resolve().then(answer);
  };
  return { calls, fetchStub };
}
const ok = () => new Response(JSON.stringify({ id: "4ef9a417" }), { status: 200 });

async function failure(run: Promise<void>): Promise<EmailSendError> {
  try {
    await run;
  } catch (e) {
    expect(e).toBeInstanceOf(EmailSendError);
    return e as EmailSendError;
  }
  throw new Error("the send did not fail");
}
/** Nothing of the request may be readable from the error, by any of the usual ways. */
function expectNoLeak(e: EmailSendError): void {
  const seen = [e.message, e.stack ?? "", String(e), JSON.stringify(e), String(e.cause)].join("\n");
  for (const secret of [KEY, message.to, "secret-token-canary", "mail.example.com"])
    expect(seen).not.toContain(secret);
  expect(e.cause).toBeUndefined();
}

describe("resendEmailSender", () => {
  it("posts one JSON message to api.resend.com with the key as a bearer token", async () => {
    const { calls, fetchStub } = recorder(ok);
    await resendEmailSender({ apiKey: KEY, from: FROM, fetch: fetchStub }).send(message);
    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(RESEND_ENDPOINT).toBe("https://api.resend.com/emails");
    expect(call?.url).toBe(RESEND_ENDPOINT);
    expect(call?.init.method).toBe("POST");
    expect(call?.init.headers).toEqual({
      Authorization: `Bearer ${KEY}`,
      "Content-Type": "application/json",
    });
    expect(JSON.parse(call?.init.body as string)).toEqual({
      from: FROM,
      to: [message.to],
      subject: message.subject,
      text: message.text,
    });
  });

  it("refuses a redirect and bounds the call with a timeout", async () => {
    const { calls, fetchStub } = recorder(ok);
    await resendEmailSender({ apiKey: KEY, from: FROM, fetch: fetchStub }).send(message);
    expect(calls[0]?.init.redirect).toBe("error");
    expect(calls[0]?.init.signal).toBeInstanceOf(AbortSignal);
  });

  it("a provider that never answers ends at the timeout, as a failure", async () => {
    const calls: number[] = [];
    const hanging: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        calls.push(1);
        init?.signal?.addEventListener("abort", () => {
          reject(init.signal?.reason as Error);
        });
      });
    const sender = resendEmailSender({ apiKey: KEY, from: FROM, fetch: hanging, timeoutMs: 20 });
    const e = await failure(sender.send(message));
    expect(e.message).toBe("resend: no answer (network, timeout or redirect)");
    expectNoLeak(e);
    expect(calls).toHaveLength(1);
  });

  it("every answer that is not 2xx is a failure that names the status only", async () => {
    for (const status of [400, 401, 403, 422, 429, 500, 503]) {
      // The provider's body repeats the recipient and the key: none of it may come out.
      const body = JSON.stringify({ message: `cannot send to ${message.to} with ${KEY}` });
      const { calls, fetchStub } = recorder(() => new Response(body, { status }));
      const sender = resendEmailSender({ apiKey: KEY, from: FROM, fetch: fetchStub });
      const e = await failure(sender.send(message));
      expect(e.message).toBe(`resend: answered ${String(status)}`);
      expectNoLeak(e);
      expect(calls).toHaveLength(1);
    }
  });

  it("is never sent again after a network error, even when a second call would succeed (hard rule 5)", async () => {
    let n = 0;
    const flaky: typeof fetch = () => {
      n += 1;
      // A second call would succeed: a sender that retried would resolve.
      return n === 1
        ? Promise.reject(new TypeError(`fetch failed for ${KEY}`))
        : Promise.resolve(ok());
    };
    const e = await failure(
      resendEmailSender({ apiKey: KEY, from: FROM, fetch: flaky }).send(message),
    );
    expectNoLeak(e);
    expect(n).toBe(1);
  });

  it("a fetch that throws synchronously is the same failure, not an escaping error", async () => {
    const throwing: typeof fetch = () => {
      throw new Error(`bad header ${KEY}`);
    };
    const e = await failure(
      resendEmailSender({ apiKey: KEY, from: FROM, fetch: throwing }).send(message),
    );
    expectNoLeak(e);
  });

  it("the provider's body is never read and is cancelled, on success and on failure", async () => {
    for (const status of [200, 500]) {
      let cancelled = false;
      let pulls = 0;
      const body = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            pulls += 1;
            controller.enqueue(new TextEncoder().encode(`{"to":"${message.to}"}`));
          },
          cancel() {
            cancelled = true;
          },
        },
        { highWaterMark: 0 }, // nothing is pulled until somebody reads
      );
      const { fetchStub } = recorder(() => new Response(body, { status }));
      const sent = resendEmailSender({ apiKey: KEY, from: FROM, fetch: fetchStub }).send(message);
      if (status === 200) await sent;
      else await failure(sent);
      expect([status, cancelled, pulls]).toEqual([status, true, 0]);
    }
  });

  it("the default timeout is 5 s", () => {
    expect(RESEND_TIMEOUT_MS).toBe(5_000);
  });

  it("a body that cannot be cancelled does not turn a sent message into a failure", async () => {
    const res = new Response("{}", { status: 200 });
    await res.text(); // the body is used up: cancel() on it rejects in some runtimes
    const { fetchStub } = recorder(() => res);
    await expect(
      resendEmailSender({ apiKey: KEY, from: FROM, fetch: fetchStub }).send(message),
    ).resolves.toBeUndefined();
  });
});
