// The three Solana reads the anchor check adds to `chain_read` (ADR-023 §5.3): a recorded
// signature's status, always with the whole history, and the `finalized` block height and the
// finalized bank's slot and height (`getEpochInfo`) that show a blockhash expired. Each is allowed with exactly these parameters, and the port sends the call it
// rebuilt, never the one it was given.
import { describe, expect, it } from "vitest";
import { type ChainCall, callAllowed, checkedCall } from "../src/chain/port.js";

const SIG = "5".repeat(87) + "1";
const call = (method: string, ...params: unknown[]): ChainCall => ({ method, params });
const HISTORY = { searchTransactionHistory: true };
const FINALIZED = { commitment: "finalized" };

describe("getSignatureStatuses", () => {
  it("is allowed for one signature with the whole history, and sent as rebuilt", () => {
    const given = call("getSignatureStatuses", [SIG], HISTORY);
    const sent = checkedCall("solana", given);
    expect(sent).toEqual({ method: "getSignatureStatuses", params: [[SIG], HISTORY] });
    expect(sent?.params).not.toBe(given.params);
    expect(sent?.params[0]).not.toBe(given.params[0]);
    expect(sent?.params[1]).not.toBe(given.params[1]);
    expect(Object.isFrozen(sent)).toBe(true);
    expect(Object.isFrozen(sent?.params)).toBe(true);
    expect(Object.isFrozen(sent?.params[0])).toBe(true);
    expect(Object.isFrozen(sent?.params[1])).toBe(true);
  });

  it.each([
    ["no history search", [[SIG]]],
    ["history search off", [[SIG], { searchTransactionHistory: false }]],
    ["history search not a boolean", [[SIG], { searchTransactionHistory: "true" }]],
    ["another key beside it", [[SIG], { ...HISTORY, commitment: "finalized" }]],
    ["another key instead", [[SIG], { commitment: "finalized" }]],
    ["two signatures", [[SIG, SIG], HISTORY]],
    ["no signature", [[], HISTORY]],
    ["a signature that is not 64 bytes", [["z".repeat(88)], HISTORY]],
    ["a hex hash", [[`0x${"ab".repeat(32)}`], HISTORY]],
    ["a signature not in an array", [SIG, HISTORY]],
    ["a third parameter", [[SIG], HISTORY, {}]],
    ["config as an array", [[SIG], [true]]],
    ["config null", [[SIG], null]],
  ])("is refused with %s", (_name, params) => {
    expect(callAllowed("solana", call("getSignatureStatuses", ...params))).toBe(false);
  });

  it("refuses a getter, a symbol key, an inherited key and an array subclass", () => {
    const getter = Object.defineProperty({}, "searchTransactionHistory", {
      get: () => true,
      enumerable: true,
    });
    const symbol = { ...HISTORY, [Symbol("x")]: 1 };
    const inherited = Object.create(HISTORY) as object;
    class Sigs extends Array<string> {}
    const sub = Sigs.from([SIG]);
    // an own key on another prototype: only a plain object is a config
    class Config {
      searchTransactionHistory = true;
    }
    for (const params of [
      [[SIG], getter],
      [[SIG], symbol],
      [[SIG], inherited],
      [[SIG], new Config()],
      [sub, HISTORY],
    ])
      expect(callAllowed("solana", call("getSignatureStatuses", ...params))).toBe(false);
  });

  it("is a Solana read only", () => {
    expect(callAllowed("evm", call("getSignatureStatuses", [SIG], HISTORY))).toBe(false);
  });
});

