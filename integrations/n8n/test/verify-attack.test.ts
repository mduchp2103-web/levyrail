// ADR-032 §5 (C10, independent tester; verify.test.ts holds the acceptance cases against the strict
// mock). The node is placed after any node that writes, so its parameters come from other nodes and
// its answers from a server the user configured: neither is trusted. What is tried here: the key
// of a verification follows exactly what makes it a different verification (and not what must not:
// `wait`), is always printable ASCII without a space, and never repeats between items or executions;
// hostile parameters are refused before a request, or end as an API refusal, never as a crash or a
// request with a line of its own; and a server that answers badly (an error that reflects the key and
// the claimed text, a page of HTML, a huge body, a reset after the request) never puts the key or the
// claimed text into an error, a log or an output, and never gets the request sent in more than the
// SDK's one retry rule.
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MockLevyrail, mockKey } from "../../../tests/contract/mock/server.js";
import { logs, runNode } from "./context.js";

const AGENT = mockKey("agent", 1);
const NOW = new Date("2026-12-23T12:00:00.000Z");
const SINCE = "2026-12-23T11:59:00.000Z";
const CLAIM = "claimed-title-77c1"; // the text the workflow claims; never to come back out

let mock: MockLevyrail;
let baseUrl: string;
beforeAll(async () => {
  mock = new MockLevyrail({ now: () => NOW, dailyVerifications: 100_000 });
  baseUrl = await mock.start();
});
afterAll(async () => {
  await mock.stop();
});

const base = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  operation: "verify",
  verifyType: "notion.create_page",
  expected: JSON.stringify({
    parent: { page_id: "01900000-0000-7000-8000-0000000000c1" },
    title: "Launch notes",
  }),
  objectId: "page-1",
  since: SINCE,
  ...over,
});
const verifyReqs = (from: number) =>
  mock.requests.slice(from).filter((r) => r.path === "/v1/verifications" && r.method === "POST");
/** The Idempotency-Key of the one verification a run sent (the header is quoted on the wire). */
const keyOf = async (item: Record<string, unknown>, executionId?: string, runIndex?: number) => {
  const from = mock.requests.length;
  await runNode({
    baseUrl,
    apiKey: AGENT,
    items: [item],
    continueOnFail: true,
    ...(executionId === undefined ? {} : { executionId }),
    ...(runIndex === undefined ? {} : { runIndex }),
  });
  const sent = verifyReqs(from);
  return sent.length === 0 ? null : (sent[0]?.headers["idempotency-key"] ?? null);
};

describe("the key of a verification (Retry On Fail must replay, anything else must not)", () => {
  it("the same parameters in the same execution give the same key; each field that makes another verification gives another", async () => {
    const same = await keyOf(base(), "exec-k1");
    expect(same).not.toBeNull();
    expect(await keyOf(base(), "exec-k1")).toBe(same);
    const different: Record<string, unknown>[] = [
      { verifyType: "notion.update_page" },
      {
        expected: JSON.stringify({
          parent: { page_id: "01900000-0000-7000-8000-0000000000c1" },
          title: "Other",
        }),
      },
      { objectId: "page-2" },
      { since: "2026-12-23T11:58:00.000Z" },
      { tier: "full" },
    ];
    const keys = new Set<string | null>([same]);
    for (const d of different) {
      const k = await keyOf(base(d), "exec-k1");
      expect(k, JSON.stringify(d)).not.toBeNull();
      expect(keys.has(k), JSON.stringify(d)).toBe(false);
      keys.add(k);
    }
    // an account named by the user is another verification too (a refused one still makes a key)
    const acct = await keyOf(base({ account: "0190a1b2-c3d4-4e5f-8a6b-7c8d9e0f1a2b" }), "exec-k1");
    expect(acct === null || !keys.has(acct)).toBe(true);
  });

  it("`wait` is not part of the key: sync and async replay one record, as the node's own text says", async () => {
    expect(await keyOf(base({ wait: "sync" }), "exec-w")).toBe(
      await keyOf(base({ wait: "async" }), "exec-w"),
    );
  });

  it("another execution, another run of the node in a loop, or another item: another key", async () => {
    const a = await keyOf(base(), "exec-a");
    expect(await keyOf(base(), "exec-b")).not.toBe(a);
    expect(await keyOf(base(), "exec-a", 1)).not.toBe(a);
    const from = mock.requests.length;
    await runNode({
      baseUrl,
      apiKey: AGENT,
      items: [base(), base(), base()],
      executionId: "exec-i",
    });
    const keys = verifyReqs(from).map((r) => r.headers["idempotency-key"]);
    expect(keys).toHaveLength(3);
    expect(new Set(keys).size).toBe(3);
  });

  it("whatever the parameters are, a key that is sent is printable ASCII without a space, at most 255 long", async () => {
    const hostile = [
      "caf\u00e9 \u2603 \u202e", "a\r\nX-Evil: 1", "a b", "\u0000", "x".repeat(5000), "__proto__", "'\"<>&`$(){}",
    ]; // prettier-ignore
    for (const h of hostile) {
      for (const field of ["verifyType", "objectId", "account", "since"]) {
        const from = mock.requests.length;
        await runNode({
          baseUrl,
          apiKey: AGENT,
          items: [base({ [field]: h })],
          continueOnFail: true,
        });
        for (const r of verifyReqs(from)) {
          const key = String(r.headers["idempotency-key"]).replace(/^"|"$/g, "");
          expect(key, field).toMatch(/^[\x21-\x7e]{1,255}$/);
          // no header of the request was injected from a parameter
          expect(Object.keys(r.headers).filter((n) => /^x-evil$/i.test(n))).toEqual([]);
        }
      }
    }
  });
});

