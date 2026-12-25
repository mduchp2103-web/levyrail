// Attack file for the evidence pack download (ADR-034 §4.1). The bytes
// must come back exactly as the API sent them or not at all: a 200 that is not a whole ZIP, a
// redirect, a proxy page, a body that never ends, a lying Content-Length, a file on an error
// status, and the key must go nowhere but to the API. Two tenants.
import { type Server, createServer } from "node:net";
import { afterAll, describe, expect, it } from "vitest";
import {
  LevyrailError,
  LevyrailNetworkError,
  createClient,
  getPublicEvidencePack,
} from "../src/index.js";

const KEY_A = "lr_test_abcd1234_" + "A".repeat(43);
const KEY_B = "lr_test_efgh5678_" + "B".repeat(43);
const ID = "01900000-0000-7000-8000-000000000000";
const PUBLIC_ID = "AbCdEfGhIjKlMnOpQrSt_w";
const MIB = 1024 * 1024;
const BYTES = Uint8Array.from([
  0x50, 0x4b, 3, 4, 0xff, 0xfe, 0, 0x80, 0xef, 0xbb, 0xbf, 0x0d, 0x0a,
]);

interface Seen {
  url: string;
  init: RequestInit | undefined;
}
function client(reply: () => Response | Promise<Response>, key = KEY_A) {
  const seen: Seen[] = [];
  const options = {
    baseUrl: "https://api.example.test",
    sleep: () => Promise.resolve(),
    maxRetries: 0,
    fetch: ((url, init) => {
      seen.push({ url: url as string, init });
      return Promise.resolve(reply());
    }) as typeof fetch,
  };
  return { seen, options, c: createClient({ ...options, apiKey: key }) };
}
const zip = (body: BodyInit | null, headers: Record<string, string> = {}, status = 200) =>
  new Response(body, { status, headers: { "Content-Type": "application/zip", ...headers } });

