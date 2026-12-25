// A pack download asks for the file as it is and refuses an encoded answer (`Content-Encoding`): what
// `fetch` does with one depends on the runtime, and a coded stream that is cut short can come back as a
// part of the file with no error. Against a real server on this machine, so the runtime's own `fetch` runs.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createClient, getPublicEvidencePack, LevyrailError } from "../src/index.js";

const ID = "0b6f3f0e-6a0e-4c3e-9a51-6b1d2f6e1a01";
const ZIP = Buffer.concat([Buffer.from("PK\x05\x06"), Buffer.alloc(200_000, "levyrail")]);
const GZIP = gzipSync(ZIP);
let answer: { body: Buffer; encoding?: string } = { body: ZIP };
let asked: (string | undefined)[] = [];
let server: Server;
let baseUrl = "";
beforeAll(async () => {
  server = createServer((req, res) => {
    asked.push(req.headers["accept-encoding"]);
    res.writeHead(200, {
      "Content-Type": "application/zip",
      ...(answer.encoding === undefined ? {} : { "Content-Encoding": answer.encoding }),
    });
    res.end(answer.body);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  baseUrl = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});

const kinds = {
  action: () => createClient({ apiKey: "lr_test_a", baseUrl }).actions.evidencePack(ID),
  verification: () =>
    createClient({ apiKey: "lr_test_b", baseUrl }).getVerificationEvidencePack(ID),
  public: () => getPublicEvidencePack("AbCdEfGhIjKlMnOpQrSt_w", { baseUrl }),
};

describe.each(Object.entries(kinds))("the %s pack's Content-Encoding", (_kind, get) => {
  it.each([
    ["none", undefined],
    ["empty", ""],
    ["identity", "identity"],
    ["identity in capitals", "IDENTITY"],
  ])("%s gives the file, and it was asked for as it is", async (_name, encoding) => {
    asked = [];
    answer = { body: ZIP, ...(encoding === undefined ? {} : { encoding }) };
    expect(Buffer.from(await get()).equals(ZIP)).toBe(true);
    expect(asked).toEqual(["identity"]);
  });

  it.each([
    ["a coding no runtime knows", "x-levyrail-test", GZIP],
    ["gzip", "gzip", GZIP],
    ["identity, then gzip", "identity, gzip", GZIP],
    ["gzip and an empty item", "gzip,", GZIP],
  ])("%s is an error, asked once", async (_name, encoding, body) => {
    asked = [];
    answer = { body, encoding };
    const e: unknown = await get().catch((x: unknown) => x);
    expect(e).toBeInstanceOf(LevyrailError);
    expect(e).toMatchObject({
      status: 200,
      code: "invalid_response",
      retryable: false,
      outcomeUnknown: false,
    });
    expect(asked).toHaveLength(1);
  });

  it("a gzip stream that is cut short is an error, never a part of the file", async () => {
    answer = { body: GZIP.subarray(0, GZIP.byteLength >> 1), encoding: "gzip" };
    await expect(get()).rejects.toThrow(); // which error is the runtime's: some fail in `fetch`
  });
});

it("only a file is asked for unencoded: a JSON answer may be compressed as before", async () => {
  asked = [];
  answer = { body: ZIP };
  const client = createClient({ apiKey: "lr_test_a", baseUrl });
  await client.actions.get(ID).catch(() => undefined); // not JSON here: only the request matters
  expect(asked).toHaveLength(1);
  expect(asked).not.toContain("identity");
});
