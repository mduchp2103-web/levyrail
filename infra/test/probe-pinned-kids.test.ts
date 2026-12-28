// R9-9: the probe compares the published receipt key list with the pinned kids
// (LEVYRAIL_PROBE_PINNED_KIDS). Nothing watched the list before: whoever held the owner URL could add
// a trusted signing key without a sound. Unset, the probe behaves as it always did.
import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import {
  KEY_LIST_PATH,
  ProbeError,
  parseRules,
  pinnedKids,
  runProbe,
  unpinnedKids,
} from "../alerts/probe.js";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const rules = parseRules(
  readFileSync(resolve(import.meta.dirname, "../alerts/rules.json"), "utf8"),
);
const health = JSON.stringify({ status: "ok" });
const ready = JSON.stringify({ status: "ready", worker: { heartbeat_age_ms: 900 } });
const errors0 = { "levyrail-errors-5m": "0", "levyrail-signin-code-wrong-1h": "0" };
const list = (...kids: string[]) =>
  JSON.stringify({ issuer: "x", keys: kids.map((kid) => ({ kid })) });

let server: Server | undefined;
afterEach(async () => {
  const s = server;
  server = undefined;
  if (s !== undefined)
    await new Promise<void>((done) => {
      s.closeAllConnections();
      s.close(() => {
        done();
      });
    });
});
async function api(keyListStatus: number, keyListBody: string): Promise<string> {
  server = createServer((req, res) => {
    const path = req.url ?? "";
    if (path === "/health") res.writeHead(200).end(health);
    else if (path === "/ready") res.writeHead(200, errors0).end(ready);
    else if (path === KEY_LIST_PATH) res.writeHead(keyListStatus).end(keyListBody);
    else res.writeHead(404).end("{}");
  });
  await new Promise<void>((done) => server?.listen(0, "127.0.0.1", done));
  const a = server.address();
  if (a === null || typeof a === "string") throw new Error("no port");
  return `http://127.0.0.1:${String(a.port)}`;
}
const env = (url: string, pinned?: string) => ({
  LEVYRAIL_ENV: "development",
  LEVYRAIL_PROBE_API_URL: url,
  ...(pinned === undefined ? {} : { LEVYRAIL_PROBE_PINNED_KIDS: pinned }),
});
const noSleep = async (): Promise<void> => {};
const ids = (r: { breaches: readonly { id: string }[] }) => r.breaches.map((b) => b.id);

describe("pinnedKids", () => {
  it("is off when unset or empty", () => {
    expect(pinnedKids({})).toBeNull();
    expect(pinnedKids({ LEVYRAIL_PROBE_PINNED_KIDS: "  " })).toBeNull();
  });
  it("reads a comma-separated list and refuses a malformed id", () => {
    expect([...(pinnedKids({ LEVYRAIL_PROBE_PINNED_KIDS: "lr-1, lr-2" }) ?? [])]).toEqual([
      "lr-1",
      "lr-2",
    ]);
    expect(() => pinnedKids({ LEVYRAIL_PROBE_PINNED_KIDS: "lr-1,,lr-2" })).toThrow(ProbeError);
    expect(() => pinnedKids({ LEVYRAIL_PROBE_PINNED_KIDS: "lr 1" })).toThrow(ProbeError);
  });
});

describe("unpinnedKids", () => {
  it("counts the listed kids that are not pinned; a pinned kid that is not listed is no alarm", async () => {
    const url = new URL(await api(200, list("lr-1", "lr-9")));
    expect(await unpinnedKids(url, new Set(["lr-1", "lr-2"]))).toBe(1);
    expect(await unpinnedKids(url, new Set(["lr-1", "lr-9"]))).toBe(0);
  });
  it("is null (unusable) for an error, a body that is not a key list, or a key without a kid", async () => {
    expect(await unpinnedKids(new URL(await api(503, "{}")), new Set(["lr-1"]))).toBeNull();
    await stopped();
    expect(await unpinnedKids(new URL(await api(200, "{}")), new Set(["lr-1"]))).toBeNull();
    await stopped();
    expect(
      await unpinnedKids(
        new URL(await api(200, JSON.stringify({ keys: [{}] }))),
        new Set(["lr-1"]),
      ),
    ).toBeNull();
  });
});
async function stopped(): Promise<void> {
  const s = server;
  server = undefined;
  if (s !== undefined)
    await new Promise<void>((done) => {
      s.closeAllConnections();
      s.close(() => {
        done();
      });
    });
}

describe("runProbe with pinned kids", () => {
  it("unset: the key list is not even asked, the run is as before", async () => {
    const url = await api(500, "nope");
    const out = await runProbe(env(url), rules, { sleep: noSleep });
    expect(out.exitCode).toBe(0);
  });
  it("every listed kid pinned: ok", async () => {
    const url = await api(200, list("lr-1"));
    expect((await runProbe(env(url, "lr-1,lr-2"), rules, { sleep: noSleep })).exitCode).toBe(0);
  });
  it("a listed kid that is not pinned: the run is red with receipt_keys_unpinned", async () => {
    const url = await api(200, list("lr-1", "lr-evil"));
    const out = await runProbe(env(url, "lr-1"), rules, { sleep: noSleep });
    expect(out.exitCode).toBe(1);
    expect(ids(out)).toEqual(["receipt_keys_unpinned"]);
    expect(out.lines.join("\n")).not.toContain("lr-evil");
  });
  it("the list cannot be read: red (fail closed)", async () => {
    const url = await api(503, "{}");
    expect(ids(await runProbe(env(url, "lr-1"), rules, { sleep: noSleep }))).toEqual([
      "receipt_keys_unpinned",
    ]);
  });
});
