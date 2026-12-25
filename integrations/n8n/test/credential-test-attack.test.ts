// Independent tester (C10): the credential test of the n8n nodes (#2033 part 2, `levyrailApiTest`)
// against a server that lies. The acceptance file has the happy path, a 401, reflected codes, one
// request, the 10-second wait and a dead address; this file adds what a hostile or mistaken server
// can do and what a mistyped address can reach: a redirect (the key never goes to the other
// place), a 2xx that is not the usage answer, a body that stops after its headers, a huge or
// endless body, every status with a body that tries to be repeated, and addresses that only look
// like this computer. Whatever the server does, the answer is one `Error` of fixed text (or `OK`
// only for the real usage shape), never the key, the address, a host or a word the server sent.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { ICredentialsDecrypted, ICredentialTestFunctions } from "n8n-workflow";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Levyrail, LevyrailConnector } from "../src/index.js";

const KEY = "lr_test_attack-key-0123456789";
const LEAK = "SERVER-SAID-THIS";

type Result = { status: "OK" | "Error"; message: string };
interface Tested {
  readonly methods: {
    readonly credentialTest: {
      readonly levyrailApiTest: (
        this: ICredentialTestFunctions,
        credential: ICredentialsDecrypted,
      ) => Promise<Result>;
    };
  };
}
const check = async (data: Record<string, unknown>, node: Tested): Promise<Result> =>
  await node.methods.credentialTest.levyrailApiTest.call(
    {} as ICredentialTestFunctions,
    { id: "c1", name: "Levyrail API", type: "levyrail", data } as ICredentialsDecrypted,
  );

