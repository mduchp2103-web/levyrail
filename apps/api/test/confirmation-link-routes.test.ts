// The client's link routes (ADR-034 §3.2) with the database stubbed: what is refused before the database
// is asked, what it is asked with (the hash, never the token), and a failure, which names nothing and is
// not tried again. No tenant data is read (stubs): two tenants are in confirmation-link-routes.pg.test.ts.
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const TOKEN = "SECRETtoken_-456789012";
const HASH = createHash("sha256").update(TOKEN).digest("hex");

let asked: string[] = [];
let answer: () => Promise<unknown> = () => Promise.resolve(null);
vi.mock("@levyrail/db", async (orig) => {
  const stub = (_tx: unknown, hash: string) => {
    asked.push(hash);
    return answer();
  };
  return {
    ...(await orig<typeof import("@levyrail/db")>()),
    viewConfirmationLink: stub,
    confirmByLink: stub,
  };
});

import { ConfirmationDbError } from "@levyrail/db";
import { createApp } from "../src/index.js";

let logged: unknown[][] = [];
const app = createApp({
  db: { transaction: (fn: (tx: unknown) => Promise<unknown>) => fn({}) } as never,
  apiKey: { pepper: "p".repeat(32) },
  logger: { error: (...a: unknown[]) => void logged.push(a) },
});
const post = (path: string, body: string) => app.request(path, { method: "POST", body });

beforeEach(() => {
  asked = [];
  logged = [];
  answer = () => Promise.resolve(null);
});

describe.each(["/public/confirmations/view", "/public/confirmations/confirm"])("%s", (path) => {
  it("asks the database once, with the SHA-256 of the 22 characters", async () => {
    expect((await post(path, JSON.stringify({ token: TOKEN }))).status).toBe(404);
    expect(asked).toEqual([HASH]);
  });

  it.each([
    ["no body", ""],
    ["not JSON", "{"],
    ["null", "null"],
    ["a list", JSON.stringify([TOKEN])],
    ["no token", "{}"],
    ["a token that is no text", JSON.stringify({ token: [TOKEN] })],
    ["21 characters", JSON.stringify({ token: TOKEN.slice(1) })],
    ["23 characters", JSON.stringify({ token: `${TOKEN}A` })],
    ["a line break after it", JSON.stringify({ token: `${TOKEN}\n` })],
    ["another alphabet", JSON.stringify({ token: `${TOKEN.slice(1)}+` })],
    ["a hash in its place", JSON.stringify({ token: HASH })],
    ["one more key", JSON.stringify({ token: TOKEN, org_id: "x" })],
    ["over 1 KiB", `${" ".repeat(1024)}${JSON.stringify({ token: TOKEN })}`],
  ])(
    "a body with %s is 400 before the database, and does not repeat the token",
    async (_, body) => {
      const r = await post(path, body);
      const text = await r.text();
      expect(r.status).toBe(400);
      expect(r.headers.get("Cache-Control")).toBe("no-store");
      expect(JSON.parse(text)).toMatchObject({ code: "validation_failed" });
      expect(text).not.toContain(TOKEN.slice(1));
      expect(asked).toEqual([]);
      expect(logged).toEqual([]);
    },
  );

  it.each([
    ["the database refused", new ConfirmationDbError("confirmation_confirm", "40001"), "(40001)"],
    ["no answer came", new ConfirmationDbError("confirmation_confirm", undefined), "(no answer)"],
    ["any other error", new Error(`params: ${HASH} ${TOKEN}`), "(unexpected)"],
  ])("%s: the generic 500, asked once, and a line with no token or hash", async (_, err, said) => {
    answer = () => Promise.reject(err);
    const r = await post(path, JSON.stringify({ token: TOKEN }));
    const text = await r.text();
    expect(r.status).toBe(500);
    expect(r.headers.get("Cache-Control")).toBe("no-store");
    expect(JSON.parse(text)).toMatchObject({ code: "internal" });
    expect(asked).toEqual([HASH]);
    expect(logged).toEqual([[expect.stringContaining(said)]]);
    for (const out of [text, JSON.stringify(logged)]) {
      expect(out).not.toContain(TOKEN);
      expect(out).not.toContain(HASH);
    }
  });
});

it("a view that does not fit the page's contract is not shown", async () => {
  const view = {
    type: "cms.publish_post",
    checks: [{ check: "title", result: "pass", checkedAt: "2026-12-25T00:00:00.000Z" }],
    agencyName: "Agency",
    clientConfirmedVersion: null,
  };
  const ask = () => post("/public/confirmations/view", JSON.stringify({ token: TOKEN }));
  answer = () => Promise.resolve(view);
  expect(await (await ask()).json()).toEqual({
    type: "cms.publish_post",
    verdict: "VERIFIED",
    checks: [{ check: "title", result: "pass", checked_at: "2026-12-25T00:00:00.000Z" }],
    signature_status: "signed",
    agency_display_name: "Agency",
    client_confirmed_version: null,
  });
  answer = () => Promise.resolve({ ...view, checks: [] });
  expect((await ask()).status).toBe(500);
  expect(logged).toHaveLength(1);
});
