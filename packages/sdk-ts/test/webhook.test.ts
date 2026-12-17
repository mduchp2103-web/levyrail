// verifyWebhook (ADR-028 §2.4, spec §4.19, AC-S1) against the shared vectors of
// tests/contract/fixtures/webhooks/vectors.json (test secrets only, made by generate_vectors.py),
// which the Python SDK passes too: Standard Webhooks' published vector, two secrets during a
// replacement, the 5-minute bound, a changed byte, and the body checks.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { verifyWebhook, WEBHOOK_SCHEMA, WEBHOOK_TOLERANCE_SECONDS } from "../src/index.js";

interface Case {
  readonly name: string;
  readonly headers: Record<string, string>;
  readonly body?: string;
  readonly body_base64?: string;
  readonly secrets: string[];
  readonly now: number;
  readonly expect: { readonly ok: boolean; readonly reason?: string };
}
const CASES = (
  JSON.parse(
    readFileSync(
      new URL("../../../tests/contract/fixtures/webhooks/vectors.json", import.meta.url),
      "utf8",
    ),
  ) as { cases: Case[] }
).cases;
const bodyOf = (c: Case): string | Uint8Array =>
  c.body_base64 === undefined ? (c.body ?? "") : Buffer.from(c.body_base64, "base64");
const run = (c: Case, headers: Case["headers"] | Headers = c.headers) =>
  verifyWebhook(headers, bodyOf(c), { secrets: c.secrets, now: new Date(c.now * 1000) });

describe("the shared vectors", () => {
  it("hold at least the cases AC-S1 names", () => {
    const names = CASES.map((c) => c.name).join("\n");
    for (const s of ["published vector", "old secret", "300 seconds and 1 old", "byte"])
      expect(names, s).toContain(s);
  });

  it.each(CASES.map((c) => [c.name, c] as const))("%s", async (_, c) => {
    const r = await run(c);
    expect(r.ok).toBe(c.expect.ok);
    if (!r.ok) expect(r.reason).toBe(c.expect.reason);
    else {
      expect(r.id).toBe(c.headers["webhook-id"] ?? c.headers["Webhook-Id"]);
      expect(r.event.schema).toBe(WEBHOOK_SCHEMA);
      expect(r.event.id).toBe(r.id);
    }
  });

  it("gives the same answer for a fetch Headers object and for a string body", async () => {
    for (const c of CASES) {
      const r = await run(c, new Headers(c.headers));
      expect(r.ok, c.name).toBe(c.expect.ok);
      if (c.body !== undefined) {
        const bytes = await verifyWebhook(c.headers, new TextEncoder().encode(c.body), {
          secrets: c.secrets,
          now: new Date(c.now * 1000),
        });
        expect(bytes, c.name).toEqual(await run(c));
      }
    }
  });
});

describe("verifyWebhook", () => {
  const valid = CASES.find((c) => c.name === "a v1 event signed with the secret");
  if (valid === undefined) throw new Error("vector missing");

  it("returns the timestamp and the parsed event", async () => {
    const r = await run(valid);
    expect(r).toMatchObject({ ok: true, timestamp: valid.now });
    if (r.ok) expect(r.event.type).toBe("action.execution");
  });

  it("refuses at 5 minutes and 1 second by default, and honours another tolerance", async () => {
    expect(WEBHOOK_TOLERANCE_SECONDS).toBe(300);
    const at = (s: number, toleranceSeconds?: number) =>
      verifyWebhook(valid.headers, bodyOf(valid), {
        secrets: valid.secrets,
        now: new Date((valid.now + s) * 1000),
        ...(toleranceSeconds === undefined ? {} : { toleranceSeconds }),
      });
    expect((await at(301)).ok).toBe(false);
    expect((await at(301, 400)).ok).toBe(true);
    expect((await at(61, 60)).ok).toBe(false);
  });

  it("throws for no secret or a malformed one, never for what a sender sent", async () => {
    const call = (secrets: string[]) =>
      verifyWebhook(valid.headers, bodyOf(valid), { secrets, now: new Date(valid.now * 1000) });
    await expect(call([])).rejects.toThrow(RangeError);
    await expect(call(["whsec_not base64"])).rejects.toThrow(RangeError);
    await expect(call(["whsec_" + Buffer.alloc(16).toString("base64")])).rejects.toThrow(
      RangeError,
    );
    await expect(
      verifyWebhook({ "webhook-signature": "v1,@@@", "webhook-id": "x" }, "{", {
        secrets: valid.secrets,
      }),
    ).resolves.toEqual({ ok: false, reason: "missing_headers" });
  });
});

describe("review fixes", () => {
  const valid = CASES.find((c) => c.name === "a v1 event signed with the secret");
  if (valid === undefined) throw new Error("vector missing");

  it("refuses a tolerance that is not a whole non-negative number", async () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5])
      await expect(
        verifyWebhook(valid.headers, bodyOf(valid), {
          secrets: valid.secrets,
          now: new Date(valid.now * 1000 + 99_999_000),
          toleranceSeconds: bad,
        }),
      ).rejects.toThrow(RangeError);
  });

  it("a timestamp with a trailing newline is bad_timestamp", async () => {
    const headers = {
      ...valid.headers,
      "webhook-timestamp": `${valid.headers["webhook-timestamp"]}\n`,
    };
    expect(await run(valid, headers)).toEqual({ ok: false, reason: "bad_timestamp" });
  });
});
