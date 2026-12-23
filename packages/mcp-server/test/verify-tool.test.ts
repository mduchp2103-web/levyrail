// `verify` and `get_verification` (agent-discovery §3.1–§3.3, ADR-032): one fixed line, then the
// API's JSON. The server sets tier lite, wait sync and source mcp; the model gives since. Every
// line but VERIFIED says "not confirmed" and never invites the write again (rule 5), and no line
// carries content from the write.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { LevyrailError, LevyrailNetworkError, type LevyrailClient } from "@levyrail/sdk";
import { createServer, INSTRUCTIONS, verificationLine } from "../src/server.js";

const KEY = "lr_test_abcd1234_" + "K".repeat(43);
const VID = "3f2c9d1e-5b7a-4c80-9a21-0d4e6f8a1b2c";
const SINCE = "2026-12-23T11:59:00.000Z";
const ARGS = {
  type: "notion.create_page",
  expected: { title: "Secret launch plan" },
  object_id: "page-1",
  since: SINCE,
};

interface Result {
  readonly isError?: boolean;
  readonly content: readonly { readonly text: string }[];
}
function stub(verify: () => Promise<unknown>, get: () => Promise<unknown> = verify) {
  const sent: { body: unknown; options: unknown }[] = [];
  const read: string[] = [];
  const sdk = {
    verify: (body: unknown, options: unknown) => {
      sent.push({ body, options });
      return verify();
    },
    getVerification: (id: string) => {
      read.push(id);
      return get();
    },
  } as unknown as LevyrailClient;
  return { sdk, sent, read };
}
async function connect(sdk: LevyrailClient) {
  const server = createServer(sdk, { apiKey: KEY });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}
const call = async (c: Client, name: string, args: Record<string, unknown>) =>
  (await c.callTool({ name, arguments: args })) as unknown as Result;
const done = (verdict: string, code: string | null = null, failed: string | null = null) => ({
  verification_id: VID,
  state: "done",
  type: "notion.create_page",
  verdict,
  code,
  failed,
});

