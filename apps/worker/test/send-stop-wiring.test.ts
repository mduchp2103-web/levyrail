// F16-54, the process's own settings: a pass that starts after the worker was told to stop claims
// nothing. The database refuses every call, so a pass that did claim would reject.
import { randomBytes } from "node:crypto";
import type { Db } from "@levyrail/db";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadConfig } from "../src/index.js";
import { chatSendSettings, webhookSendSettings } from "../src/main.js";

const refuse = () => Promise.reject(new Error("no database call was expected"));
const db = { execute: refuse, transaction: refuse } as unknown as Db;

beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => undefined));
afterEach(() => vi.restoreAllMocks());

it("the chat sender", async () => {
  const chat = chatSendSettings(loadConfig({}));
  await expect(chat.run(db, () => false)).rejects.toThrow();
  expect(await chat.run(db, () => true)).toMatchObject({ sent: 0, retry: 0 });
});

it("the webhook sender", async () => {
  const kek = randomBytes(32).toString("base64");
  const hooks = webhookSendSettings({ devPrivateHosts: [] }, { LEVYRAIL_PII_KEK: kek });
  await expect(hooks?.run(db, () => false)).rejects.toThrow();
  expect(await hooks?.run(db, () => true)).toMatchObject({ delivered: 0, retry: 0 });
});
