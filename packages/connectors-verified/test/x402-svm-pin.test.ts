// The stock SVM client pin (ADR-019a §3a.4, "The client version pin"; §7 step 1).
//
// The Solana binding rule depends on how x402 clients build their memo: a memo that lists no
// account. This builds a payment with the stock client `@x402/svm` in memory (fetch is a fake, so
// nothing leaves the process) and asserts that its memo lists no account. It also asserts the
// installed version, so a version change fails here and the rule is re-checked before the pin
// moves.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

import {
  generateKeyPairSigner,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
} from "@solana/kit";
import { ExactSvmScheme } from "@x402/svm/exact/client";
import { afterEach, describe, expect, it, vi } from "vitest";

const PINNED = "2.34.0";
const KIT = "8.6.0";
const MEMO_PROGRAM = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const DEVNET = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";
// Devnet USDC; only its address is used, its account comes from the fake below.
const MINT = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";
const BLOCKHASH = "EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N";

// The version of the copy that `entry` resolves to: the package.json named `name` above it.
function installedVersion(name: string, entry: string): string {
  const require = createRequire(import.meta.url);
  let dir = dirname(require.resolve(entry));
  for (;;) {
    const file = join(dir, "package.json");
    try {
      const json = JSON.parse(readFileSync(file, "utf8")) as { name?: unknown; version?: unknown };
      if (json.name === name && typeof json.version === "string") return json.version;
    } catch {
      // not this directory
    }
    const up = dirname(dir);
    if (up === dir) throw new Error(`${name} package.json not found`);
    dir = up;
  }
}

// An initialised SPL mint: 82 bytes, decimals at offset 44, is_initialized at 45.
function mintAccount(decimals: number): string {
  const data = new Uint8Array(82);
  data[44] = decimals;
  data[45] = 1;
  return Buffer.from(data).toString("base64");
}

interface RpcRequest {
  id: unknown;
  method: string;
}

// The only RPC the client sends here is getAccountInfo for the mint (the blockhash is given in
// `extra`, and no account is created). Anything else is an error, so a new read shows up.
const seen: string[] = [];
function fakeFetch(_url: unknown, init?: { body?: unknown }): Promise<Response> {
  const request = JSON.parse(String(init?.body)) as RpcRequest;
  seen.push(request.method);
  if (request.method !== "getAccountInfo") {
    return Promise.resolve(
      Response.json({ jsonrpc: "2.0", id: request.id, error: { code: -32601, message: "no" } }),
    );
  }
  return Promise.resolve(
    Response.json({
      jsonrpc: "2.0",
      id: request.id,
      result: {
        context: { slot: 1 },
        value: {
          data: [mintAccount(6), "base64"],
          executable: false,
          lamports: 1_461_600,
          owner: TOKEN_PROGRAM,
          rentEpoch: 0,
          space: 82,
        },
      },
    }),
  );
}

interface Memo {
  accounts: number;
  data: string;
}

interface Built {
  memos: Memo[];
  // The account count of each token-program instruction: the positive control that the decoder
  // exposes account lists in the shape the memo check reads (TransferChecked lists four).
  transfers: number[];
}

async function stockPayment(extra: Record<string, unknown>): Promise<Built> {
  const payer = await generateKeyPairSigner();
  const payee = await generateKeyPairSigner();
  const feePayer = await generateKeyPairSigner();
  const client = new ExactSvmScheme(payer, { rpcUrl: "http://rpc.invalid" });
  const { payload } = await client.createPaymentPayload(2, {
    scheme: "exact",
    network: DEVNET,
    asset: MINT,
    amount: "10000",
    payTo: payee.address,
    maxTimeoutSeconds: 60,
    extra: { feePayer: feePayer.address, recentBlockhash: BLOCKHASH, ...extra },
  });
  const wire = getBase64Encoder().encode(String(payload.transaction));
  const { messageBytes } = getTransactionDecoder().decode(wire);
  const message = getCompiledTransactionMessageDecoder().decode(messageBytes);
  // The client builds a v0 message by default (`extra.transactionVersions` absent, ADR-019a
  // §3a.3 reads version 0 only).
  if (message.version !== 0)
    throw new Error(`unexpected message version ${String(message.version)}`);
  const keys = message.staticAccounts;
  const of = (program: string) =>
    message.instructions.filter((ix) => keys[ix.programAddressIndex] === program);
  // kit omits `accountIndices` when the list is empty, hence `?? 0`; `transfers` guards it.
  const memos = of(MEMO_PROGRAM).map((ix) => {
    if (ix.data === undefined) throw new Error("memo instruction without data");
    return { accounts: ix.accountIndices?.length ?? 0, data: new TextDecoder().decode(ix.data) };
  });
  const transfers = of(TOKEN_PROGRAM).map((ix) => ix.accountIndices?.length ?? 0);
  return { memos, transfers };
}

afterEach(() => {
  vi.unstubAllGlobals();
  seen.length = 0;
});

describe("@x402/svm pin (ADR-019a §3a.4)", () => {
  it(`is installed at exactly ${PINNED}; moving the pin needs the memo rule re-checked`, () => {
    expect(installedVersion("@x402/svm", "@x402/svm/exact/client")).toBe(PINNED);
  });

  it(`decodes with @solana/kit ${KIT}, whose instruction shape the memo check reads`, () => {
    expect(installedVersion("@solana/kit", "@solana/kit")).toBe(KIT);
  });

  it("the stock client's own memo (a random nonce) lists no account", async () => {
    const fake = vi.fn(fakeFetch);
    vi.stubGlobal("fetch", fake);
    const { memos, transfers } = await stockPayment({});
    expect(transfers).toEqual([4]);
    expect(memos).toHaveLength(1);
    expect(memos[0]?.accounts).toBe(0);
    expect(memos[0]?.data).toMatch(/^[0-9a-f]{32}$/);
    // The only outbound call is the mint read, to the fake at the configured URL: the blockhash
    // given in extra is used as is.
    expect(seen).toEqual(["getAccountInfo"]);
    expect(fake).toHaveBeenCalledTimes(1);
    expect(String(fake.mock.calls[0]?.[0])).toBe("http://rpc.invalid");
  });

  it("a memo given by the seller in extra.memo also lists no account", async () => {
    vi.stubGlobal("fetch", vi.fn(fakeFetch));
    const { memos, transfers } = await stockPayment({ memo: "levyrail:0123456789abcdef" });
    expect(transfers).toEqual([4]);
    expect(memos).toEqual([{ accounts: 0, data: "levyrail:0123456789abcdef" }]);
  });
});
