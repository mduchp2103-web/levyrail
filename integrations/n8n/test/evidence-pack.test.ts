// Get Evidence Pack (ADR-034 §7, spec §6.6i): the ZIP of one receipt, an action's or a
// verification's, as the item's binary data, byte for byte. Two keys of two tenants: each asks for
// itself.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Levyrail } from "../src/index.js";
import { runNode, runNodeItems } from "./context.js";

const [KEY_A, KEY_B] = ["A", "B"].map((c) => "lr_test_abcd1234_" + c.repeat(43)) as [
  string,
  string,
];
const ID = "01900000-0000-7000-8000-00000000000a";
// no text: every byte value, and the key's own bytes, which a file keeps
const ZIP = Buffer.concat([
  Buffer.from("PK\u0003\u0004"),
  Buffer.from(Array.from({ length: 256 }, (_, i) => i)),
  Buffer.from(KEY_A),
]);

let api: Server;
let baseUrl: string;
let answer: { status: number; type: string; body: Buffer | string };
const seen: { call: string; key: string | undefined }[] = [];
const NOT_FOUND = JSON.stringify({ code: "not_found", status: 404, retryable: false });
beforeAll(async () => {
  api = createServer((req, res) => {
    const key = req.headers.authorization?.replace("Bearer ", "");
    seen.push({ call: `${req.method ?? ""} ${req.url ?? ""}`, key });
    const a =
      key === KEY_A ? answer : { status: 404, type: "application/problem+json", body: NOT_FOUND };
    res.writeHead(a.status, { "Content-Type": a.type });
    res.end(a.body);
  });
  await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${String((api.address() as AddressInfo).port)}`;
});
afterAll(() => new Promise((r) => api.close(r)));
beforeEach(() => {
  seen.length = 0;
  answer = { status: 200, type: "application/zip", body: ZIP };
});

const options = (item: Record<string, unknown>, apiKey = KEY_A) => ({
  baseUrl,
  apiKey,
  items: [{ operation: "getEvidencePack", ...item }],
  continueOnFail: true,
});

describe("Get Evidence Pack", () => {
  it.each([
    [{ actionId: ID }, "action"],
    [{ receiptOf: "verification", verificationId: ID, actionId: "left over" }, "verification"],
  ])("%j gives that receipt's ZIP as the item's file, its bytes unchanged", async (item, kind) => {
    const [out] = await runNodeItems(options(item));
    const name = `levyrail-evidence-${ID}.zip`;
    expect(out?.json).toEqual({
      receipt_of: kind,
      id: ID,
      file_name: name,
      bytes: ZIP.byteLength,
    });
    expect(Object.keys(out?.binary ?? {})).toEqual(["data"]);
    expect(out?.binary?.data).toMatchObject({ fileName: name, mimeType: "application/zip" });
    expect(Buffer.from(out?.binary?.data?.data ?? "", "base64").equals(ZIP)).toBe(true);
    expect(out?.pairedItem).toEqual({ item: 0 });
    expect(seen).toEqual([{ call: `GET /v1/${kind}s/${ID}/evidence-pack`, key: KEY_A }]);
  });

  it("another tenant's key gets the API's 404, and no file", async () => {
    const [out] = await runNodeItems(options({ actionId: ID }, KEY_B));
    expect(out?.json).toMatchObject({ error: { code: "not_found", status: 404 } });
    expect(out?.binary).toBeUndefined();
    expect(JSON.stringify(out)).not.toContain(KEY_B);
    expect(seen.map((s) => s.key)).toEqual([KEY_B]);
  });

  it("a pack that is too large, and an answer that is no ZIP, are errors and never a file", async () => {
    answer = {
      status: 413,
      type: "application/problem+json",
      body: JSON.stringify({ code: "pack_too_large", status: 413, retryable: false }),
    };
    const [large] = await runNodeItems(options({ actionId: ID }));
    expect(large?.json).toMatchObject({ error: { code: "pack_too_large", status: 413 } });
    answer = { status: 200, type: "text/html", body: "<html>" };
    const [page] = await runNodeItems(options({ actionId: ID }));
    expect(page?.json).toMatchObject({ error: { code: "invalid_response" } });
    for (const out of [large, page]) expect(out?.binary).toBeUndefined();
  });

  it("refuses an id that is no UUID and another kind of receipt, and sends nothing", async () => {
    for (const [item, field] of [
      [{ actionId: "../x" }, "actionId"],
      [{ receiptOf: "verification", verificationId: "../x" }, "verificationId"],
      [{ receiptOf: "org", actionId: ID }, "receiptOf"],
    ] as const)
      expect(await runNode(options(item))).toMatchObject([
        { error: { code: "invalid_parameter", message: expect.stringContaining(field) as string } },
      ]);
    expect(seen).toEqual([]);
  });

  it("shows one id field, the one of the receipt that is picked", () => {
    const shown = (receiptOf: string) =>
      new Levyrail().description.properties
        .filter((p) => {
          const show = p.displayOptions?.show ?? {};
          return (
            (show.operation as string[] | undefined)?.includes("getEvidencePack") === true &&
            (show.receiptOf === undefined || show.receiptOf.includes(receiptOf))
          );
        })
        .map((p) => p.name);
    expect(shown("action")).toEqual(["receiptOf", "actionId"]);
    expect(shown("verification")).toEqual(["receiptOf", "verificationId"]);
  });
});