const servers: Server[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    await new Promise((resolve) => s.close(resolve));
  }
});
const serve = async (handler: (req: IncomingMessage, res: ServerResponse) => void) => {
  const seen: IncomingMessage[] = [];
  const server = createServer((req, res) => {
    seen.push(req);
    handler(req, res);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`, seen };
};
/** What a result may never hold, whatever the server sent. */
const clean = (r: Result, ...also: string[]) => {
  const text = JSON.stringify(r);
  for (const leaked of [KEY, "127.0.0.1", LEAK, "<", "\\n", "http://", ...also])
    expect(text, leaked).not.toContain(leaked);
};

describe.each<[string, Tested]>([
  ["Levyrail", new Levyrail()],
  ["LevyrailConnector", new LevyrailConnector()],
])("the credential test of the %s node against a lying server", (_name, node) => {
  it.each([301, 302, 303, 307, 308])(
    "a %i to another place is an Error, the key goes nowhere else, one request",
    async (status) => {
      const target = await serve((_req, res) => res.writeHead(200).end('{"actions":{}}'));
      const first = await serve((_req, res) => {
        res.writeHead(status, { location: `${target.url}/v1/usage?${LEAK}` });
        res.end(LEAK);
      });
      const r = await check({ baseUrl: first.url, apiKey: KEY }, node);
      expect(r.status).toBe("Error");
      expect(first.seen).toHaveLength(1);
      expect(target.seen).toHaveLength(0); // nothing, and so no Authorization header, arrived there
      clean(r, target.url.slice(7));
    },
  );

  it("a redirect to itself, forever, is still one request", async () => {
    const first = await serve((req, res) => {
      res.writeHead(302, { location: req.url ?? "/" }).end();
    });
    const r = await check({ baseUrl: first.url, apiKey: KEY }, node);
    expect(r.status).toBe("Error");
    expect(first.seen).toHaveLength(1);
    clean(r);
  });

  it.each([
    ["an empty object", "{}"],
    ["null", "null"],
    ["an array", "[]"],
    ["a string", '"actions"'],
    ["a number", "5"],
    ["HTML", `<html>${LEAK}</html>`],
    ["plain text", LEAK],
    ["a truncated JSON", `{"actions":{"used":1`],
    ["an empty body", ""],
    ["a body of 5 MB of text", "x".repeat(5 * 1024 * 1024)],
  ])("a 200 with %s is not the Levyrail API", async (_n, body) => {
    const { url } = await serve((_req, res) => res.writeHead(200).end(body));
    const r = await check({ baseUrl: url, apiKey: KEY }, node);
    expect(r.status).toBe("Error");
    clean(r);
  });

  it.each([
    ["actions null", '{"actions":null}'],
    ["actions a number", '{"actions":5}'],
    ["actions a string", `{"actions":"${LEAK}"}`],
    ["actions an array", '{"actions":[]}'],
    ["actions an empty object", '{"actions":{}}'],
  ])(
    "a 200 whose only field is %s: what the test says, and never the server's words",
    async (_n, body) => {
      const { url } = await serve((_req, res) => {
        res.writeHead(200, { "content-type": "application/json" }).end(body);
      });
      const r = await check({ baseUrl: url, apiKey: KEY }, node);
      clean(r);
      // T13: a 2xx is the usage answer only when `actions` has numeric `limit` and `used`
      expect(r.status).toBe("Error");
    },
  );

  it.each([400, 401, 402, 403, 404, 409, 410, 413, 422, 429, 500, 502, 503, 504, 599])(
    "a %i with a body made of the key, markup and a long word names its status only",
    async (status) => {
      const { url } = await serve((req, res) => {
        res.writeHead(status, { "content-type": "application/problem+json" });
        res.end(
          JSON.stringify({
            type: `${url}/x`,
            title: `${LEAK} ${req.headers.authorization ?? ""}`,
            detail: `${KEY} <script>${LEAK}</script>`,
            status,
            code: `${KEY}-${"a".repeat(500)}`,
            instance: req.headers.host,
          }),
        );
      });
      const r = await check({ baseUrl: url, apiKey: KEY }, node);
      expect(r.status).toBe("Error");
      expect(r.message.length).toBeLessThan(200);
      clean(r, "script");
    },
  );

  it("a body that never ends after its headers is given up on at 10 seconds, one request", async () => {
    const { url, seen } = await serve((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"actions":');
      // and then nothing: the connection stays open
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let done = false;
    const pending = check({ baseUrl: url, apiKey: KEY }, node).then((r) => {
      done = true;
      return r;
    });
    for (let i = 0; i < 400 && seen.length === 0; i++)
      await new Promise((resolve) => setImmediate(resolve));
    expect(seen).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const r = await pending;
    expect(r.status).toBe("Error");
    expect(seen).toHaveLength(1);
    clean(r);
  });

  it("an endless stream of body is given up on at 10 seconds too", async () => {
    let timer: NodeJS.Timeout | undefined;
    const { url, seen } = await serve((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      timer = setInterval(() => res.write("x".repeat(65_536)), 1);
      res.on("close", () => {
        clearInterval(timer);
      });
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending = check({ baseUrl: url, apiKey: KEY }, node);
    for (let i = 0; i < 400 && seen.length === 0; i++)
      await new Promise((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(10_000);
    const r = await pending;
    clearInterval(timer);
    expect(r.status).toBe("Error");
    expect(seen).toHaveLength(1);
    clean(r);
  });

  it("a server that resets the connection, or closes it at once, is an Error without the address", async () => {
    for (const how of ["destroy", "empty-close"] as const) {
      const { url, seen } = await serve((req, res) => {
        if (how === "destroy") req.socket.destroy();
        else res.socket?.end();
      });
      const r = await check({ baseUrl: url, apiKey: KEY }, node);
      expect(r.status).toBe("Error");
      expect(seen).toHaveLength(1);
      clean(r);
    }
  });
});

describe("addresses that only look like this computer, or hide a user name, are refused before anything is sent", () => {
  it.each([
    "http://localhost.example.com",
    "http://localhost.localdomain.example",
    "http://127.0.0.1.nip.io",
    "http://127.1.2.3.example.com",
    "http://0.0.0.0",
    "http://10.0.0.1",
    "http://169.254.169.254",
    "http://[::ffff:10.0.0.1]",
    "http://localhost@evil.example",
    "http://localhost:80@evil.example",
    "https://evil.example#@localhost",
    "https://evil.example?x=1",
    "https://evil.example#frag",
    "http://evil.example/localhost",
    "ftp://localhost",
    "file:///etc/passwd",
    "javascript:alert(1)",
    "//evil.example",
    "https://",
  ])("%j", async (baseUrl) => {
    const fetched = vi.spyOn(globalThis, "fetch");
    try {
      for (const node of [new Levyrail(), new LevyrailConnector()]) {
        const r = await check({ baseUrl, apiKey: KEY }, node);
        expect(r.status).toBe("Error");
        expect(fetched).not.toHaveBeenCalled();
        clean(r, "evil", "nip.io", "169.254", "10.0.0.1");
      }
    } finally {
      fetched.mockRestore();
    }
  });
});
