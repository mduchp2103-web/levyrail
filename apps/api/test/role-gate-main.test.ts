// Issue #514 / spec LEV-005 §1.3 through `main()`, no database needed: the URL points nowhere, so
// the role check cannot run; the process starts, /health answers, and /v1 and /public answer
// with the gate's 503 (not the rate limiter's), and the retry timer ends with close().
import { describe, expect, it } from "vitest";
import { main } from "../src/main.js";

const env = {
  LEVYRAIL_ENV: "production",
  DATABASE_URL: "postgres://runtime:pw-canary-77@127.0.0.1:1/none",
  LEVYRAIL_API_KEY_PEPPER: Buffer.alloc(32, 0x5a).toString("base64"),
  LEVYRAIL_SESSION_SECRET: "session-canary-".padEnd(40, "s"),
  LEVYRAIL_IP_HASH_KEY: "iphash-canary-".padEnd(40, "i"),
  LEVYRAIL_TRUSTED_PROXY_HOPS: "1",
  LEVYRAIL_SIGNUPS_ENABLED: "false",
  PORT: "0",
};

describe("the role gate of the wired process", () => {
  it("production, database away: /health 200, /v1 and /public 503 from the gate with Retry-After 5", async () => {
    const api = await main(env);
    try {
      const base = `http://127.0.0.1:${String(api.port)}`;
      expect((await fetch(`${base}/health`)).status).toBe(200);
      for (const path of ["/v1/session", "/public/anything"]) {
        const res = await fetch(`${base}${path}`);
        expect(res.status, path).toBe(503);
        expect(res.headers.get("Retry-After")).toBe("5");
        expect(JSON.stringify(await res.json())).toContain("has not been checked");
      }
    } finally {
      await api.close();
    }
  });

  it("development has no gate: the same URL starts open (the route answers, here as the limiter does)", async () => {
    const api = await main({ ...env, LEVYRAIL_ENV: "development" });
    try {
      const res = await fetch(`http://127.0.0.1:${String(api.port)}/v1/session`);
      expect(JSON.stringify(await res.json())).not.toContain("has not been checked");
    } finally {
      await api.close();
    }
  });
});
