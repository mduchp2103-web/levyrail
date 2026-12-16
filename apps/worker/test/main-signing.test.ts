// ADR-018a §2.2 and §4 test 5, at the entry point: `main()` builds the signing gate from the
// environment and hands it to the loop. With a key whose row checks out the loop claims signing
// jobs; with a malformed key, or none, it never does, and one line names the kid and the reason
// only. No byte of the key's base64 reaches stdout or stderr. The database, the role checks and
// the loop are replaced; `main`, `readSigningConfig`, `SigningGate` and `kindsFor` are real.
import { createHash, generateKeyPairSync } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const listReceiptSigningKeys = vi.fn();
vi.mock("@levyrail/db", async (actual) => ({
  ...(await actual<Record<string, unknown>>()),
  listReceiptSigningKeys,
}));
vi.mock("../src/role-guard.js", async (actual) => ({
  ...(await actual<Record<string, unknown>>()),
  awaitRuntimeLogin: () => Promise.resolve(true),
  awaitWorkerRole: () => Promise.resolve(true),
}));
const runLoop = vi.fn();
vi.mock("../src/loop.js", async (actual) => ({
  ...(await actual<Record<string, unknown>>()),
  runLoop,
}));

const { main } = await import("../src/main.js");
const { kindsFor } = await import("../src/run.js");
type Deps = Parameters<typeof kindsFor>[0];

const ISS = "https://api.keys.example";
const newKey = () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const b64 = privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const raw = new Uint8Array(Buffer.from(publicKey.export({ format: "jwk" }).x ?? "", "base64url"));
  const kid = `lr-202612-${createHash("sha256").update(raw).digest("hex").slice(0, 8)}`;
  return { b64, raw, kid };
};
const rowOf = (k: ReturnType<typeof newKey>) => ({
  kid: k.kid,
  alg: "EdDSA",
  crv: "Ed25519",
  publicKey: k.raw,
  status: "active",
  createdAt: new Date("2026-12-01T00:00:00Z"),
  activatedAt: new Date("2026-12-01T00:00:00Z"),
  retiredAt: null,
  revokedAt: null,
});
const baseEnv = {
  NODE_ENV: "development",
  LEVYRAIL_ENV: "development",
  // Never connected to: the role checks and the loop are replaced.
  DATABASE_URL: "postgres://u:p@127.0.0.1:1/db",
};

let out: string[];
beforeEach(() => {
  out = [];
  listReceiptSigningKeys.mockReset();
  runLoop.mockReset();
  runLoop.mockResolvedValue({ jobs: 0 });
  const keep = (...a: unknown[]) => {
    out.push(a.map(String).join(" "));
  };
  for (const m of ["error", "log", "warn", "info"] as const)
    vi.spyOn(console, m).mockImplementation(keep);
  vi.spyOn(process.stdout, "write").mockImplementation((c: string | Uint8Array) => {
    out.push(String(c));
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((c: string | Uint8Array) => {
    out.push(String(c));
    return true;
  });
});
afterEach(() => vi.restoreAllMocks());

/** Runs `main` and returns the deps it gave the loop, after one gate refresh as the loop does. */
const depsOf = async (env: Record<string, string>) => {
  await main({ ...baseEnv, ...env });
  expect(runLoop).toHaveBeenCalledTimes(1);
  const deps = (runLoop.mock.calls[0] as [Deps])[0];
  expect(deps.signing).toBeDefined();
  await deps.signing?.gate.refresh(deps.db, new Date("2026-12-16T12:00:00Z"));
  return deps;
};
const signingKinds = (deps: Deps) =>
  kindsFor(deps).filter((k) => k === "receipt_sign" || k === "receipt_resign");

it("a key whose row checks out: the gate is on and the loop claims both signing kinds", async () => {
  const k = newKey();
  listReceiptSigningKeys.mockResolvedValue([rowOf(k)]);
  const deps = await depsOf({
    LEVYRAIL_RECEIPT_SIGNING_KEY: k.b64,
    LEVYRAIL_RECEIPT_SIGNING_KID: k.kid,
    LEVYRAIL_RECEIPT_ISSUER: ISS,
  });
  expect(listReceiptSigningKeys).toHaveBeenCalledWith(deps.db, ISS);
  expect(deps.signing?.gate.on).toBe(true);
  expect(signingKinds(deps).sort()).toEqual(["receipt_resign", "receipt_sign"]);
  expect(out.join("\n")).not.toContain(k.b64.slice(0, 40));
});

it("a malformed key: signing stays off, one line with the kid and the reason, no key text anywhere", async () => {
  const k = newKey();
  listReceiptSigningKeys.mockResolvedValue([rowOf(k)]);
  // The right key cut short: still base64, no longer a whole PKCS#8 key.
  const bad = k.b64.slice(0, -8);
  const deps = await depsOf({
    LEVYRAIL_RECEIPT_SIGNING_KEY: bad,
    LEVYRAIL_RECEIPT_SIGNING_KID: k.kid,
    LEVYRAIL_RECEIPT_ISSUER: ISS,
  });
  expect(deps.signing?.gate.on).toBe(false);
  expect(signingKinds(deps)).toEqual([]);
  // Other kinds are still claimed.
  expect(kindsFor(deps)).toContain("dispatch");
  const lines = out.filter((l) => l.includes("receipt_signing"));
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain(k.kid);
  expect(lines[0]).toContain("key_malformed");
  const all = out.join("\n");
  for (const s of [k.b64, bad]) {
    expect(all).not.toContain(s.slice(0, 16));
    expect(all).not.toContain(s.slice(-16));
  }
  // The row is never read for a key that is not even well formed.
  expect(listReceiptSigningKeys).not.toHaveBeenCalled();
});

it("no key at all: signing is off and no signing kind is claimed", async () => {
  const deps = await depsOf({});
  expect(deps.signing?.gate.on).toBe(false);
  expect(signingKinds(deps)).toEqual([]);
  expect(kindsFor(deps)).toContain("dispatch");
});
