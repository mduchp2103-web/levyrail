// C4-TG-GATE (#1360): the chat webhooks live under /internal/*, outside /v1 and /public. While the
// role check of spec LEV-005 §1.3 has not completed, they answer 503 too, and decide nothing: a
// correct secret must not turn into an approval on a database login nobody has checked.
import type { Db } from "@levyrail/db";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/index.js";
import { SLACK_WEBHOOK_PATH } from "../src/routes/slack-webhook.js";
import { TELEGRAM_WEBHOOK_PATH } from "../src/routes/telegram-webhook.js";

const app = (roleGate?: () => boolean) =>
  createApp({
    db: null as unknown as Db,
    apiKey: { pepper: "p".repeat(40) },
    ...(roleGate === undefined ? {} : { roleGate }),
  });

describe("the role gate covers /internal/*", () => {
  it("closed: the chat webhook paths and the e2e paths answer 503 with Retry-After 5", async () => {
    const a = app(() => false);
    for (const path of [TELEGRAM_WEBHOOK_PATH, SLACK_WEBHOOK_PATH, "/internal/e2e/outbox"]) {
      for (const method of ["POST", "GET"]) {
        const res = await a.request(path, { method });
        expect(res.status, `${method} ${path}`).toBe(503);
        expect(res.headers.get("Retry-After")).toBe("5");
        expect(((await res.json()) as { code: string }).code).toBe("service_unavailable");
      }
    }
    expect((await a.request("/health")).status).toBe(200);
  });

  it("open, and absent (development, tests): /internal answers as before (nothing mounted here: 404)", async () => {
    expect((await app(() => true).request("/internal/nothing-here")).status).toBe(404);
    expect((await app().request("/internal/nothing-here")).status).toBe(404);
  });
});
