// F13-25: which answers of the API make a key accepted. An accepted key skips the share of the keys
// not accepted yet, so an answer that says nothing about the key must never accept it. And the edges
// of the counts beside it: one client is one bucket, however its address is written.
import { describe, expect, it } from "vitest";
import { createKeyGate, DEFAULT_RATE } from "../src/index.js";
import { addressBucket } from "../src/rate-limit.js";

const problem = (status: number, code: unknown, over: Record<string, unknown> = {}) =>
  new Response(
    JSON.stringify({
      type: `https://levyrail.com/problems/${String(code)}`,
      code,
      status,
      ...over,
    }),
    { status, headers: { "content-type": "application/problem+json" } },
  );
/** Whether one call with this answer makes the key accepted; another tenant's key never is. */
const accepts = async (answer: Response): Promise<boolean> => {
  const gate = createKeyGate(
    DEFAULT_RATE,
    () => 1_000,
    () => Promise.resolve(answer),
  );
  const [mine, other] = ["lr_live_tenant_a", "lr_live_tenant_b"];
  await gate.fetchFor(mine, "198.51.100.1")("https://api.example.test/v1/usage");
  expect(gate.proven(other)).toBe(false);
  return gate.proven(mine);
};

describe("which answer accepts a key", () => {
  it.each([200, 201, 299])("%i does", async (status) => {
    expect(await accepts(new Response("{}", { status }))).toBe(true);
  });

  it.each([
    [400, "validation_failed"],
    [403, "insufficient_scope"],
    [404, "action_not_found"],
    [422, "invalid_payload"],
    [499, "conflict"],
  ])("a %i problem of the catalogue, %s, does", async (status, code) => {
    expect(await accepts(problem(status, code))).toBe(true);
  });

  it.each([300, 302, 399, 401, 429, 500, 503, 599])(
    "%i does not, whatever its body says",
    async (status) => {
      expect(await accepts(problem(status, "insufficient_scope"))).toBe(false);
    },
  );

  it.each(["unauthorized", "rate_limited", "not_found"])(
    "a 4xx with the code %s, which says nothing about the key, does not",
    async (code) => {
      expect(await accepts(problem(403, code))).toBe(false);
    },
  );

  it.each([
    ["no problem type", { type: undefined }],
    ["another service's problem", { type: "https://example.com/problems/insufficient_scope" }],
    ["a code that is no text", { code: 7, type: "https://levyrail.com/problems/7" }],
  ])("a 403 with %s does not", async (_name, over) => {
    expect(await accepts(problem(403, "insufficient_scope", over))).toBe(false);
  });

  it.each(["null", '"insufficient_scope"', "[]", "<html>", ""])(
    "a 403 whose problem is %j does not",
    async (body) => {
      const headers = { "content-type": "application/problem+json" };
      expect(await accepts(new Response(body, { status: 403, headers }))).toBe(false);
    },
  );

  it("a 403 that is not a problem document does not", async () => {
    const body = await problem(403, "insufficient_scope").text();
    const headers = { "content-type": "application/json" };
    expect(await accepts(new Response(body, { status: 403, headers }))).toBe(false);
  });
});

describe("the bucket of an IPv6 address is its /64", () => {
  it.each([
    ["2001:db8::1", "2001:0db8:0000:0000::/64"],
    ["2001:db8:0:0:a:b:c:d", "2001:0db8:0000:0000::/64"],
    ["2001:db8:1:2:3:4:5:6", "2001:0db8:0001:0002::/64"],
    ["2001:db8:1:2::", "2001:0db8:0001:0002::/64"],
    ["::1", "0000:0000:0000:0000::/64"],
    ["::2:3:4:5:6:7", "0000:0000:0002:0003::/64"],
    ["198.51.100.1", "198.51.100.1"],
  ])("%s is %s", (address, bucket) => {
    expect(addressBucket(address)).toBe(bucket);
  });
});
