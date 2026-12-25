// A pack download gives the file's own bytes, or an error: never bytes that are still encoded. The
// runtime's `fetch` decodes gzip, deflate and br, and hands any other `Content-Encoding` over as it
// came. Against a real server on this machine, so that it is the runtime that decodes.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { brotliCompressSync, deflateSync, gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createClient, getPublicEvidencePack, LevyrailError } from "../src/index.js";

const ID = "0b6f3f0e-6a0e-4c3e-9a51-6b1d2f6e1a01";
const ZIP = Buffer.concat([Buffer.from("PK\x05\x06"), Buffer.alloc(18)]);
let answer: { body: Buffer; encoding?: string } = { body: ZIP };
let server: Server;
let baseUrl = "";
beforeAll(async () => {
  server = createServer((_req, res) => {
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
    ["none", undefined, ZIP],
    ["empty", "", ZIP],
    ["identity", "identity", ZIP],
    ["gzip", "gzip", gzipSync(ZIP)],
    ["gzip in capitals", "GZIP", gzipSync(ZIP)],
    ["x-gzip", "x-gzip", gzipSync(ZIP)],
    ["deflate", "deflate", deflateSync(ZIP)],
    ["br", "br", brotliCompressSync(ZIP)],
    ["gzip, then br", "gzip, br", brotliCompressSync(gzipSync(ZIP))],
  ])("%s gives the file's own bytes", async (_name, encoding, body) => {
    answer = { body, ...(encoding === undefined ? {} : { encoding }) };
    expect(Buffer.from(await get()).equals(ZIP)).toBe(true);
  });

  it.each([
    "zstd",
    "compress",
    "aes128gcm",
    "x",
    "gzip, zstd",
    "zstd, gzip",
    "gzip x",
    "gzip,",
    ", gzip",
  ])("%s is an error, never the encoded bytes", async (encoding) => {
    answer = { body: Buffer.from("(\xb5/\xfdnot the file", "latin1"), encoding };
    const e: unknown = await get().catch((x: unknown) => x);
    expect(e).toBeInstanceOf(LevyrailError);
    expect(e).toMatchObject({
      status: 200,
      code: "invalid_response",
      retryable: false,
      outcomeUnknown: false,
    });
  });

  // `fetch` gives up on the whole list at a coding it does not know, and `identity` is one
  it.each(["identity, gzip", "gzip, identity", "gzip,", ", gzip"])(
    "%s over gzip bytes is an error",
    async (encoding) => {
      answer = { body: gzipSync(ZIP), encoding };
      await expect(get()).rejects.toMatchObject({ code: "invalid_response" });
    },
  );
});
