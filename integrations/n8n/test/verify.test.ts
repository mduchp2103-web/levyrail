// The node's Verify and Get Verification operations (ADR-032 §5, "the node's operation Verify,
// placed after any node that writes") against the strict mock of the public API, through the
// stand-in for n8n's execute context. Two keys of one org (the mock has one), so one principal's
// verification is never another's; the key is in no output and no error.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { NodeApiError } from "n8n-workflow";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MockLevyrail, mockKey } from "../../../tests/contract/mock/server.js";
import { Levyrail } from "../src/index.js";
import { runNode } from "./context.js";

const AGENT = mockKey("agent", 1);
const OTHER = mockKey("agent", 2);
const NOW = new Date("2026-12-23T12:00:00.000Z");
const SINCE = "2026-12-23T11:59:00.000Z";

let mock: MockLevyrail;
let baseUrl: string;
const seen: string[] = [];
beforeAll(async () => {
  mock = new MockLevyrail({ now: () => NOW, dailyVerifications: 1000 });
  baseUrl = await mock.start();
});
afterAll(async () => {
  await mock.stop();
  // the key scan: no output or error text of this file carries either key
  const all = seen.join("\n");
  expect(all).not.toContain(AGENT);
  expect(all).not.toContain(OTHER);
});

const verify = (objectId: string, extra: Record<string, unknown> = {}) => ({
  operation: "verify",
  verifyType: "notion.create_page",
  expected: JSON.stringify({
    parent: { page_id: "01900000-0000-7000-8000-0000000000c1" },
    title: "Launch notes",
  }),
  objectId,
  since: SINCE,
  ...extra,
});
const run = async (
  items: Record<string, unknown>[],
  o: { key?: string; executionId?: string; cof?: boolean } = {},
) => {
  const out = await runNode({
    baseUrl,
    apiKey: o.key ?? AGENT,
    items,
    continueOnFail: o.cof ?? false,
    ...(o.executionId === undefined ? {} : { executionId: o.executionId }),
  });
  seen.push(JSON.stringify(out));
  return out;
};
const sentFrom = (from: number) =>
  mock.requests.slice(from).filter((r) => r.path.startsWith("/v1/verifications"));

describe("the node's description", () => {
  const props = new Levyrail().description.properties;
  it("Verify and Get Verification are operations, and no field names a tenant", () => {
    const op = props.find((p) => p.name === "operation");
    const values = (op?.options ?? []).map((o) => (o as { value: string }).value);
    expect(values).toEqual(expect.arrayContaining(["verify", "getVerification"]));
    const verifyFields = props.filter((p) =>
      (p.displayOptions?.show?.operation ?? []).includes("verify"),
    );
    expect(
      verifyFields.map((f) => f.name).filter((n) => /org|client|agent|tenant/i.test(n)),
    ).toEqual([]);
  });
});

