// The evidence pack download (docs/api-spec-v1.md §6.6i, ADR-034 §4.1): the bytes as the API sent
// them, never decoded or parsed; anything that is not a pack is an error, never bytes. Two tenants.
import { describe, expect, it } from "vitest";
import {
  LevyrailError,
  LevyrailNetworkError,
  createClient,
  getPublicEvidencePack,
} from "../src/index.js";

const KEY = "lr_test_abcd1234_" + "A".repeat(43);
const KEY_B = "lr_test_efgh5678_" + "B".repeat(43);
const ID = "01900000-0000-7000-8000-000000000000";
const PUBLIC_ID = "AbCdEfGhIjKlMnOpQrSt_w";
const MIB = 1024 * 1024;
/** Not valid UTF-8, so a text round trip would change it. */
const BYTES = Uint8Array.from([0x50, 0x4b, 3, 4, 0xff, 0xfe, 0, 0x80, 0xef, 0xbb, 0xbf]);
const zip = (
  body: Uint8Array<ArrayBuffer> | null = BYTES,
  status = 200,
  headers: Record<string, string> = { "Content-Type": "application/zip" },
) => new Response(body, { status, headers });
const problem = (status: number, code: string, retryable = false) =>
  new Response(JSON.stringify({ title: code, status, code, retryable }), {
    status,
    headers: { "Content-Type": "application/problem+json" },
  });

function setup(replies: (Response | Error)[]) {
  const seen: { url: string; init: RequestInit | undefined }[] = [];
  const options = {
    baseUrl: "https://api.example.test",
    sleep: () => Promise.resolve(),
    fetch: ((url, init) => {
      seen.push({ url: url as string, init });
      const next = replies.shift() ?? new Error("no reply left");
      return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
    }) as typeof fetch,
  };
  const client = createClient({ ...options, apiKey: KEY });
  /** The three downloads, by name. */
  const get = {
    action: () => client.actions.evidencePack(ID),
    verification: () => client.getVerificationEvidencePack(ID),
    public: () => getPublicEvidencePack(PUBLIC_ID, options),
  };
  return { get, seen, options };
}
const header = (init: RequestInit | undefined, name: string) =>
  (init?.headers as Record<string, string>)[name];
const KINDS = ["action", "verification", "public"] as const;

describe.each(KINDS)("the %s pack", (kind) => {
  it("is the bytes of the answer, unchanged", async () => {
    const { get, seen } = setup([zip()]);
    const pack = await get[kind]();
    expect(pack).toBeInstanceOf(Uint8Array);
    expect([...pack]).toEqual([...BYTES]);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.init?.method).toBe("GET");
    expect(header(seen[0]?.init, "Accept")).toBe("application/zip, application/problem+json");
  });

  it("over 1 MiB is read whole", async () => {
    const big = new Uint8Array(3 * MIB).fill(7);
    const { get } = setup([zip(big)]);
    expect((await get[kind]()).byteLength).toBe(3 * MIB);
  });

  it.each([
    ["JSON", new Response("{}", { headers: { "Content-Type": "application/json" } })],
    ["no content type", zip(BYTES, 200, {})],
    ["another type that starts the same", zip(BYTES, 200, { "Content-Type": "application/zipx" })],
    ["an empty body", zip(new Uint8Array(0))],
    ["no body", zip(null)],
    ["a part of the file", zip(BYTES, 206)],
  ])("%s is an error, never a pack", async (_name, reply) => {
    const e = await setup([reply])
      .get[kind]()
      .catch((x: unknown) => x);
    expect(e).toBeInstanceOf(LevyrailError);
    expect(e).toMatchObject({ code: "invalid_response", retryable: false, outcomeUnknown: false });
  });

  it("over 25 MiB is not read, declared or not", async () => {
    let pulled = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull: (c) => {
        pulled += 1;
        c.enqueue(new Uint8Array(MIB));
      },
    });
    const type = { "Content-Type": "application/zip" };
    for (const reply of [
      new Response(endless, { headers: type }),
      zip(BYTES, 200, { ...type, "Content-Length": String(25 * MIB + 1) }),
    ])
      await expect(setup([reply]).get[kind]()).rejects.toMatchObject({ code: "invalid_response" });
    expect(pulled).toBeLessThanOrEqual(28);
  });

  it("a problem is the API's error, and is not sent again", async () => {
    for (const [status, code] of [
      [404, "not_found"],
      [413, "pack_too_large"],
    ] as const) {
      const { get, seen } = setup([problem(status, code)]);
      await expect(get[kind]()).rejects.toMatchObject({ status, code });
      expect(seen).toHaveLength(1);
    }
  });

  it("is a read: a lost answer is asked for again, and never leaves an outcome unknown", async () => {
    const { get, seen } = setup([new Error("reset"), zip()]);
    expect([...(await get[kind]())]).toEqual([...BYTES]);
    expect(seen).toHaveLength(2);
    const e = await setup([])
      .get[kind]()
      .catch((x: unknown) => x);
    expect(e).toBeInstanceOf(LevyrailNetworkError);
    expect(e).toMatchObject({ outcomeUnknown: false });
  });
});