describe("a key the user gives", () => {
  it("is used as given when it is 1 to 255 characters from ! to ~, and refused before any request otherwise", async () => {
    const good = ["a", "k-1", "n8n/run:7", "~!", "x".repeat(255)];
    for (const key of good) {
      const from = mock.requests.length;
      await runNode({ baseUrl, apiKey: AGENT, items: [base({ idempotencyKey: key })], continueOnFail: true }); // prettier-ignore
      expect(verifyReqs(from).map((r) => String(r.headers["idempotency-key"]).replace(/^"|"$/g, ""))).toEqual([key]); // prettier-ignore
    }
    const bad = [
      "a b",
      " a",
      "a ",
      "caf\u00e9",
      "a\r\nX-Evil: 1",
      "a\tb",
      "x".repeat(256),
      "\u007f",
      "\u0000",
    ];
    for (const key of bad) {
      const from = mock.requests.length;
      const [out] = await runNode({ baseUrl, apiKey: AGENT, items: [base({ idempotencyKey: key })], continueOnFail: true }); // prettier-ignore
      expect((out?.error as { code: string }).code, JSON.stringify(key)).toBe("invalid_parameter");
      expect(verifyReqs(from), JSON.stringify(key)).toHaveLength(0);
    }
  });
});

describe("hostile parameters never crash the node or reach the wire as a second request", () => {
  it("each is a refusal or an API refusal, as an item with continueOnFail, and at most one POST per item", async () => {
    const odd: unknown[] = [
      null,
      undefined,
      5,
      true,
      [],
      {},
      ["a"],
      "",
      " ",
      "\n",
      "x".repeat(100_000),
    ];
    for (const v of odd) {
      for (const field of ["verifyType", "expected", "objectId", "since", "tier", "wait"]) {
        const from = mock.requests.length;
        const out = await runNode({
          baseUrl,
          apiKey: AGENT,
          items: [base({ [field]: v })],
          continueOnFail: true,
        });
        expect(out, `${field}=${String(v).slice(0, 10)}`).toHaveLength(1);
        expect(verifyReqs(from).length).toBeLessThanOrEqual(1);
        const text = JSON.stringify(out);
        expect(text).not.toContain(AGENT);
      }
    }
  });

  it("expected as JSON text with __proto__, a deep tree and a huge string: refused or answered, never a pollution", async () => {
    const deep = (n: number): string => `${'{"a":'.repeat(n)}1${"}".repeat(n)}`;
    for (const expected of [
      '{"__proto__":{"polluted":true},"title":"x"}',
      deep(200),
      JSON.stringify({ title: "y".repeat(2_000_000) }),
    ]) {
      const out = await runNode({
        baseUrl,
        apiKey: AGENT,
        items: [base({ expected })],
        continueOnFail: true,
      });
      expect(out).toHaveLength(1);
    }
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
  });

  it("one bad item among good ones is its own item: order kept, the good ones answered", async () => {
    const out = await runNode({
      baseUrl,
      apiKey: AGENT,
      items: [
        base({ objectId: "page-1" }),
        base({ expected: "[1]" }),
        base({ objectId: "page-2" }),
      ],
      continueOnFail: true,
      executionId: "exec-mix",
    });
    expect(out).toHaveLength(3);
    expect(out[0]).toMatchObject({ type: "notion.create_page" });
    expect(out[1]).toHaveProperty("error");
    expect(out[2]).toMatchObject({ type: "notion.create_page" });
  });
});

