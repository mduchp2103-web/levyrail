import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { Reporter, type X402Event, signDelivery, signature } from "../src/index.js";

const event = (tx: string): X402Event => ({
  schema: "levyrail.x402.v1",
  x402_version: 2,
  settled_at: "2027-03-04T10:15:00.000Z",
  phase: "after-handler",
  requirements: {
    scheme: "exact",
    network: "eip155:8453",
    asset: "0x1",
    amount: "1",
    pay_to: "0x2",
    resource: null,
  },
  settlement: { transaction: tx, network: "eip155:8453", amount: "1" },
  payer: null,
  nonce: null,
  evidence: { ip_country: null, declared_country: null, declared_tax_id: null },
});

describe("signing", () => {
  it("is HMAC-SHA256 over '<timestamp>.<body>' with a seconds timestamp", () => {
    const d = signDelivery("k", '{"a":1}', new Date("2027-01-01T00:00:00.999Z"), "key-1");
    expect(d.headers["X-Levyrail-Timestamp"]).toBe("1798761600");
    const expected = createHmac("sha256", "k").update('1798761600.{"a":1}').digest("hex");
    expect(d.headers["X-Levyrail-Signature"]).toBe(`v1=${expected}`);
    expect(signature("k", 1798761600, '{"a":1}')).toBe(`v1=${expected}`);
    expect(d.headers["X-Levyrail-Key-Id"]).toBe("key-1");
  });
});

describe("Reporter", () => {
  const quiet = { warn: () => undefined };
  it("needs a secret and a destination", () => {
    expect(() => new Reporter({ secret: "", send: () => Promise.resolve() })).toThrow(/secret/);
    expect(() => new Reporter({ secret: "s" })).toThrow(/endpoint/);
  });

  it("keeps at most maxQueue events, dropping the oldest", async () => {
    const r = new Reporter({
      secret: "s",
      maxQueue: 2,
      retryBaseMs: 60_000,
      logger: quiet,
      send: () => Promise.reject(new Error("down")),
    });
    for (const tx of ["a", "b", "c"]) r.report(event(tx));
    await new Promise((res) => setTimeout(res, 0));
    expect(r.pending).toBe(2);
    const seen: string[] = [];
    const ok = new Reporter({
      secret: "s",
      logger: quiet,
      send: (_d, e) => (seen.push(e.settlement.transaction), Promise.resolve()),
    });
    ok.report(event("x"));
    await ok.flush();
    expect(seen).toEqual(["x"]);
    r.close();
  });

  it("drops an event after maxAttempts", async () => {
    const warnings: string[] = [];
    let calls = 0;
    const r = new Reporter({
      secret: "s",
      maxAttempts: 2,
      retryBaseMs: 60_000,
      logger: { warn: (m) => void warnings.push(m) },
      send: () => (calls++, Promise.reject(new Error("down"))),
    });
    r.report(event("t"));
    await r.flush();
    expect(calls).toBe(2);
    expect(r.pending).toBe(0);
    expect(warnings.at(-1)).toMatch(/dropping event t after 2 attempts/);
  });

  it("posts to the endpoint with the signed headers by default", async () => {
    const http = await import("node:http");
    const got: { headers: Record<string, unknown>; body: string }[] = [];
    const srv = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c: Buffer) => (body += c.toString()));
      req.on("end", () => {
        got.push({ headers: req.headers, body });
        res.statusCode = got.length === 1 ? 500 : 204;
        res.end();
      });
    });
    await new Promise<void>((res) => srv.listen(0, res));
    const port = (srv.address() as { port: number }).port;
    const r = new Reporter({
      secret: "s",
      endpoint: `http://127.0.0.1:${String(port)}/x402`,
      retryBaseMs: 60_000,
      logger: quiet,
    });
    r.report(event("t"));
    await r.flush(); // first attempt (500) then the retry (204)
    await new Promise<void>((res) =>
      srv.close(() => {
        res();
      }),
    );
    expect(got).toHaveLength(2);
    expect(got[1]?.headers["x-levyrail-signature"]).toMatch(/^v1=[0-9a-f]{64}$/);
    expect(JSON.parse(got[1]?.body ?? "")).toEqual(event("t"));
    expect(r.pending).toBe(0);
  });
});
