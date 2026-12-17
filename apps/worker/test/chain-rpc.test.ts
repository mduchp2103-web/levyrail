// The worker's chain transport (ADR-019 §2.7, ADR-023 §5.3) against a local HTTPS server with a
// test certificate; the source hosts resolve through an injected lookup (development hosts only).
// Each path of the server is one kind of answer; what was sent is kept per request.
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { type Server, createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ChainCall,
  type ChainReadAnswer,
  type ChainSource,
  baseAnchorAddress,
  loadChainSources,
  signBaseAnchor,
} from "@levyrail/connectors-verified/chain";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  CHAIN_RPC_MAX_BYTES,
  CHAIN_RPC_TIMEOUT_MS,
  type ChainRpcOptions,
  anchorSendPort,
  chainReadPort,
  readRpcBody,
} from "../src/chain-rpc.js";

const HOSTS = ["rpc-a.test", "rpc-b.test"];
const KEY = "k3y-in-the-path";
const BASE = "eip155:8453";
const SOLANA = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const ANCHOR_KEY = new Uint8Array(32).fill(7);
const ANCHOR = baseAnchorAddress(ANCHOR_KEY);
/** A signed anchor record of §5.1 from ANCHOR to itself on Base. */
const signedRecord = (): string => {
  const data = new Uint8Array(44);
  data.set([0x4c, 0x52, 0x41, 0x31]);
  new DataView(data.buffer).setUint32(4, 20261205);
  new DataView(data.buffer).setUint32(8, 16);
  data.fill(9, 12);
  const hex = Buffer.from(data).toString("hex");
  return signBaseAnchor({ network: BASE, nonce: 3n, maxPriorityFeePerGas: 1n, maxFeePerGas: 2n, gasLimit: 30_000n, data: `0x${hex}` }, ANCHOR_KEY).raw; // prettier-ignore
};
const SOL_ANCHOR = "4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T";

