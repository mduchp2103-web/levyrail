// Which failures of a send prove that no connection was made (ADR-027 §2.5, F2 spec §5): only those
// may be tried again (hard rule 5). The mail and the Telegram sender hold one rule.
import { classifyDelivery } from "@levyrail/notify";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { expect, it } from "vitest";
import { telegramSender } from "../src/chat-send.js";
import { resendMailSender } from "../src/resend-mail.js";

const mail = { to: "o@a.example", subject: "s", text: "t", idempotencyKey: "k" };
const senders = {
  mail: (f: typeof fetch) =>
    resendMailSender({ apiKey: "re_x", from: "l@m.example", fetch: f })(mail),
  telegram: (f: typeof fetch) =>
    telegramSender("1:x", { fetch: f })("7001", { text: "t" } as never),
};
const failure = (code: string, syscall?: string) =>
  Object.assign(new Error("x"), { code, ...(syscall === undefined ? {} : { syscall }) });
/** Node's own error when a name has several addresses: the first one's code, and no system call. */
const all = (...errors: Error[]) =>
  Object.assign(new AggregateError(errors), {
    code: (errors[0] as { code?: string } | undefined)?.code,
  });

const never: [string, Error][] = [
  ["no route to the host", failure("EHOSTUNREACH", "connect")],
  ["no route to the network", failure("ENETUNREACH", "connect")],
  ["the system gave the connection up", failure("ETIMEDOUT", "connect")],
  ["fetch gave the connection up", failure("UND_ERR_CONNECT_TIMEOUT")],
  [
    "no address of the name answered",
    all(failure("ETIMEDOUT", "connect"), failure("ENETUNREACH", "connect")),
  ],
  ["the certificate is refused", failure("CERT_HAS_EXPIRED")],
];
const maybe: [string, Error][] = [
  ["the route went away after the connection", failure("EHOSTUNREACH", "read")],
  ["the network went away while writing", failure("ENETUNREACH", "write")],
  ["an open connection timed out", failure("ETIMEDOUT", "read")],
  [
    "one of several failed later",
    all(failure("ENETUNREACH", "connect"), failure("ECONNRESET", "read")),
  ],
  ["several failures without one inside", all()],
];

for (const [name, send] of Object.entries(senders)) {
  const run = (cause: Error) =>
    send(() => Promise.reject(new TypeError("fetch failed", { cause })));
  it.each(never)(`${name}: %s: nothing was sent, try again`, async (_what, cause) => {
    const a = await run(cause);
    expect(a).toMatchObject({ outcome: "network_error", stage: "connect" });
    expect(classifyDelivery(a).result).toBe("retry");
  });
  it.each(maybe)(`${name}: %s: unknown, never sent again`, async (_what, cause) => {
    const a = await run(cause);
    expect(a).toMatchObject({ outcome: "network_error", stage: "after_connect" });
    expect(classifyDelivery(a).result).toBe("unknown");
  });
  it(`${name}: a real port that nobody listens on`, async () => {
    const s = createServer();
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
    const { port } = s.address() as AddressInfo;
    await new Promise((r) => s.close(r));
    const a = await send(((_: string, init: RequestInit) =>
      fetch(`http://127.0.0.1:${String(port)}/`, init)) as unknown as typeof fetch);
    expect(a).toMatchObject({ outcome: "network_error", stage: "connect" });
  });
  it(`${name}: the provider reads the request, then the connection breaks: unknown`, async () => {
    let got = "";
    const s = createServer((c) => {
      c.on("error", () => undefined);
      c.once("data", (d: Buffer) => {
        got = d.toString();
        c.resetAndDestroy();
      });
    });
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
    const { port } = s.address() as AddressInfo;
    try {
      const a = await send(((_: string, init: RequestInit) =>
        fetch(`http://127.0.0.1:${String(port)}/`, init)) as unknown as typeof fetch);
      expect(got).toMatch(/^POST /);
      expect(a).toMatchObject({ outcome: "network_error", stage: "after_connect" });
      expect(classifyDelivery(a).result).toBe("unknown");
    } finally {
      s.close();
    }
  });
}