describe("verify", () => {
  it("sends lite, sync and source mcp, maps object_id, and makes one key per call", async () => {
    const { sdk, sent } = stub(() => Promise.resolve(done("VERIFIED")));
    const c = await connect(sdk);
    await call(c, "verify", ARGS);
    await call(c, "verify", { ...ARGS, idempotency_key: "mine", account: VID });
    expect(sent[0]?.body).toEqual({
      type: "notion.create_page",
      expected: { title: "Secret launch plan" },
      since: SINCE,
      tier: "lite",
      wait: "sync",
      external: { source: "mcp" },
      object: { id: "page-1" },
    });
    const k0 = (sent[0]?.options as { idempotencyKey: string }).idempotencyKey;
    expect(k0).toMatch(/^[0-9a-f-]{36}$/);
    expect(sent[1]?.options).toEqual({ idempotencyKey: "mine" });
    expect((sent[1]?.body as { account: string }).account).toBe(VID);
  });

  it("refuses since missing, tier or source from the model, and a tenant field", async () => {
    const { sdk, sent } = stub(() => Promise.resolve(done("VERIFIED")));
    const c = await connect(sdk);
    const noSince = Object.fromEntries(Object.entries(ARGS).filter(([k]) => k !== "since"));
    const unicodeDigits = { ...ARGS, since: "\u0662\u0660\u0662\u0666-12-23T11:59:00.000Z" };
    const proto = { ...ARGS, expected: JSON.parse('{"__proto__": 1}') as unknown };
    for (const bad of [
      noSince,
      { ...ARGS, tier: "full" },
      { ...ARGS, org_id: VID },
      unicodeDigits,
      proto,
    ])
      expect((await call(c, "verify", bad)).isError).toBe(true);
    expect(sent).toHaveLength(0);
  });

  it.each([
    [
      done("VERIFIED"),
      `[levyrail] VERIFIED notion.create_page (verification ${VID}). The signed receipt follows: get_verification ${VID}.`,
    ],
    [
      done("MISMATCH", "title", "title"),
      "[levyrail] MISMATCH notion.create_page: the title differs at the source. Not confirmed. Correct it with an update, or report it as not done.",
    ],
    [done("NOT_FOUND", "page_not_found"), "[levyrail] NOT_FOUND notion.create_page: "],
    [
      { verification_id: VID, state: "reading", type: "notion.create_page", verdict: null },
      `[levyrail] Still reading notion.create_page (verification ${VID}). Not confirmed yet: call get_verification ${VID} later. Do not repeat the write.`,
    ],
  ])("gives the fixed line first, then the JSON", async (reply, start) => {
    const c = await connect(stub(() => Promise.resolve(reply)).sdk);
    const r = await call(c, "verify", ARGS);
    expect(r.isError).toBeUndefined();
    expect(r.content[0]?.text.startsWith(start)).toBe(true);
    expect(JSON.parse(r.content[1]?.text ?? "")).toEqual(reply);
  });

  it("never says VERIFIED without a well-formed id, and never repeats content", () => {
    expect(verificationLine({ verdict: "VERIFIED", verification_id: "x" }, "a.b")).toContain(
      "Not confirmed",
    );
    const line = verificationLine(
      { ...done("MISMATCH", "Secret launch plan"), failed: "Secret launch plan" },
      "a.b",
    );
    expect(line).not.toContain("Secret");
    expect(line).toContain("Not confirmed");
  });

  it.each([
    [
      new LevyrailError({ status: 403, code: "forbidden_scope", title: "t" } as never),
      "[levyrail] This key may not verify: forbidden_scope. Not confirmed.",
    ],
    [
      new LevyrailError({ status: 422, code: "invalid_since", title: "t" } as never),
      "[levyrail] Levyrail cannot verify this: invalid_since. Not confirmed.",
    ],
    [
      new LevyrailError({ status: 429, code: "quota_exceeded", title: "t" } as never),
      "[levyrail] Verification limit reached. Not confirmed.",
    ],
    [
      new LevyrailError({ status: 404, code: "not_found", title: "t" } as never),
      "[levyrail] Levyrail cannot verify this: 404 not_found. Not confirmed.",
    ],
  ])("names a refusal in one fixed line: %s", async (e, first) => {
    const c = await connect(stub(() => Promise.reject(e)).sdk);
    const r = await call(c, "verify", { ...ARGS, idempotency_key: "k1" });
    expect(r.isError).toBe(true);
    expect(r.content[0]?.text).toBe(first);
  });

  it("an unknown outcome names the key to replay, and never invites the write again", async () => {
    const e = new LevyrailNetworkError("x" as never);
    const c = await connect(stub(() => Promise.reject(e)).sdk);
    const r = await call(c, "verify", { ...ARGS, idempotency_key: "k1" });
    expect(r.content[0]?.text).toBe(
      "[levyrail] Could not reach Levyrail (idempotency key k1). Not confirmed. Retry verify with the same idempotency key; do not repeat the write.",
    );
  });

  it("never prints the key", async () => {
    const c = await connect(stub(() => Promise.resolve({ ...done("VERIFIED"), echo: KEY })).sdk);
    const r = await call(c, "verify", ARGS);
    expect(r.content.map((x) => x.text).join("")).not.toContain(KEY);
  });
});

describe("get_verification and the instructions", () => {
  it("reads by id and gives the same line", async () => {
    const { sdk, read } = stub(() => Promise.resolve(done("VERIFIED")));
    const c = await connect(sdk);
    const r = await call(c, "get_verification", { verification_id: VID });
    expect(read).toEqual([VID]);
    expect(r.content[0]?.text).toContain("[levyrail] VERIFIED notion.create_page");
  });

  it("tells the model when to call verify, and report_result not to", async () => {
    const c = await connect(stub(() => Promise.resolve(null)).sdk);
    expect(c.getInstructions()).toBe(INSTRUCTIONS);
    const { tools } = await c.listTools();
    expect(tools.find((t) => t.name === "report_result")?.description).toContain(
      "do not also call verify for it",
    );
    const v = tools.find((t) => t.name === "verify");
    expect(v?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
  });
});
