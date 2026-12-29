// Get Confirmations (ADR-034 §7, spec §6.6j): one receipt's list, an action's or a verification's,
// as the API gives it. Two keys of two tenants: each asks for itself.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Levyrail } from "../src/index.js";
import { runNode } from "./context.js";

const [KEY_A, KEY_B] = ["A", "B"].map((c) => "lr_test_abcd1234_" + c.repeat(43)) as [
  string,
  string,
];
const ID = "01900000-0000-7000-8000-000000000001";
const LIST = {
  data: [{ id: ID, receipt_id: ID, receipt_version: 1, as: "client", withdraws: null }],
  state: [{ confirmation_id: ID, as: "client", status: "active" }],
};

let api: Server;
let baseUrl: string;
const seen: { call: string; key: string | undefined }[] = [];
beforeAll(async () => {
  api = createServer((req, res) => {
    const key = req.headers.authorization?.replace("Bearer ", "");
    seen.push({ call: `${req.method ?? ""} ${req.url ?? ""}`, key });
    const ok = key === KEY_A;
    res.writeHead(ok ? 200 : 404, {
      "Content-Type": ok ? "application/json" : "application/problem+json",
    });
    res.end(JSON.stringify(ok ? LIST : { code: "not_found", status: 404, retryable: false }));
  });
  await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${String((api.address() as AddressInfo).port)}`;
});
afterAll(() => new Promise((r) => api.close(r)));
beforeEach(() => {
  seen.length = 0;
});

const run = (item: Record<string, unknown>, apiKey = KEY_A) =>
  runNode({
    baseUrl,
    apiKey,
    items: [{ operation: "getConfirmations", ...item }],
    continueOnFail: true,
  });

describe("Get Confirmations", () => {
  it.each([
    [{ actionId: ID }, "actions"],
    [{ receiptOf: "action", actionId: ID, verificationId: "left over" }, "actions"],
    [{ receiptOf: "verification", verificationId: ID, actionId: "left over" }, "verifications"],
  ])("%j reads that receipt's list, untouched", async (item, path) => {
    expect(await run(item)).toEqual([LIST]);
    expect(seen).toEqual([{ call: `GET /v1/${path}/${ID}/confirmations`, key: KEY_A }]);
  });

  it("another tenant's key gets the API's 404, and the error has no key and no list", async () => {
    const out = await run({ actionId: ID }, KEY_B);
    expect(out).toMatchObject([
      { error: { code: "not_found", status: 404, outcome_unknown: false, idempotency_key: null } },
    ]);
    expect(JSON.stringify(out)).not.toContain(KEY_B);
    expect(seen.map((s) => s.key)).toEqual([KEY_B]);
  });

  it("refuses an id that is no UUID and another kind of receipt, and sends nothing", async () => {
    for (const [item, field] of [
      [{ actionId: "../x" }, "actionId"],
      [{ receiptOf: "verification", verificationId: "../x" }, "verificationId"],
      [{ receiptOf: "org", actionId: ID }, "receiptOf"],
    ] as const)
      expect(await run(item)).toMatchObject([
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
            (show.operation as string[] | undefined)?.includes("getConfirmations") === true &&
            (show.receiptOf === undefined || show.receiptOf.includes(receiptOf))
          );
        })
        .map((p) => p.name);
    expect(shown("action")).toEqual(["receiptOf", "actionId"]);
    expect(shown("verification")).toEqual(["receiptOf", "verificationId"]);
  });

  it("the operation says which side and never who, and that a confirmation verifies nothing", () => {
    const options = new Levyrail().description.properties[0]?.options as {
      value: string;
      description?: string;
    }[];
    const words = options.find((o) => o.value === "getConfirmations")?.description;
    expect(words).toContain("verifies nothing");
    expect(words).toContain("Which side");
    expect(words).not.toMatch(/\bwho\b/i);
  });
});
