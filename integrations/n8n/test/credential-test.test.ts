// The credential check n8n runs when a connection is saved (#2033 part 2): one `GET /v1/usage` with
// the key (C3, ops #4 8041363804), through the node's `credentialTest` method named by `testedBy`.
// It keeps the rules of `connect()` (the key's shape, https or localhost) and never repeats the key
// or the address in its answer. Against the strict mock of the public API (tests/contract/mock).
import type {
  ICredentialsDecrypted,
  ICredentialTestFunctions,
  INodeTypeDescription,
} from "n8n-workflow";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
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

/** A server of the test: what it is asked, and what it answers. Stopped after each case. */
const servers: Server[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    await new Promise((resolve) => s.close(resolve));
  }
});
const serve = async (
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ url: string; seen: IncomingMessage[] }> => {
  const seen: IncomingMessage[] = [];
  const server = createServer((req, res) => {
    seen.push(req);
    handler(req, res);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`, seen };
};
const problem = (res: ServerResponse, status: number, body: Record<string, unknown>) => {
  res.writeHead(status, { "content-type": "application/problem+json" });
  res.end(JSON.stringify(body));
};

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
    [
      "a key of the wrong shape",
      () => ({ baseUrl, apiKey: "sk_live_not_a_levyrail_key" }),
      /documented shape/,
    ],
    ["no key", () => ({ baseUrl, apiKey: "" }), /documented shape/],
    ["a key that is not text", () => ({ baseUrl, apiKey: 5 }), /documented shape/],
    [
      "an address that is not https",
      () => ({ baseUrl: "http://example.com", apiKey: AGENT }),
      /must be https/,
    ],
    [
      "an address with a password",
      () => ({ baseUrl: "https://user:pw@example.com", apiKey: AGENT }),
      /must be https/,
    ],
    ["no address", () => ({ apiKey: AGENT }), /must be https/],
  ])("%s is refused with its own message before anything is sent", async (_n, data, message) => {
    const fetched = vi.spyOn(globalThis, "fetch");
    try {
      const result = await check(data(), node);
      expect(result.status).toBe("Error");
      expect(result.message).toMatch(message);
      expect(fetched).not.toHaveBeenCalled();
      expect(mock.requests).toHaveLength(0);
      for (const secret of ["sk_live_not_a_levyrail_key", AGENT, "user:pw", "example.com"])
        expect(JSON.stringify(result)).not.toContain(secret);
    } finally {
      fetched.mockRestore();
    }
  });

  it.each([
    [
      "the Authorization header",
      (req: IncomingMessage) =>
        `bad ${req.headers.authorization ?? ""} host ${req.headers.host ?? ""}\n<b>x</b>`,
    ],
    ["the bare key", () => AGENT],
    [
      "the host and markup, without the key",
      (req: IncomingMessage) => `at ${req.headers.host ?? ""} <b>x</b>`,
    ],
  ])("a code that reflects %s is not repeated in the answer", async (_n, reflect) => {
    const { url } = await serve((req, res) => {
      problem(res, 400, { type: "about:blank", title: "bad", status: 400, code: reflect(req) });
    });
    const result = await check({ baseUrl: url, apiKey: AGENT }, node);
    expect(result.status).toBe("Error");
    expect(result.message).toMatch(/400/);
    const text = JSON.stringify(result);
    for (const leaked of [AGENT, url, "127.0.0.1", "<b>", "\\n"])
      expect(text).not.toContain(leaked);
  });

  it("a code of the known shape is named", async () => {
    const { url } = await serve((_req, res) => {
      problem(res, 403, { type: "about:blank", title: "no", status: 403, code: "forbidden_scope" });
    });
    const result = await check({ baseUrl: url, apiKey: AGENT }, node);
    expect(result.message).toMatch(/403 \(forbidden_scope\)/);
  });

  it("one request only, even when the API says to try again later", async () => {
    const { url, seen } = await serve((_req, res) => {
      res.writeHead(503, { "retry-after": "1" });
      res.end();
    });
    const result = await check({ baseUrl: url, apiKey: AGENT }, node);
    expect(result.status).toBe("Error");
    expect(result.message).toMatch(/503/);
    expect(seen).toHaveLength(1);
  });

  it("gives up on an API that never answers after 10 seconds, one request", async () => {
    const { url, seen } = await serve(() => undefined);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let done = false;
    const pending = check({ baseUrl: url, apiKey: AGENT }, node).then((r) => {
      done = true;
      return r;
    });
    // not vi.waitFor: with fake timers it moves the clock itself
    for (let i = 0; i < 400 && seen.length === 0; i++)
      await new Promise((resolve) => setImmediate(resolve));
    expect(seen).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const result = await pending;
    expect(result.status).toBe("Error");
    expect(result.message).toMatch(/could not be reached/);
    expect(seen).toHaveLength(1);
  });

  it.each([
    ["an empty 200", (res: ServerResponse) => res.writeHead(200).end("{}")],
    ["a 204", (res: ServerResponse) => res.writeHead(204).end()],
  ])("%s is not the Levyrail API: an Error", async (_n, answer) => {
    const { url } = await serve((_req, res) => {
      answer(res);
    });
    const result = await check({ baseUrl: url, apiKey: AGENT }, node);
    expect(result.status).toBe("Error");
    expect(result.message).toMatch(/does not look like the Levyrail API/);
  });

  it.each([
    ["actions: null", '{"actions":null}'],
    ["actions: 5", '{"actions":5}'],
    ["actions: a string", '{"actions":"x"}'],
    ["actions: an array", '{"actions":[]}'],
    ["actions: an empty object", '{"actions":{}}'],
    ["actions without a number for used", '{"actions":{"limit":100,"used":"3"}}'],
    ["actions without a number for limit", '{"actions":{"limit":null,"used":3}}'],
  ])("a 2xx with %s is not the Levyrail API either (C10 T13)", async (_n, body) => {
    const { url } = await serve((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" }).end(body);
    });
    const result = await check({ baseUrl: url, apiKey: AGENT }, node);
    expect(result.status).toBe("Error");
    expect(result.message).toMatch(/does not look like the Levyrail API/);
  });

  it("an address nobody answers is an Error without the address", async () => {
    const result = await check({ baseUrl: "http://127.0.0.1:1", apiKey: AGENT }, node);
    expect(result.status).toBe("Error");
    expect(JSON.stringify(result)).not.toContain(AGENT);
    expect(JSON.stringify(result)).not.toContain("127.0.0.1:1");
  });
});