/** What an answer on the wire is, byte for byte: `Response` never shows a lying framing. */
const servers: Server[] = [];
afterAll(() => {
  for (const s of servers) s.close();
});
async function serve(answer: Uint8Array | string): Promise<{ url: string; asked: () => number }> {
  let asked = 0;
  const server = createServer((socket) => {
    socket.once("data", () => {
      asked += 1;
      socket.end(Buffer.concat([Buffer.from(answer)]));
    });
    socket.on("error", () => undefined);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return {
    url: `http://127.0.0.1:${String((address as { port: number }).port)}`,
    asked: () => asked,
  };
}

async function outcome(run: () => Promise<Uint8Array>) {
  try {
    return { ok: true as const, bytes: await run() };
  } catch (e) {
    return { ok: false as const, error: e };
  }
}

describe("a download that is not a whole pack is an error, never bytes", () => {
  const BAD_TYPES = [
    "text/html",
    "application/json",
    "application/octet-stream",
    "application/x-zip-compressed",
    "application/zipx",
    "application/zip-evil",
    "text/zip",
    "",
  ];
  it.each(BAD_TYPES)("200 with Content-Type %j", async (type) => {
    const { c } = client(
      () =>
        new Response(BYTES, { status: 200, headers: type === "" ? {} : { "Content-Type": type } }),
    );
    const r = await outcome(() => c.actions.evidencePack(ID));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBeInstanceOf(LevyrailError);
    if (!r.ok) expect((r.error as LevyrailError).code).toBe("invalid_response");
  });

  it.each([
    "application/zip",
    "Application/ZIP",
    "application/zip; charset=binary",
    " application/zip ",
  ])("a Content-Type of %j is a ZIP, and its bytes are untouched", async (type) => {
    const { c } = client(
      () => new Response(BYTES, { status: 200, headers: { "Content-Type": type } }),
    );
    const r = await outcome(() => c.actions.evidencePack(ID));
    expect(r.ok && [...r.bytes]).toEqual([...BYTES]);
  });

  it("a 200 with no body, 203 and 206 (a part of a file) are errors", async () => {
    for (const [body, status] of [
      [null, 200],
      [new Uint8Array(0), 200],
      [BYTES, 203],
      [BYTES, 206],
      [BYTES, 204],
    ] as const) {
      const { c } = client(() => zip(status === 204 ? null : body, {}, status));
      const r = await outcome(() => c.actions.evidencePack(ID));
      expect(r.ok, `status ${status}`).toBe(false);
      if (!r.ok)
        expect((r.error as LevyrailError).code, `status ${status}`).toBe("invalid_response");
    }
  });

  it("a ZIP-typed body on an error status is never returned as a pack", async () => {
    for (const status of [400, 401, 403, 404, 409, 429, 500, 502, 503]) {
      const { c, seen } = client(() => zip(BYTES, {}, status));
      const r = await outcome(() => c.actions.evidencePack(ID));
      expect(r.ok, `status ${status}`).toBe(false);
      if (!r.ok) expect(r.error).toBeInstanceOf(LevyrailError);
      if (!r.ok) expect((r.error as LevyrailError).status, `status ${status}`).toBe(status);
      expect(seen).toHaveLength(1);
    }
  });

  it("a redirect is refused: the target is never fetched, so it never gets the key", async () => {
    for (const status of [301, 302, 303, 307, 308]) {
      const { c, seen } = client(
        () =>
          new Response(null, {
            status,
            headers: { Location: "https://evil.example.test/pack.zip" },
          }),
      );
      const r = await outcome(() => c.actions.evidencePack(ID));
      expect(r.ok, `status ${status}`).toBe(false);
      if (!r.ok) expect((r.error as LevyrailError).code).toBe("unexpected_redirect");
      expect(seen).toHaveLength(1);
      expect(seen[0]?.init?.redirect).toBe("manual");
    }
  });
});

describe("size: the limit is 25 MiB, declared or not, and the rest is never read", () => {
  it("exactly 25 MiB is a pack; one byte more is an error", async () => {
    const exact = new Uint8Array(25 * MIB).fill(0x41);
    const over = new Uint8Array(25 * MIB + 1).fill(0x41);
    const a = await outcome(() => client(() => zip(exact)).c.actions.evidencePack(ID));
    expect(a.ok && a.bytes.byteLength).toBe(25 * MIB);
    const b = await outcome(() => client(() => zip(over)).c.actions.evidencePack(ID));
    expect(b.ok).toBe(false);
    if (!b.ok) expect((b.error as LevyrailError).code).toBe("invalid_response");
  });

  it("a Content-Length over the limit is refused though the body sent is small", async () => {
    const { c } = client(() => zip(BYTES, { "Content-Length": String(25 * MIB + 1) }));
    const r = await outcome(() => c.actions.evidencePack(ID));
    expect(r.ok).toBe(false);
    if (!r.ok) expect((r.error as LevyrailError).code).toBe("invalid_response");
  });

  it("a body that never ends is cut at the limit, not buffered whole", async () => {
    let pulled = 0;
    const chunk = new Uint8Array(MIB).fill(1);
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        if (pulled > 200) {
          controller.error(new Error("read far past the limit"));
          return;
        }
        controller.enqueue(chunk);
      },
    });
    const { c } = client(() => zip(stream));
    const r = await outcome(() => c.actions.evidencePack(ID));
    expect(r.ok).toBe(false);
    if (!r.ok) expect((r.error as LevyrailError).code).toBe("invalid_response");
    expect(pulled).toBeLessThanOrEqual(30);
  });

  it("a Content-Length that says small and a body that is big is still cut", async () => {
    const big = new Uint8Array(26 * MIB).fill(2);
    const { c } = client(() => zip(big, { "Content-Length": "10" }));
    const r = await outcome(() => c.actions.evidencePack(ID));
    expect(r.ok).toBe(false);
  });

  it("a Content-Length that is no number gives the whole body or an error, never a part", async () => {
    // today the runtime builds the response and the SDK returns the body; not pinned
    for (const len of ["abc", "-1", "NaN", "", "0x10"]) {
      const { c } = client(() => zip(BYTES, { "Content-Length": len }));
      const r = await outcome(() => c.actions.evidencePack(ID));
      if (r.ok) expect([...r.bytes], `length ${len}`).toEqual([...BYTES]);
      else expect(r.error, `length ${len}`).toBeInstanceOf(Error);
    }
  });
});

