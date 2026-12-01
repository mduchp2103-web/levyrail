// Spec LEV-005 §1.3: while the role check has not completed, /v1/* and /public/* answer 503 with
// Retry-After and touch no database; /health answers. No database: the gate is a function.
import type { Db } from "@levyrail/db";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/index.js";

const app = (roleGate?: () => boolean) =>
  createApp({
    db: null as unknown as Db,
    apiKey: { pepper: "p".repeat(40) },
    ...(roleGate === undefined ? {} : { roleGate }),
  });

describe("the role gate of createApp", () => {
  it("closed: /v1 and /public answer 503 service_unavailable with Retry-After 5, /health answers", async () => {
    const a = app(() => false);
    for (const path of ["/v1/session", "/v1/actions", "/public/anything"]) {
      const res = await a.request(path);
      expect(res.status, path).toBe(503);
      expect(res.headers.get("Retry-After")).toBe("5");
      expect(((await res.json()) as { code: string }).code).toBe("service_unavailable");
    }
    expect((await a.request("/health")).status).toBe(200);
  });

  it("open, and absent (development, tests): the routes answer as before", async () => {
    expect((await app(() => true).request("/v1/nothing-here")).status).toBe(404);
    expect((await app().request("/v1/nothing-here")).status).toBe(404);
  });

  it("the gate is read on every request: it opens without a restart", async () => {
    let open = false;
    const a = app(() => open);
    expect((await a.request("/v1/nothing-here")).status).toBe(503);
    open = true;
    expect((await a.request("/v1/nothing-here")).status).toBe(404);
  });
});