describe("chain transport", () => {
  let server: Server;
  let cert: string;
  let port = 0;
  let seen: { host: string; path: string; type: string | undefined; body: string }[] = [];

  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), "levyrail-rpc-"));
    let key: string;
    try {
      execFileSync(
        "openssl",
        [
          "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=levyrail-test",
          "-addext", `subjectAltName=${HOSTS.map((h) => `DNS:${h}`).join(",")}`,
          "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem"),
        ], // prettier-ignore
        { stdio: "ignore" },
      );
      cert = readFileSync(join(dir, "cert.pem"), "utf8");
      key = readFileSync(join(dir, "key.pem"), "utf8");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    server = createServer({ cert, key }, (req, res) => {
      let body = "";
      req.on("data", (c: Buffer) => (body += c.toString()));
      req.on("end", () => {
        const path = (req.url ?? "/").replace(`/${KEY}`, "");
        seen.push({ host: (req.headers.host ?? "").split(":")[0] ?? "", path, type: req.headers["content-type"], body }); // prettier-ignore
        const json = (status: number, x: unknown) =>
          res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(x));
        if (path === "/ok") json(200, { jsonrpc: "2.0", id: 1, result: "0x2105" });
        else if (path === "/null") json(200, { jsonrpc: "2.0", id: 1, result: null });
        else if (path === "/rpc-error")
          json(200, { jsonrpc: "2.0", id: 1, error: { code: -32015, message: `see https://x/${KEY}` } }); // prettier-ignore
        else if (path === "/rpc-error-500")
          json(500, { jsonrpc: "2.0", id: 1, error: { code: -32005, message: "limit" } }); // prettier-ignore
        else if (path === "/bad-code")
          json(200, { jsonrpc: "2.0", id: 1, error: { code: 2 ** 40 } });
        else if (path === "/wrong-id") json(200, { jsonrpc: "2.0", id: 2, result: "0x1" });
        else if (path === "/no-result") json(200, { jsonrpc: "2.0", id: 1 });
        else if (path === "/not-2.0") json(200, { id: 1, result: "0x1" });
        else if (path === "/batch") json(200, [{ jsonrpc: "2.0", id: 1, result: "0x1" }]);
        else if (path === "/ok-503") json(503, { jsonrpc: "2.0", id: 1, result: "0x1" });
        else if (path === "/html-502") res.writeHead(502).end("<html>bad gateway</html>");
        else if (path === "/html") res.writeHead(200).end("<html>busy</html>");
        else if (path === "/redirect") res.writeHead(307, { location: `/${KEY}/ok` }).end();
        else if (path === "/big")
          res.writeHead(200).end(`{"jsonrpc":"2.0","id":1,"result":"${"x".repeat(70_000)}"}`); // prettier-ignore
        else if (path === "/hang") res.writeHead(200).write("{");
        else res.writeHead(404).end();
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => {
    server.close();
  });
  beforeEach(() => {
    seen = [];
  });

  const opts = (o: ChainRpcOptions = {}): ChainRpcOptions => ({
    devPrivateHosts: new Set(HOSTS),
    env: { LEVYRAIL_ENV: "development" },
    ca: cert,
    lookup: () => Promise.resolve([{ address: "127.0.0.1", family: 4 }]),
    ...o,
  });
  /** The configured sources of one network: `a` on `path`, `b` on `pathB`. */
  const sources = (network: string, path: string, pathB = path): readonly ChainSource[] => {
    const v = network === BASE ? "BASE" : "SOLANA";
    const loaded = loadChainSources({
      [`LEVYRAIL_CHAIN_RPC_${v}_1`]: `a|https://${HOSTS[0] ?? ""}:${String(port)}/${KEY}${path}`,
      [`LEVYRAIL_CHAIN_RPC_${v}_2`]: `b|https://${HOSTS[1] ?? ""}:${String(port)}/${KEY}${pathB}`,
    });
    return loaded.sources[network] ?? [];
  };
  const one = (network: string, path: string): ChainSource => {
    const s = sources(network, path)[0];
    if (s === undefined) throw new Error("no source");
    return s;
  };
  const CHAIN_ID: ChainCall = { method: "eth_chainId", params: [] };
  const unusable = { result: "unavailable", code: "unusable" };
  const unreachable = { result: "unavailable", code: "unreachable" };
  const refused = { result: "unavailable", code: "refused" };

  it("sends the checked call as JSON-RPC 2.0 id 1 to the source's own URL, and reads its result", async () => {
    const [a, b] = sources(BASE, "/ok", "/null");
    const read = chainReadPort(opts());
    expect(await read(a as ChainSource, CHAIN_ID)).toEqual({ result: "ok", value: "0x2105" });
    expect(await read(b as ChainSource, CHAIN_ID)).toEqual({ result: "ok", value: null });
    expect(seen).toEqual([
      { host: "rpc-a.test", path: "/ok", type: "application/json", body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' }, // prettier-ignore
      { host: "rpc-b.test", path: "/null", type: "application/json", body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' }, // prettier-ignore
    ]);
  });

  it("sends the rebuilt call, never the one it was given", async () => {
    const hash = `0x${"cd".repeat(32)}`;
    const given = { method: "eth_getTransactionReceipt", params: [hash], extra: "x" };
    expect(await chainReadPort(opts())(one(BASE, "/ok"), given)).toEqual({ result: "ok", value: "0x2105" }); // prettier-ignore
    expect(seen.map((s) => s.body)).toEqual([
      `{"jsonrpc":"2.0","id":1,"method":"eth_getTransactionReceipt","params":["${hash}"]}`,
    ]);
  });

  it("reads each field of the given call once: a getter cannot change what is sent", async () => {
    let reads = 0;
    const shifty = Object.defineProperty({ params: [] }, "method", {
      get: () => (reads++ === 0 ? "eth_chainId" : "eth_sendRawTransaction"),
    }) as unknown as ChainCall;
    expect(await chainReadPort(opts())(one(BASE, "/ok"), shifty)).toEqual({ result: "ok", value: "0x2105" }); // prettier-ignore
    expect(seen.map((s) => s.body)).toEqual(['{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}']); // prettier-ignore
  });

  it("refuses, and sends nothing: a call off the list, a source the loader did not make, a hostile call", async () => {
    const read = chainReadPort(opts());
    const a = one(BASE, "/ok");
    expect(await read(a, { method: "eth_sendRawTransaction", params: ["0x00"] })).toEqual(refused);
    expect(await read(a, { method: "eth_getBalance", params: [ANCHOR, "latest"] })).toEqual(
      refused,
    );
    expect(await read({ ...a }, CHAIN_ID)).toEqual(refused);
    const hostile = Object.defineProperty({ params: [] }, "method", {
      get() {
        throw new Error("boom");
      },
    }) as unknown as ChainCall;
    expect(await read(a, hostile)).toEqual(refused);
    expect(await read(one(SOLANA, "/ok"), CHAIN_ID)).toEqual(refused);
    expect(seen).toEqual([]);
  });

  it("a JSON-RPC error keeps its code only, with a 2xx or any other status", async () => {
    const read = chainReadPort(opts());
    expect(await read(one(BASE, "/rpc-error"), CHAIN_ID)).toEqual({
      ...unusable,
      rpc_code: -32015,
    });
    expect(await read(one(BASE, "/rpc-error-500"), CHAIN_ID)).toEqual({ ...unusable, rpc_code: -32005 }); // prettier-ignore
    expect(await read(one(BASE, "/bad-code"), CHAIN_ID)).toEqual(unusable);
  });

  it("an answer that is not one JSON-RPC result is unusable; a non-2xx without an RPC error is unreachable", async () => {
    const read = chainReadPort(opts());
    for (const p of ["/wrong-id", "/no-result", "/not-2.0", "/batch", "/html"]) {
      seen = [];
      expect([p, await read(one(BASE, p), CHAIN_ID)]).toEqual([p, unusable]);
      expect(seen).toHaveLength(1);
    }
    const capped = chainReadPort(opts({ maxBytes: 65_536 }));
    expect(await capped(one(BASE, "/big"), CHAIN_ID)).toEqual(unusable);
    for (const p of ["/ok-503", "/html-502", "/missing", "/rpc-error-500"]) {
      seen = [];
      const want = p === "/rpc-error-500" ? { ...unusable, rpc_code: -32005 } : unreachable;
      expect([p, await read(one(BASE, p), CHAIN_ID)]).toEqual([p, want]);
      expect(seen).toHaveLength(1);
    }
  });

  it("a redirect is not followed and a source that never finishes is unreachable within the deadline", async () => {
    const read = chainReadPort(opts({ timeoutMs: 300 }));
    expect(await read(one(BASE, "/redirect"), CHAIN_ID)).toEqual(unreachable);
    expect(seen.map((s) => s.path)).toEqual(["/redirect"]);
    const t0 = Date.now();
    expect(await read(one(BASE, "/hang"), CHAIN_ID)).toEqual(unreachable);
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(seen.map((s) => s.path)).toEqual(["/redirect", "/hang"]);
  });

  it("a private address outside development is unreachable, and nothing is sent", async () => {
    const local = () => Promise.resolve([{ address: "127.0.0.1", family: 4 }]);
    const prod = { env: { LEVYRAIL_ENV: "production" }, devPrivateHosts: new Set(HOSTS), lookup: local }; // prettier-ignore
    expect(await chainReadPort(prod)(one(BASE, "/ok"), CHAIN_ID)).toEqual(unreachable);
    // in development a private address needs the host on devPrivateHosts, which is empty by default
    const dev = { env: { LEVYRAIL_ENV: "development" }, ca: cert, lookup: local };
    expect(await chainReadPort(dev)(one(BASE, "/ok"), CHAIN_ID)).toEqual(unreachable);
    // a development CA outside development is refused before anything is sent
    expect(await chainReadPort(opts({ env: { LEVYRAIL_ENV: "production" } }))(one(BASE, "/ok"), CHAIN_ID)).toEqual(unreachable); // prettier-ignore
    const meta = chainReadPort(opts({ lookup: () => Promise.resolve([{ address: "169.254.169.254", family: 4 }]) })); // prettier-ignore
    expect(await meta(one(BASE, "/ok"), CHAIN_ID)).toEqual(unreachable);
    expect(seen).toEqual([]);
  });

  it("no answer holds the URL or its key, whatever the source wrote", async () => {
    const read = chainReadPort(opts({ timeoutMs: 300 }));
    const answers: ChainReadAnswer[] = [];
    for (const p of ["/ok", "/rpc-error", "/html-502", "/redirect", "/hang", "/big"])
      answers.push(await read(one(BASE, p), CHAIN_ID));
    expect(JSON.stringify(answers)).not.toContain(KEY);
    expect(JSON.stringify(answers)).not.toContain("rpc-a.test");
  });

  it("the anchor port sends only the anchor wallet's own calls, per the source's family", async () => {
    const base = anchorSendPort(ANCHOR, one(BASE, "/ok"), opts());
    const balance = { method: "eth_getBalance", params: [ANCHOR, "latest"] };
    expect(await base(one(BASE, "/ok"), balance)).toEqual({ result: "ok", value: "0x2105" });
    expect(await base(one(BASE, "/ok"), { method: "eth_getBalance", params: [`0x${"ef".repeat(20)}`, "latest"] })).toEqual(refused); // prettier-ignore
    expect(await base(one(BASE, "/ok"), { method: "eth_getTransactionCount", params: [ANCHOR, "pending"] })).toEqual(refused); // prettier-ignore
    expect(await base(one(BASE, "/ok"), { method: "eth_getTransactionReceipt", params: [`0x${"cd".repeat(32)}`] })).toEqual(refused); // prettier-ignore
    expect(await base(one(SOLANA, "/ok"), balance)).toEqual(refused);
    const sol = anchorSendPort(SOL_ANCHOR, one(SOLANA, "/ok"), opts());
    const fin = { commitment: "finalized" };
    expect(await sol(one(SOLANA, "/ok"), { method: "getBalance", params: [SOL_ANCHOR, fin] })).toEqual({ result: "ok", value: "0x2105" }); // prettier-ignore
    expect(await sol(one(SOLANA, "/ok"), { method: "getBlockHeight", params: [{ commitment: "confirmed" }] })).toEqual(refused); // prettier-ignore
    expect(seen.map((s) => JSON.parse(s.body) as unknown)).toEqual([
      { jsonrpc: "2.0", id: 1, method: "eth_getBalance", params: [ANCHOR, "latest"] },
      { jsonrpc: "2.0", id: 1, method: "getBalance", params: [SOL_ANCHOR, fin] },
    ]);
  });

  it("a transaction goes once to the send source only: never to the other, never again on no answer", async () => {
    const [first, second] = sources(BASE, "/hang", "/ok") as [ChainSource, ChainSource];
    const port = anchorSendPort(ANCHOR, first, opts({ timeoutMs: 300 }));
    const send = { method: "eth_sendRawTransaction", params: [signedRecord()] };
    expect(await port(second, send)).toEqual(refused);
    expect(seen).toEqual([]);
    expect(await port(first, send)).toEqual(unreachable);
    expect(seen.map((s) => [s.host, s.path])).toEqual([["rpc-a.test", "/hang"]]);
    const [a5] = sources(BASE, "/rpc-error-500") as [ChainSource];
    seen = [];
    expect(await anchorSendPort(ANCHOR, a5, opts())(a5, send)).toEqual({ ...unusable, rpc_code: -32005 }); // prettier-ignore
    expect(seen).toHaveLength(1);
    const reads = { method: "eth_getBalance", params: [ANCHOR, "latest"] };
    expect(await anchorSendPort(ANCHOR, first, opts())(one(BASE, "/ok"), reads)).toEqual({ result: "ok", value: "0x2105" }); // prettier-ignore
  });

  it("the defaults: 10 s for the whole call, 1 MiB at most", () => {
    expect([CHAIN_RPC_TIMEOUT_MS, CHAIN_RPC_MAX_BYTES]).toEqual([10_000, 1_048_576]);
  });
});

describe("readRpcBody", () => {
  const b = (s: string) => Buffer.from(s, "utf8");
  it("reads a result of any JSON type, and an error's integer code within 2^31 only", () => {
    expect(readRpcBody(b('{"jsonrpc":"2.0","id":1,"result":{"x":[1]}}'))).toEqual({ result: "ok", value: { x: [1] } }); // prettier-ignore
    expect(readRpcBody(b('{"jsonrpc":"2.0","id":1,"result":false}'))).toEqual({ result: "ok", value: false }); // prettier-ignore
    expect(readRpcBody(b('{"jsonrpc":"2.0","id":1,"error":{"code":2147483648}}'))).toEqual({ result: "unavailable", code: "unusable", rpc_code: 2147483648 }); // prettier-ignore
    expect(readRpcBody(b('{"jsonrpc":"2.0","id":1,"error":{"code":-2147483648}}'))).toEqual({ result: "unavailable", code: "unusable", rpc_code: -2147483648 }); // prettier-ignore
    for (const e of ['{"code":2147483649}', '{"code":1.5}', '{"code":"-32000"}', "null", '"x"'])
      expect(readRpcBody(b(`{"jsonrpc":"2.0","id":1,"error":${e}}`))).toEqual({ result: "unavailable", code: "unusable" }); // prettier-ignore
    expect(readRpcBody(b('{"jsonrpc":"2.0","id":1,"error":{"code":-1},"result":"0x1"}'))).toEqual({ result: "unavailable", code: "unusable", rpc_code: -1 }); // prettier-ignore
    expect(readRpcBody(b('{"jsonrpc":"2.0","id":"1","result":"0x1"}'))).toEqual({ result: "unavailable", code: "unusable" }); // prettier-ignore
  });
});