describe("a broken stream is a network error, never partial bytes", () => {
  it("an error after the first chunk", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(BYTES);
        controller.error(new Error("reset"));
      },
    });
    const { c, seen } = client(() => zip(stream));
    const r = await outcome(() => c.actions.evidencePack(ID));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBeInstanceOf(LevyrailNetworkError);
    expect(seen).toHaveLength(1);
  });
});

describe("the answer on the wire: a framing that lies is a network error, never bytes", () => {
  const head = "HTTP/1.1 200 OK\r\nContent-Type: application/zip\r\nConnection: close\r\n";
  const GOOD = Buffer.from(BYTES);
  const n = String(BYTES.length);
  const chunked = (size: string) =>
    Buffer.concat([Buffer.from(`${size}\r\n`), GOOD, Buffer.from("\r\n0\r\n\r\n")]);
  const wire = (rest: string, body: Buffer) => Buffer.concat([Buffer.from(head + rest), body]);
  const TE = "Transfer-Encoding: chunked\r\n\r\n";

  it.each([
    ["one byte short", wire(`Content-Length: ${n}\r\n\r\n`, GOOD.subarray(0, -1))],
    ["a plus sign", wire(`Content-Length: +${n}\r\n\r\n`, GOOD)],
    ["a minus sign", wire("Content-Length: -1\r\n\r\n", GOOD)],
    ["two lengths", wire(`Content-Length: ${n}\r\nContent-Length: 99\r\n\r\n`, GOOD)],
    ["a chunk size that is no number", wire(TE, chunked("zz"))],
    ["no last chunk", wire(TE + `${BYTES.length.toString(16)}\r\n`, GOOD)],
    [
      "a length and chunked, no chunks",
      wire(`Transfer-Encoding: chunked\r\nContent-Length: ${n}\r\n\r\n`, GOOD),
    ],
  ])("%s", async (_name, answer) => {
    const { url, asked } = await serve(answer);
    const c = createClient({ apiKey: KEY_A, baseUrl: url, maxRetries: 0 });
    const r = await outcome(() => c.actions.evidencePack(ID));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBeInstanceOf(LevyrailNetworkError);
    expect(asked()).toBe(1);
  });

  it.each([
    ["a length", wire(`Content-Length: ${n}\r\n\r\n`, GOOD)],
    ["chunks", wire(TE, chunked(BYTES.length.toString(16)))],
  ])(
    "the control of the cases above: a whole body with %s is the bytes, untouched",
    async (_name, answer) => {
      const { url } = await serve(answer);
      const c = createClient({ apiKey: KEY_A, baseUrl: url, maxRetries: 0 });
      expect([...(await c.actions.evidencePack(ID))]).toEqual([...BYTES]);
    },
  );

  // (a coding that the runtime decodes itself, such as gzip, fails on this body, which is not gzip:
  // that is a network error from the runtime and not this rule; these are codings no runtime decodes; zstd is left out as a newer Node decodes it too)
  it.each(["x-made-up", "unknown-coding", "identity, gzip"])(
    "an answer marked as encoded (%s) on the wire is refused, after one request",
    async (coding) => {
      const { url, asked } = await serve(
        wire(`Content-Encoding: ${coding}\r\nContent-Length: ${n}\r\n\r\n`, GOOD),
      );
      const c = createClient({ apiKey: KEY_A, baseUrl: url, maxRetries: 0 });
      const r = await outcome(() => c.actions.evidencePack(ID));
      expect(r.ok).toBe(false);
      if (!r.ok) expect((r.error as LevyrailError).code).toBe("invalid_response");
      expect(asked()).toBe(1);
    },
  );

  it("identity is the bytes untouched", async () => {
    const { url } = await serve(
      wire(`Content-Encoding: identity\r\nContent-Length: ${n}\r\n\r\n`, GOOD),
    );
    const c = createClient({ apiKey: KEY_A, baseUrl: url, maxRetries: 0 });
    expect([...(await c.actions.evidencePack(ID))]).toEqual([...BYTES]);
  });

  it("a cut answer then a whole one gives exactly the second body", async () => {
    const whole = wire(`Content-Length: ${n}\r\n\r\n`, GOOD);
    const cut = whole.subarray(0, -3);
    let served = 0;
    const server = createServer((socket) => {
      socket.once("data", () => {
        socket.end(served === 0 ? cut : whole);
        served += 1;
      });
      socket.on("error", () => undefined);
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const c = createClient({
      apiKey: KEY_A,
      baseUrl: `http://127.0.0.1:${String(port)}`,
      maxRetries: 1,
      sleep: () => Promise.resolve(),
    });
    expect([...(await c.actions.evidencePack(ID))]).toEqual([...BYTES]);
    expect(served).toBe(2);
  });

  it("a real redirect to another host is refused, and that host is never asked", async () => {
    const target = await serve(wire(`Content-Length: ${n}\r\n\r\n`, GOOD));
    const first = await serve(
      `HTTP/1.1 302 Found\r\nLocation: ${target.url}/x\r\nContent-Length: 0\r\n\r\n`,
    );
    const c = createClient({ apiKey: KEY_A, baseUrl: first.url, maxRetries: 0 });
    const r = await outcome(() => c.actions.evidencePack(ID));
    expect(r.ok).toBe(false);
    if (!r.ok) expect((r.error as LevyrailError).code).toBe("unexpected_redirect");
    expect([first.asked(), target.asked()]).toEqual([1, 0]);
  });
});

describe("who is asked, and with what", () => {
  it("each client sends only its own key; the public pack sends none and omits credentials", async () => {
    const a = client(() => zip(BYTES), KEY_A);
    const b = client(() => zip(BYTES), KEY_B);
    await a.c.actions.evidencePack(ID);
    await b.c.getVerificationEvidencePack(ID);
    const pub = await getPublicEvidencePack(PUBLIC_ID, a.options);
    expect([...pub]).toEqual([...BYTES]);
    const auth = (s: Seen | undefined) =>
      (s?.init?.headers as Record<string, string>).Authorization;
    expect(auth(a.seen[0])).toBe(`Bearer ${KEY_A}`);
    expect(auth(b.seen[0])).toBe(`Bearer ${KEY_B}`);
    expect(auth(a.seen[1])).toBeUndefined();
    expect(JSON.stringify(a.seen[1]?.init)).not.toContain(KEY_A);
    expect(a.seen[1]?.init?.credentials).toBe("omit");
  });

  it("an id that is not what the route takes is refused before anything is sent", async () => {
    const { c, seen, options } = client(() => zip(BYTES));
    for (const id of [
      "",
      "../x",
      `${ID}/..`,
      `${ID}?x=1`,
      `${ID}%2f`,
      " " + ID,
      ID + "\n",
      "a".repeat(5000),
    ])
      expect((await outcome(() => c.actions.evidencePack(id))).ok, JSON.stringify(id)).toBe(false);
    for (const id of [
      "",
      "x",
      PUBLIC_ID + "=",
      PUBLIC_ID + "/",
      "../" + PUBLIC_ID,
      PUBLIC_ID.slice(1),
      PUBLIC_ID + "A",
    ])
      expect((await outcome(() => getPublicEvidencePack(id, options))).ok, JSON.stringify(id)).toBe(
        false,
      );
    expect(seen).toHaveLength(0);
  });
});