/** A server that answers `POST /v1/verifications` as the case says, and counts what it was sent. */
const hostile = async (
  answer: (reqBody: string, headers: IncomingHttpHeaders) => { status: number; body: string; type?: string } | "reset", // prettier-ignore
) => {
  const seen: { body: string; key: string | undefined }[] = [];
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => {
      body += c.toString();
    });
    req.on("end", () => {
      seen.push({ body, key: String(req.headers["idempotency-key"]) });
      const a = answer(body, req.headers);
      if (a === "reset") {
        req.socket.destroy();
        return;
      }
      res.writeHead(a.status, { "content-type": a.type ?? "application/json" });
      res.end(a.body);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  return {
    url,
    seen,
    close: () =>
      new Promise<void>((r) => {
        server.close(() => {
          r();
        });
      }),
  };
};

describe("a server that answers badly", () => {
  const claimed = base({
    expected: JSON.stringify({
      parent: { page_id: "01900000-0000-7000-8000-0000000000c1" },
      title: CLAIM,
    }),
  });
  const run = async (url: string) => {
    const before = logs.length;
    let outcome: string;
    try {
      const out = await runNode({ baseUrl: url, apiKey: AGENT, items: [claimed], continueOnFail: true, executionId: "exec-h" }); // prettier-ignore
      outcome = JSON.stringify(out);
    } catch (e) {
      const err = e as { message?: string; description?: unknown; cause?: unknown; stack?: string };
      outcome = `${String(err.message)} ${JSON.stringify(err.description)} ${String(err.cause)} ${err.stack ?? ""}`; // prettier-ignore
    }
    return `${outcome} ${logs.slice(before).join(" ")}`;
  };

  it("an error that reflects the key and the claimed text, a page of HTML, a huge body, a reset: none puts either into an error, a log or an output", async () => {
    const cases: [
      string,
      (
        b: string,
        h: IncomingHttpHeaders,
      ) => { status: number; body: string; type?: string } | "reset",
    ][] = [
      ["reflects", (b, h) => ({ status: 422, body: JSON.stringify({ code: "validation_failed", message: `bad ${String(h.authorization)} ${b}` }) })], // prettier-ignore
      ["reflects in 500", (b, h) => ({ status: 500, body: JSON.stringify({ code: "internal", message: `${String(h.authorization)} ${b}` }) })], // prettier-ignore
      ["html", (b, h) => ({ status: 502, type: "text/html", body: `<html>${String(h.authorization)} ${b}</html>` })], // prettier-ignore
      ["huge", (b, h) => ({ status: 400, body: `${String(h.authorization)}${b}`.repeat(20_000) })],
      ["200 reflecting", (b, h) => ({ status: 200, body: JSON.stringify({ verification_id: "x", note: `${String(h.authorization)} ${b}` }) })], // prettier-ignore
      ["not json", () => ({ status: 200, body: "not json at all" })],
      ["reset", () => "reset"],
    ];
    for (const [name, answer] of cases) {
      const h = await hostile(answer);
      try {
        const text = await run(h.url);
        expect(text, name).not.toContain(AGENT);
        // a 2xx is the reply untouched (the node's rule): a server that reflects the claim into a
        // success body is the server's own reply, and the key in it is redacted all the same
        if (name !== "200 reflecting") expect(text, name).not.toContain(CLAIM);
        // the request is sent at most as the SDK's retry rule allows, always with the same key and body
        expect(h.seen.length, name).toBeLessThanOrEqual(4);
        expect(new Set(h.seen.map((s) => s.key)).size, name).toBeLessThanOrEqual(1);
        expect(new Set(h.seen.map((s) => s.body)).size, name).toBeLessThanOrEqual(1);
      } finally {
        await h.close();
      }
    }
  }, 120_000);
});