describe("getBlockHeight", () => {
  it("is allowed at finalized only, and sent as rebuilt", () => {
    const given = call("getBlockHeight", FINALIZED);
    const sent = checkedCall("solana", given);
    expect(sent).toEqual({ method: "getBlockHeight", params: [FINALIZED] });
    expect(sent?.params[0]).not.toBe(given.params[0]);
    expect(Object.isFrozen(sent?.params)).toBe(true);
    expect(Object.isFrozen(sent?.params[0])).toBe(true);
  });

  it("refuses a getter, a symbol key, an inherited key and a class instance", () => {
    const getter = Object.defineProperty({}, "commitment", {
      get: () => "finalized",
      enumerable: true,
    });
    const symbol = { ...FINALIZED, [Symbol("x")]: 1 };
    const inherited = Object.create(FINALIZED) as object;
    class Config {
      commitment = "finalized";
    }
    for (const config of [getter, symbol, inherited, new Config()])
      expect(callAllowed("solana", call("getBlockHeight", config))).toBe(false);
  });

  it.each([
    ["no parameter", []],
    ["confirmed", [{ commitment: "confirmed" }]],
    ["processed", [{ commitment: "processed" }]],
    ["another key beside it", [{ ...FINALIZED, minContextSlot: 1 }]],
    ["two parameters", [FINALIZED, FINALIZED]],
    ["a string", ["finalized"]],
  ])("is refused with %s", (_name, params) => {
    expect(callAllowed("solana", call("getBlockHeight", ...params))).toBe(false);
  });

  it("is a Solana read only", () => {
    expect(callAllowed("evm", call("getBlockHeight", FINALIZED))).toBe(false);
  });
});

describe("getEpochInfo", () => {
  it("is allowed at finalized only, and sent as rebuilt", () => {
    const given = call("getEpochInfo", FINALIZED);
    const sent = checkedCall("solana", given);
    expect(sent).toEqual({ method: "getEpochInfo", params: [FINALIZED] });
    expect(sent?.params[0]).not.toBe(given.params[0]);
    expect(Object.isFrozen(sent?.params)).toBe(true);
    expect(Object.isFrozen(sent?.params[0])).toBe(true);
  });

  it.each([
    ["no parameter", []],
    ["confirmed", [{ commitment: "confirmed" }]],
    ["processed", [{ commitment: "processed" }]],
    ["another key beside it", [{ ...FINALIZED, minContextSlot: 1 }]],
    ["two parameters", [FINALIZED, FINALIZED]],
    ["a string", ["finalized"]],
  ])("is refused with %s", (_name, params) => {
    expect(callAllowed("solana", call("getEpochInfo", ...params))).toBe(false);
  });

  it("refuses a getter, a symbol key, an inherited key and a class instance", () => {
    const getter = Object.defineProperty({}, "commitment", {
      get: () => "finalized",
      enumerable: true,
    });
    class Config {
      commitment = "finalized";
    }
    for (const config of [
      getter,
      { ...FINALIZED, [Symbol("x")]: 1 },
      Object.create(FINALIZED) as object,
      new Config(),
    ])
      expect(callAllowed("solana", call("getEpochInfo", config))).toBe(false);
  });

  it("is a Solana read only", () => {
    expect(callAllowed("evm", call("getEpochInfo", FINALIZED))).toBe(false);
  });
});

describe("a call whose reading throws", () => {
  it("is refused, never thrown", () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    const trap = new Proxy(
      {},
      {
        ownKeys() {
          throw new Error("trap");
        },
      },
    );
    const sigs = [SIG];
    Object.defineProperty(sigs, Symbol.iterator, {
      value: () => {
        throw new Error("iterator");
      },
    });
    const throwing = Object.defineProperty({}, "params", {
      get: () => {
        throw new Error("getter");
      },
    }) as ChainCall;
    for (const given of [
      call("getBlockHeight", proxy),
      call("getBlockHeight", trap),
      call("getEpochInfo", proxy),
      call("getEpochInfo", trap),
      call("getSignatureStatuses", sigs, HISTORY),
      { method: "getTransaction", params: proxy as unknown[] },
      throwing,
    ]) {
      expect(() => checkedCall("solana", given)).not.toThrow();
      expect(checkedCall("solana", given)).toBeNull();
    }
  });
});

describe("still nothing that writes", () => {
  it.each([
    "sendTransaction",
    "sendRawTransaction",
    "requestAirdrop",
    "getLatestBlockhash",
    "getBalance",
  ])("%s is refused", (method) => {
    expect(callAllowed("solana", call(method, FINALIZED))).toBe(false);
  });
});
