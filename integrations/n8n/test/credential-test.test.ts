// The credential check n8n runs when a connection is saved (#2033 part 2): one `GET /v1/usage` with
// the key (C3, ops #4 8041363804), through the node's `credentialTest` method named by `testedBy`.
// It keeps the rules of `connect()` (the key's shape, https or localhost) and never repeats the key
// or the address in its answer. Against the strict mock of the public API (tests/contract/mock).
import type {
  ICredentialsDecrypted,
  ICredentialTestFunctions,
  INodeTypeDescription,
} from "n8n-workflow";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MockLevyrail, mockKey } from "../../../tests/contract/mock/server.js";
import { Levyrail, LevyrailConnector } from "../src/index.js";

const AGENT = mockKey("agent", 1);
const HUMAN = mockKey("human", 1);
// the shape the node accepts (`lr_test_…`), which the mock does not know: the API answers 401
const UNKNOWN = "lr_test_unknown-key-never-issued";

let mock: MockLevyrail;
let baseUrl: string;
beforeAll(async () => {
  mock = new MockLevyrail();
  baseUrl = await mock.start();
});
afterAll(async () => {
  await mock.stop();
});
beforeEach(() => {
  mock.requests.length = 0;
});

/** What the two nodes share: the description that names the check, and the check itself. */
interface Tested {
  readonly description: INodeTypeDescription;
  readonly methods: {
    readonly credentialTest: {
      readonly levyrailApiTest: (
        this: ICredentialTestFunctions,
        credential: ICredentialsDecrypted,
      ) => Promise<{ status: "OK" | "Error"; message: string }>;
    };
  };
}

const check = async (data: Record<string, unknown>, node: Tested) => {
  const credential = { id: "c1", name: "Levyrail API", type: "levyrailApi", data };
  return await node.methods.credentialTest.levyrailApiTest.call(
    {} as ICredentialTestFunctions,
    credential as ICredentialsDecrypted,
  );
};

describe.each<[string, Tested]>([
  ["Levyrail", new Levyrail()],
  ["LevyrailConnector", new LevyrailConnector()],
])("the credential test of the %s node", (_name, node) => {
  it("is named by the credential entry of its description (testedBy)", () => {
    expect(node.description.credentials).toEqual([
      { name: "levyrailApi", required: true, testedBy: "levyrailApiTest" },
    ]);
  });

  it.each([
    ["an agent key", AGENT],
    ["a human key", HUMAN],
  ])("accepts %s with one GET /v1/usage, no body, the key as the bearer", async (_k, key) => {
    const result = await check({ baseUrl, apiKey: key }, node);
    expect(result.status).toBe("OK");
    expect(mock.requests).toHaveLength(1);
    const [seen] = mock.requests;
    expect(seen?.method).toBe("GET");
    expect(seen?.path).toBe("/v1/usage");
    expect(seen?.headers["authorization"]).toBe(`Bearer ${key}`);
    expect(seen?.body === undefined || seen.body === null || seen.body === "").toBe(true);
    expect(JSON.stringify(result)).not.toContain(key);
  });

  it("a key the API refuses is an Error that says 401 and never repeats the key", async () => {
    const result = await check({ baseUrl, apiKey: UNKNOWN }, node);
    expect(result.status).toBe("Error");
    expect(result.message).toMatch(/refused the key \(401\)/);
    expect(JSON.stringify(result)).not.toContain(UNKNOWN);
    expect(mock.requests).toHaveLength(1);
  });

  it.each([
    ["a key of the wrong shape", { baseUrl, apiKey: "sk_live_not_a_levyrail_key" }],
    ["no key", { baseUrl, apiKey: "" }],
    ["a key that is not text", { baseUrl, apiKey: 5 }],
    ["an address that is not https", { baseUrl: "http://example.com", apiKey: AGENT }],
    ["an address with a password", { baseUrl: "https://user:pw@example.com", apiKey: AGENT }],
    ["no address", { apiKey: AGENT }],
  ])(
    "%s is an Error before anything is sent, and the answer repeats neither value",
    async (_n, data) => {
      const result = await check(data, node);
      expect(result.status).toBe("Error");
      expect(mock.requests).toHaveLength(0);
      for (const secret of ["sk_live_not_a_levyrail_key", AGENT, "user:pw", "example.com"])
        expect(JSON.stringify(result)).not.toContain(secret);
    },
  );

  it("an API that fails is an Error naming the status and code, not the key", async () => {
    // its own mock: the faults it spoils must not reach the other cases
    const failing = new MockLevyrail();
    const url = await failing.start();
    try {
      failing.inject({ match: /GET \/v1\/usage/, fault: "503", times: 10 });
      const result = await check({ baseUrl: url, apiKey: AGENT }, node);
      expect(result.status).toBe("Error");
      expect(result.message).toMatch(/503/);
      expect(JSON.stringify(result)).not.toContain(AGENT);
      expect(JSON.stringify(result)).not.toContain(url);
    } finally {
      await failing.stop();
    }
  });

  it("an address nobody answers is an Error without the address", async () => {
    const result = await check({ baseUrl: "http://127.0.0.1:1", apiKey: AGENT }, node);
    expect(result.status).toBe("Error");
    expect(JSON.stringify(result)).not.toContain(AGENT);
    expect(JSON.stringify(result)).not.toContain("127.0.0.1:1");
  });
});