it("the largest pack the API builds, 25 MiB, is read whole", async () => {
  const pack = await setup([zip(new Uint8Array(25 * MIB).fill(7))]).get.action();
  expect(pack.byteLength).toBe(25 * MIB);
});

it("the media type is read as one: any case, parameters aside", async () => {
  const { get } = setup([zip(BYTES, 200, { "Content-Type": "Application/ZIP; charset=binary" })]);
  expect([...(await get.action())]).toEqual([...BYTES]);
});

it("an error over 1 MiB is not read as a file would be", async () => {
  const { get } = setup([zip(new Uint8Array(MIB + 1), 404)]);
  await expect(get.action()).rejects.toMatchObject({ status: 404, code: "invalid_response" });
});

describe("a JSON answer is still decoded as before", () => {
  const read = async (bytes: number[]) => {
    const { options } = setup([
      new Response(Uint8Array.from(bytes), { headers: { "Content-Type": "application/json" } }),
    ]);
    return createClient({ ...options, apiKey: KEY }).usage.get();
  };
  it("a byte order mark is dropped, and a byte that is not UTF-8 is replaced", async () => {
    expect(await read([0xef, 0xbb, 0xbf, 0x7b, 0x7d])).toEqual({});
    expect(await read([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d])).toEqual({
      a: "\ufffd",
    });
  });
});

describe("who asks", () => {
  it("each client's own key, and none for a public pack", async () => {
    const a = setup([zip(), zip()]);
    const b = createClient({ ...a.options, apiKey: KEY_B });
    await Promise.all([a.get.action(), b.actions.evidencePack(ID)]);
    expect(a.seen.map((s) => header(s.init, "Authorization"))).toEqual([
      `Bearer ${KEY}`,
      `Bearer ${KEY_B}`,
    ]);
    const p = setup([zip()]);
    await p.get.public();
    expect(p.seen[0]?.url).toBe(
      `https://api.example.test/public/receipts/${PUBLIC_ID}/evidence-pack`,
    );
    expect(header(p.seen[0]?.init, "Authorization")).toBeUndefined();
    expect(p.seen[0]?.init?.credentials).toBe("omit");
  });

  it("an id is checked before anything is sent", async () => {
    const { seen, options } = setup([]);
    const client = createClient({ ...options, apiKey: KEY });
    for (const bad of ["../x", "", "a/b"]) {
      await expect(client.actions.evidencePack(bad)).rejects.toBeInstanceOf(TypeError);
      await expect(client.getVerificationEvidencePack(bad)).rejects.toBeInstanceOf(TypeError);
      await expect(getPublicEvidencePack(bad, options)).rejects.toBeInstanceOf(TypeError);
    }
    expect(seen).toHaveLength(0);
  });
});
