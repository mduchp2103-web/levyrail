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
const X1 = "OxjBwt2qj47lRqffCHn603KbokGzqzK-fjWevCp8xUg";
const X2 = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
/** A key list: each entry `kid` or `kid:x` (x defaults to X1). */
const list = (...kids: string[]) =>
  JSON.stringify({
    issuer: "x",
    keys: kids.map((k) => {
      const [kid, x] = k.split(":");
      return { kid, x: x ?? X1 };
    }),
  });
const pin = (...kids: string[]) => kids.map((k) => (k.includes(":") ? k : `${k}:${X1}`)).join(",");

let server: Server | undefined;
let asked = 0;
afterEach(async () => {
  asked = 0;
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
    else if (path === KEY_LIST_PATH) {
      asked += 1;
      res.writeHead(keyListStatus).end(keyListBody);
    } else res.writeHead(404).end("{}");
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
  it("reads kid:key pairs and refuses a malformed one (a bare kid is not a pin)", () => {
    expect([...(pinnedKids({ LEVYRAIL_PROBE_PINNED_KIDS: pin("lr-1", "lr-2") }) ?? [])]).toEqual([
      `lr-1:${X1}`,
      `lr-2:${X1}`,
    ]);
    for (const bad of ["lr-1", `lr-1:${X1},,lr-2:${X1}`, `lr 1:${X1}`, "lr-1:short"])
      expect(() => pinnedKids({ LEVYRAIL_PROBE_PINNED_KIDS: bad })).toThrow(ProbeError);
  });
});

describe("unpinnedKids", () => {
  const set = (...p: string[]) => new Set(pin(...p).split(","));
  it("counts the listed keys that are not pinned; a pinned key that is not listed is no alarm", async () => {
    const url = new URL(await api(200, list("lr-1", "lr-9")));
    expect(await unpinnedKids(url, set("lr-1", "lr-2"))).toBe(1);
    expect(await unpinnedKids(url, set("lr-1", "lr-9"))).toBe(0);
  });
  it("a pinned kid with another public key is not pinned", async () => {
    const url = new URL(await api(200, list(`lr-1:${X2}`)));
    expect(await unpinnedKids(url, set("lr-1"))).toBe(1);
  });
  it("is null (unusable) for an error, an empty or malformed list, a key without kid or x", async () => {
    for (const [status, body] of [
      [503, "{}"],
      [200, "{}"],
      [200, JSON.stringify({ keys: [] })],
      [200, JSON.stringify({ keys: [{ kid: "lr-1" }] })],
      [200, JSON.stringify({ keys: [{ x: X1 }] })],
      [200, JSON.stringify({ keys: [{ kid: 7, x: X1 }] })],
      [200, `{"keys":[${'{"kid":"lr-1","x":"' + X1 + '"},'.repeat(2000)}{"kid":"a","x":"b"}]}`],
    ] as const) {
      expect(await unpinnedKids(new URL(await api(status, body)), set("lr-1"))).toBeNull();
      await stopped();
    }
  });
  it("a redirect is unusable too", async () => {
    server = createServer((req, res) => {
      if (req.url === KEY_LIST_PATH) res.writeHead(302, { location: "/elsewhere" }).end();
      else res.writeHead(404).end();
    });
    await new Promise<void>((done) => server?.listen(0, "127.0.0.1", done));
    const a = server.address();
    if (a === null || typeof a === "string") throw new Error("no port");
    expect(
      await unpinnedKids(new URL(`http://127.0.0.1:${String(a.port)}`), set("lr-1")),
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

describe("runProbe with pinned keys", () => {
  it("unset: the key list is not asked at all, the run and its line are as before", async () => {
    const url = await api(500, "nope");
    const out = await runProbe(env(url), rules, { sleep: noSleep });
    expect(out.exitCode).toBe(0);
    expect(asked).toBe(0);
    expect(out.lines.join("\n")).not.toContain("pinned");
  });
  it("every listed key pinned: ok, and the line says the pins were checked", async () => {
    const url = await api(200, list("lr-1"));
    const out = await runProbe(env(url, pin("lr-1", "lr-2")), rules, { sleep: noSleep });
    expect(out.exitCode).toBe(0);
    expect(out.lines.join("\n")).toContain("pinned signing keys checked");
    expect(asked).toBe(1);
  });
  it("a listed key that is not pinned: the run is red with receipt_keys_unpinned, nothing is printed of it", async () => {
    const url = await api(200, list("lr-1", "lr-evil"));
    const out = await runProbe(env(url, pin("lr-1")), rules, { sleep: noSleep });
    expect(out.exitCode).toBe(1);
    expect(ids(out)).toEqual(["receipt_keys_unpinned"]);
    expect(out.lines.join("\n")).not.toContain("lr-evil");
    expect(out.lines.join("\n")).not.toContain(X1);
  });
  it("a pinned kid under another key (a replaced row): red", async () => {
    const url = await api(200, list(`lr-1:${X2}`));
    expect(ids(await runProbe(env(url, pin("lr-1")), rules, { sleep: noSleep }))).toEqual([
      "receipt_keys_unpinned",
    ]);
  });
  it("the list cannot be read: red (fail closed)", async () => {
    const url = await api(503, "{}");
    expect(ids(await runProbe(env(url, pin("lr-1")), rules, { sleep: noSleep }))).toEqual([
      "receipt_keys_unpinned",
    ]);
  });
});
