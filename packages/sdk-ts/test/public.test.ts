// `getPublicReceipt` (issue #666, spec §6.6) against the strict mock of the public API
// (tests/contract/mock): no credential is ever sent, the id is checked first, a read is retried.
import { afterAll, beforeAll, describe, expect, expectTypeOf, it } from "vitest";
import { MockLevyrail } from "../../../tests/contract/mock/server.js";
import {
  LevyrailError,
  createClient,
  getPublicReceipt,
  type PublicReceiptOptions,
  type PublicReceiptV1,
} from "../src/index.js";

const PUBLIC_ID = "AbCdEfGhIjKlMnOpQrSt_w";
const OTHER_ID = "zZ-9yY_8xX7wW6vV5uU4tA";
const RECEIPT: PublicReceiptV1 = {
  schema: "levyrail.public_receipt.v1",
  action_id: "01900000-0000-7000-8000-000000000001",
  type: "http.request",
  snapshot: { hash: "a".repeat(64) },
  target: { host: "api.example.com" },
  verification: {
    checks: [{ check: "http_check", result: "pass", checked_at: "2026-12-10T08:00:00Z" }],
  },
};

let mock: MockLevyrail;
let baseUrl: string;
const slept: number[] = [];
const options = (): PublicReceiptOptions => ({
  baseUrl,
  maxWaitMs: 5_000,
  sleep: (ms) => {
    slept.push(ms);
    return Promise.resolve();
  },
});
const sent = (from: number) => mock.requests.slice(from);

beforeAll(async () => {
  mock = new MockLevyrail();
  baseUrl = await mock.start();
  mock.publishReceipt(PUBLIC_ID, RECEIPT);
});
afterAll(async () => {
  await mock.stop();
});

describe("getPublicReceipt", () => {
  it("reads the receipt as the API gives it, with no credential of any kind", async () => {
    const before = mock.requests.length;
    expect(await getPublicReceipt(PUBLIC_ID, options())).toEqual(RECEIPT);
    const [req, ...rest] = sent(before);
    expect(rest).toEqual([]);
    expect([req?.method, req?.path]).toEqual(["GET", `/public/receipts/${PUBLIC_ID}`]);
    for (const header of ["authorization", "cookie", "idempotency-key"])
      expect(req?.headers[header], header).toBeUndefined();
  });

  it("asks fetch to send no cookie, and the client's key never reaches this call", async () => {
    const inits: RequestInit[] = [];
    const spy: typeof fetch = (input, init) => {
      inits.push(init ?? {});
      return fetch(input, init);
    };
    await getPublicReceipt(PUBLIC_ID, { ...options(), fetch: spy });
    expect(inits).toHaveLength(1);
    expect(inits[0]?.credentials).toBe("omit");
    expect(JSON.stringify(inits[0]?.headers)).not.toMatch(/authorization/i);
    // a key is not an option here, and a client still needs one
    expectTypeOf<PublicReceiptOptions>().not.toHaveProperty("apiKey");
    // a client always has a key, also for a caller with no types
    for (const apiKey of [null, undefined, 1, {}, Symbol("no credential")])
      expect(() => createClient({ apiKey: apiKey as string, baseUrl })).toThrow(TypeError);
  });

  it("an id that is not published is the API's 404, not retried", async () => {
    const before = mock.requests.length;
    const e = await getPublicReceipt(OTHER_ID, options()).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(LevyrailError);
    expect(e).toMatchObject({ status: 404, code: "not_found", retryable: false, attempts: 1 });
    expect(sent(before)).toHaveLength(1);
  });

  it("a 429 waits for Retry-After, a 503 and a dropped connection are retried", async () => {
    for (const fault of ["429", "503", "drop"] as const) {
      slept.length = 0;
      mock.inject({ match: /^GET \/public\/receipts\//, fault });
      const before = mock.requests.length;
      expect(await getPublicReceipt(PUBLIC_ID, options()), fault).toEqual(RECEIPT);
      // (a dropped connection is seen by the mock before it is cut)
      expect(sent(before).length, fault).toBe(2);
      expect(slept, fault).toHaveLength(1);
      if (fault === "429") expect(slept[0]).toBeGreaterThanOrEqual(1_000);
    }
  });

  it.each([
    "01900000-0000-7000-8000-000000000001",
    "..",
    "a/b",
    `${PUBLIC_ID}A`,
    PUBLIC_ID.slice(1),
    "AbCdEfGhIjKlMnOpQrSt_B",
    "AbCdEfGhIjKlMnOpQrS?_w",
    "AbCdEfGhIjKlMnOpQrS%_w",
    "",
    42,
  ])("refuses the id %j before any request", async (id) => {
    const before = mock.requests.length;
    await expect(getPublicReceipt(id as string, options())).rejects.toThrow(TypeError);
    expect(sent(before)).toEqual([]);
  });

  it("keeps the base-address rules of the client: https only, no credentials in it", async () => {
    let calls = 0;
    const counting: typeof fetch = () => {
      calls++;
      return Promise.reject(new Error("not sent"));
    };
    for (const bad of ["http://example.com", "https://user:pw@example.com", "ftp://example.com"])
      await expect(
        getPublicReceipt(PUBLIC_ID, { baseUrl: bad, fetch: counting }),
        bad,
      ).rejects.toThrow(TypeError);
    expect(calls).toBe(0);
  });
});
