// LEV-004a-2: response bodies bounded before parsing; status and headers always kept.
import { once } from "node:events";
import { type Server, createServer } from "node:http";
import {
  type AddressInfo,
  type Server as NetServer,
  createServer as createNetServer,
} from "node:net";
import { gzipSync } from "node:zlib";
import { afterAll, describe, expect, it } from "vitest";
import { ResponseTooLarge, UnexpectedStatus, boundedFetch } from "../src/index.js";

const MiB = 1024 * 1024;
/** A fake fetch answering one response built by make; counts calls. */
const fake = (make: () => Response) => {
  const calls = { n: 0 };
  const f = (() => {
    calls.n += 1;
    return Promise.resolve(make());
  }) as unknown as typeof fetch;
  return { f, calls };
};
const chunks = (count: number, size: number) => {
  let sent = 0;
  return new ReadableStream<Uint8Array>({
    pull(c) {
      if (sent === count) c.close();
      else {
        sent += 1;
        c.enqueue(new Uint8Array(size));
      }
    },
  });
};
const headers = (extra: Record<string, string> = {}) =>
  new Headers({ "request-id": "req_big", "content-type": "application/json", ...extra });

describe("boundedFetch", () => {
  it("a body within the limit passes unchanged, with status and headers", async () => {
    const { f } = fake(() => new Response('{"ok":true}', { status: 201, headers: headers() }));
    const res = await boundedFetch(4 * MiB, f)("http://x.invalid/");
    expect(res.status).toBe(201);
    expect(res.headers.get("request-id")).toBe("req_big");
    expect(await res.json()).toEqual({ ok: true });
  });

  it("a declared length over the limit keeps status and request id; the body is refused", async () => {
    let cancelled = false;
    const source = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    });
    const { f, calls } = fake(
      () =>
        new Response(source, {
          status: 200,
          headers: headers({ "content-length": String(5 * MiB) }),
        }),
    );
    const res = await boundedFetch(4 * MiB, f)("http://x.invalid/");
    expect(res.status).toBe(200);
    expect(res.headers.get("request-id")).toBe("req_big");
    await expect(res.text()).rejects.toBeInstanceOf(ResponseTooLarge);
    expect(cancelled).toBe(true);
    expect(calls.n).toBe(1);
  });

  it("a stream without a declared length is cut once it passes the limit", async () => {
    const { f } = fake(() => new Response(chunks(9, MiB), { status: 500, headers: headers() }));
    const res = await boundedFetch(4 * MiB, f)("http://x.invalid/");
    expect(res.status).toBe(500);
    expect(res.headers.get("request-id")).toBe("req_big");
    await expect(res.text()).rejects.toBeInstanceOf(ResponseTooLarge);
  });

  it("exactly the limit passes; a response without a body is returned as is", async () => {
    const { f } = fake(() => new Response(chunks(4, MiB), { headers: headers() }));
    expect(
      (await (await boundedFetch(4 * MiB, f)("http://x.invalid/")).arrayBuffer()).byteLength,
    ).toBe(4 * MiB);
    const { f: empty } = fake(() => new Response(null, { status: 204, headers: headers() }));
    expect((await boundedFetch(4 * MiB, empty)("http://x.invalid/")).status).toBe(204);
  });

  it("a declared oversized body whose cancellation fails or hangs still yields status and request id", async () => {
    for (const cancel of [
      () => Promise.reject(new Error("transport detail")),
      () => new Promise<void>(() => undefined), // never settles
    ]) {
      const source = new ReadableStream<Uint8Array>({ cancel });
      const { f, calls } = fake(
        () =>
          new Response(source, {
            status: 200,
            headers: headers({ "content-length": String(5 * MiB) }),
          }),
      );
      const res = await boundedFetch(4 * MiB, f)("http://x.invalid/");
      expect(res.status).toBe(200);
      expect(res.headers.get("request-id")).toBe("req_big");
      await expect(res.text()).rejects.toBeInstanceOf(ResponseTooLarge);
      expect(calls.n).toBe(1);
    }
  });

  it("a declared length of exactly the limit is accepted", async () => {
    const { f } = fake(
      () =>
        new Response(chunks(4, MiB), {
          headers: headers({ "content-length": String(4 * MiB) }),
        }),
    );
    const res = await boundedFetch(4 * MiB, f)("http://x.invalid/");
    expect((await res.arrayBuffer()).byteLength).toBe(4 * MiB);
  });
});

// Through the real network stack (undici + local servers), independent review at 3499534.
describe("boundedFetch over a real connection", () => {
  const servers: { close: () => void }[] = [];
  afterAll(() => {
    for (const s of servers) s.close();
  });
  const listen = async (srv: Server | NetServer) => {
    srv.listen(0, "127.0.0.1");
    await once(srv, "listening");
    servers.push(srv);
    return `http://127.0.0.1:${String((srv.address() as AddressInfo).port)}/`;
  };

  it("a final status outside 200–599 throws UnexpectedStatus with the status and request id", async () => {
    const url = await listen(
      createNetServer((sock) => {
        sock.once("data", () => {
          sock.end(
            "HTTP/1.1 600 Weird\r\nrequest-id: req_600\r\ncontent-length: 2\r\nconnection: close\r\n\r\nok",
          );
        });
      }),
    );
    const err = await boundedFetch()(url).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(UnexpectedStatus);
    expect(err).toMatchObject({ status: 600, requestId: "req_600" });
  });

  it("a gzip body is bounded by its decompressed size; the request id is kept", async () => {
    const bomb = gzipSync(Buffer.alloc(64 * MiB));
    const url = await listen(
      createServer((_req, res) => {
        res
          .writeHead(200, {
            "content-type": "application/json",
            "content-encoding": "gzip",
            "content-length": String(bomb.byteLength),
            "request-id": "req_gz",
          })
          .end(bomb);
      }),
    );
    const res = await boundedFetch(4 * MiB)(url);
    expect(res.status).toBe(200);
    expect(res.headers.get("request-id")).toBe("req_gz");
    await expect(res.arrayBuffer()).rejects.toBeInstanceOf(ResponseTooLarge);
  });
});