describe("Verify", () => {
  it("sends one POST /v1/verifications with source n8n and the execution as action_id, and gives the verdict", async () => {
    const from = mock.requests.length;
    const [out] = await run([verify("page-1")], { executionId: "exec-v1" });
    expect(out).toMatchObject({ state: "done", verdict: "VERIFIED", type: "notion.create_page" });
    const sent = sentFrom(from);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.method).toBe("POST");
    expect(sent[0]?.body).toMatchObject({
      type: "notion.create_page",
      object: { id: "page-1" },
      since: SINCE,
      tier: "lite",
      wait: "sync",
      external: { source: "n8n", action_id: "exec-v1" },
    });
    expect(sent[0]?.headers["idempotency-key"]).toMatch(/^"?n8n-[0-9a-f]{48}"?$/);
  });

  it("a verdict other than VERIFIED is a value, not an error: the workflow decides", async () => {
    const [out] = await run([verify("wrong-title-1")]);
    expect([out?.verdict, out?.code]).toEqual(["MISMATCH", "title"]);
  });

  it("Retry On Fail (the same execution, run and item) sends the same key, and the API answers the same record", async () => {
    const a = await run([verify("page-retry")], { executionId: "exec-retry" });
    const b = await run([verify("page-retry")], { executionId: "exec-retry" });
    expect(b[0]?.verification_id).toBe(a[0]?.verification_id);
    const c = await run([verify("page-retry")], { executionId: "exec-other" });
    expect(c[0]?.verification_id).not.toBe(a[0]?.verification_id);
  });

  it("two items get two keys and two verifications", async () => {
    const from = mock.requests.length;
    const out = await run([verify("page-a"), verify("page-b")]);
    const keys = sentFrom(from).map((r) => r.headers["idempotency-key"]);
    expect(new Set(keys).size).toBe(2);
    expect(out[0]?.verification_id).not.toBe(out[1]?.verification_id);
  });

  it("async answers reading; Get Verification reads the same record; another agent key gets 404", async () => {
    const [first] = await run([verify("page-async-n8n", { wait: "async" })]);
    expect(first).toMatchObject({ state: "reading", verdict: null });
    const id = String(first?.verification_id);
    const [again] = await run([{ operation: "getVerification", verificationId: id }]);
    expect(again?.verification_id).toBe(id);
    const [foreign] = await run([{ operation: "getVerification", verificationId: id }], {
      key: OTHER,
      cof: true,
    });
    expect((foreign?.error as { status: number }).status).toBe(404);
  });

  it.each([
    ["an expected that is not a JSON object", { expected: "[1]" }],
    ["a given key with a space", { idempotencyKey: "my key" }],
  ])("refuses %s before anything is sent", async (_n, extra) => {
    const from = mock.requests.length;
    const [out] = await run([verify("page-1", extra)], { cof: true });
    expect((out?.error as { code: string }).code).toBe("invalid_parameter");
    expect(sentFrom(from)).toHaveLength(0);
  });

  it("refuses a verification id that is not a UUID, before anything is sent", async () => {
    const from = mock.requests.length;
    const [out] = await run([{ operation: "getVerification", verificationId: "../actions" }], {
      cof: true,
    });
    expect((out?.error as { code: string }).code).toBe("invalid_parameter");
    expect(sentFrom(from)).toHaveLength(0);
  });

  it("an API refusal is an error with its code and outcome_unknown, and never the key", async () => {
    try {
      await run([verify("page-1", { verifyType: "notion.archive_page" })]);
      throw new Error("the node did not fail");
    } catch (e) {
      const err = e as NodeApiError;
      seen.push(`${err.message} ${String(err.description)}`);
      expect(err.message).toMatch(/^Levyrail \w+ \(4\d\d\), outcome_unknown: false/);
    }
  });
});

// the independent review of this PR: each case was red before its fix, or pins what was untested
describe("Verify: the user's own key, the caller's id and the optional fields", () => {
  it("the user's own key replays the same record in a new execution (a re-run), with no action_id", async () => {
    const from = mock.requests.length;
    const a = await run([verify("page-given", { idempotencyKey: "stable-1" })], {
      executionId: "e1",
    });
    const b = await run([verify("page-given", { idempotencyKey: "stable-1" })], {
      executionId: "e2",
    });
    expect(b[0]?.verification_id).toBe(a[0]?.verification_id);
    const sent = sentFrom(from);
    expect(sent.map((r) => r.headers["idempotency-key"])).toEqual(['"stable-1"', '"stable-1"']);
    expect((sent[0]?.body as { external: object }).external).toEqual({ source: "n8n" });
  });

  it("an execution id that is not an AsciiId is left out, never sent to be refused", async () => {
    const from = mock.requests.length;
    const [out] = await run([verify("page-space-exec")], { executionId: "e 1" });
    expect(out?.verdict).toBe("VERIFIED");
    expect((sentFrom(from)[0]?.body as { external: object }).external).toEqual({ source: "n8n" });
  });

  it("sends account and tier full when set, and no object when the id is empty", async () => {
    const from = mock.requests.length;
    await run(
      [
        verify("page-full", { tier: "full" }),
        verify("", { verifyType: "shopify.publish_product" }),
      ],
      { cof: true },
    );
    const [full, byKey] = sentFrom(from);
    expect(full?.body).toMatchObject({ tier: "full" });
    expect(byKey?.body).not.toHaveProperty("object");
    const from2 = mock.requests.length;
    await run([verify("page-acct", { account: "01900000-0000-7000-8000-0000000000aa" })], {
      cof: true,
    });
    expect(sentFrom(from2)[0]?.body).toMatchObject({
      account: "01900000-0000-7000-8000-0000000000aa",
    });
  });

  it("takes expected as an object as well as JSON text", async () => {
    const [out] = await run([
      verify("page-obj", {
        expected: {
          parent: { page_id: "01900000-0000-7000-8000-0000000000c1" },
          title: "Launch notes",
        },
      }),
    ]);
    expect(out?.verdict).toBe("VERIFIED");
  });

  it("with Continue On Fail, an API refusal is an item with its code, status and outcome_unknown", async () => {
    const [out] = await run([verify("page-1", { verifyType: "notion.archive_page" })], {
      cof: true,
    });
    expect(out?.error).toMatchObject({ status: 422, outcome_unknown: false });
  });
});

// the quickstart walk of 24/12: a refusal's `detail` (which field) did not reach the message, so a
// 422 read only "invalid_payload". Red before the fix.
describe("an API refusal keeps the API's own words", () => {
  const product = { verifyType: "shopify.publish_product", objectId: "" };
  it("the error message ends with the detail", async () => {
    const missing = JSON.stringify({ shop: "demo.myshopify.com", handle: "tee" });
    try {
      await run([verify("unused", { ...product, expected: missing })]);
      throw new Error("the node did not fail");
    } catch (e) {
      const err = e as NodeApiError;
      seen.push(`${err.message} ${String(err.description)}`);
      expect(err.message).toBe(
        "Levyrail invalid_payload (422), outcome_unknown: false: missing_field",
      );
    }
  });
});

// C4 B1 on #2137: the key is redacted before the text is cut, so a key that straddles the cut is
// never half kept. A server (the base URL is the user's) echoes the key in `detail`.
describe("a detail that echoes the key", () => {
  let echo: Server;
  let echoUrl: string;
  let detail = "";
  beforeAll(async () => {
    echo = createServer((_req, res) => {
      res.writeHead(422, { "Content-Type": "application/problem+json" });
      res.end(
        JSON.stringify({
          type: "about:blank",
          title: "t",
          status: 422,
          code: "invalid_payload",
          detail,
        }),
      );
    });
    await new Promise<void>((r) => echo.listen(0, "127.0.0.1", r));
    echoUrl = `http://127.0.0.1:${String((echo.address() as AddressInfo).port)}`;
  });
  afterAll(
    () =>
      new Promise<void>((r) => {
        echo.close(() => {
          r();
        });
      }),
  );

  const messageFor = async (d: string): Promise<string> => {
    detail = d;
    try {
      await runNode({
        baseUrl: echoUrl,
        apiKey: AGENT,
        items: [verify("page-1")],
        continueOnFail: false,
      });
    } catch (e) {
      const err = e as NodeApiError;
      return `${err.message} ${String(err.description)}`;
    }
    throw new Error("the node did not fail");
  };
  const pieces = (k: string) => Array.from({ length: k.length - 7 }, (_, i) => k.slice(i, i + 8));

  it("a key across character 200 leaves no 8-character piece of it", async () => {
    const text = await messageFor(`${"x".repeat(190)}${AGENT} tail`);
    for (const p of pieces(AGENT)) expect(text).not.toContain(p);
  });
  it("a key next to a line break is redacted too", async () => {
    const text = await messageFor(`bad\n${AGENT}\nend`);
    for (const p of pieces(AGENT)) expect(text).not.toContain(p);
    expect(text).toContain("bad [redacted] end");
  });
});
