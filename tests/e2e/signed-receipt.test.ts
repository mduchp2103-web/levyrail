// Sign-up → VERIFIED action → signed receipt → checked offline, over HTTP against a running stack
// (C10, independent tester; ADR-018, ADR-018a, api-spec §6.6d, hard rule 6). The signature is read
// from the receipt and checked here with Node's own crypto against the key list the API publishes,
// never with a Levyrail library: a verifier that trusts the server's labels proves nothing.
//
// Needs, besides E2E_BASE_URL and E2E_OUTBOX_SECRET: E2E_VERIFY_URL (a page the worker can read,
// `E2E_VERIFY_TEXT` in its body) and E2E_SIGNED_RECEIPTS=1 (the stack's worker has a signing key
// that is registered for the API's issuer; docs/runbook/receipt-signing-keys.md). Without them the
// file is skipped.
import { spawnSync } from "node:child_process";
import { createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { verifyReceipt } from "../../packages/sdk-ts/src/receipt/verify.js";
import { json } from "./client.js";
import { agentKey, outboxSecret, runAction, signUp, stack, target, waitFor } from "./support.js";
import type { Session } from "./support.js";

const verifyUrl = process.env.E2E_VERIFY_URL ?? "";
const verifyText = process.env.E2E_VERIFY_TEXT ?? "";
const enabled =
  target !== null &&
  outboxSecret !== "" &&
  verifyUrl !== "" &&
  process.env.E2E_SIGNED_RECEIPTS === "1";
const describeSigned = describe.skipIf(!enabled);
const run = Math.random().toString(36).slice(2, 10);

interface ReceiptJson {
  action_id?: string;
  signatures?: { receipt_version: number; kid: string; jws: string; signed_at: string }[];
  unsigned_reason?: string | null;
  verification?: { status?: string; results?: unknown[] };
  [k: string]: unknown;
}
interface KeyList {
  issuer: string;
  keys: { kid: string; kty: string; crv: string; x: string; status: string }[];
}

/** The fields of the served receipt that the signature covers. */
interface Served {
  action_id?: string;
  type?: string;
  evidence_level?: string;
  snapshot?: { hash?: string };
  execution?: { status?: string; closed_at?: string };
  verification?: {
    status?: string;
    results?: { check: string; result: string; checked_at: string }[];
  };
}

const b64u = (s: string) => Buffer.from(s, "base64url");
const flip = (s: string, at: number) => {
  const c = s[at] ?? "A";
  return s.slice(0, at) + (c === "A" ? "B" : "A") + s.slice(at + 1);
};

/** The signature with the highest receipt version: never "the first one", whatever the order. */
const newest = (r: ReceiptJson | undefined) =>
  [...(r?.signatures ?? [])].sort((x, y) => y.receipt_version - x.receipt_version)[0];

/**
 * Checks a compact JWS against a published key: the protected header is exactly
 * {alg: EdDSA, kid, typ: levyrail-receipt+jws} (api-spec §6.6d; no jku, crit or b64), and the
 * signature covers the signing input as it was received.
 */
function checkJws(jws: string, key: KeyList["keys"][number]): boolean {
  const [h, p, s] = jws.split(".");
  if (h === undefined || p === undefined || s === undefined) return false;
  let header: Record<string, unknown>;
  try {
    header = JSON.parse(b64u(h).toString("utf8")) as Record<string, unknown>;
  } catch {
    return false;
  }
  if (Object.keys(header).sort().join(",") !== "alg,kid,typ") return false;
  if (header["alg"] !== "EdDSA" || header["kid"] !== key.kid) return false;
  if (header["typ"] !== "levyrail-receipt+jws") return false;
  const pub = createPublicKey({ key: { kty: key.kty, crv: key.crv, x: key.x }, format: "jwk" });
  return verify(null, Buffer.from(`${h}.${p}`), pub, b64u(s));
}

const state: {
  a?: { session: Session; key: string; id: string; token: string; hash: string };
  b?: { session: Session; key: string };
  receipt?: ReceiptJson;
  keys?: KeyList;
  raw?: string;
} = {};

describeSigned("a VERIFIED action's signed receipt, checked offline", () => {
  it("runs the sample action to VERIFIED with evidence, for tenant A; B signs up beside it", async () => {
    const sa = await signUp(`e2e-sr-a-${run}@example.com`);
    const sb = await signUp(`e2e-sr-b-${run}@example.com`);
    expect(sa.org).not.toBe(sb.org);
    const keyA = await agentKey(sa);
    const keyB = await agentKey(sb);
    const flow = await runAction(sa, keyA, `sr-${run}`, verifyUrl, verifyText || undefined);
    await waitFor("verification", async () => {
      const r = await stack().request(`/v1/actions/${flow.id}`, { bearer: keyA });
      const s = json(r) as { status: { verification: string }; evidence_level: string | null };
      if (s.status.verification === "NOT_CHECKED") return undefined;
      expect(s.status.verification).toBe("VERIFIED");
      expect(s.evidence_level).toBe("verified");
      return s;
    });
    state.a = { session: sa, key: keyA, id: flow.id, token: flow.token, hash: flow.hash };
    state.b = { session: sb, key: keyB };
  });

  it("the receipt gets signed: a signature appears for the current content (never 'signed' by a label)", async () => {
    const a = state.a;
    if (a === undefined) throw new Error("an earlier step did not run");
    const got = await waitFor("a signature on the receipt", async () => {
      const r = await stack().request(`/v1/actions/${a.id}/receipt`, { bearer: a.key });
      expect(r.status).toBe(200);
      const body = json(r) as ReceiptJson;
      if ((body.signatures ?? []).length === 0) return undefined;
      return { body, raw: r.text };
    });
    state.receipt = got.body;
    state.raw = got.raw;
    expect(got.body.unsigned_reason ?? null).toBeNull();
    expect(newest(got.body)?.receipt_version).toBeGreaterThanOrEqual(1);
  });

  it("the key list names the kid as active, for the issuer, with one Ed25519 key per entry", async () => {
    const list = await stack().request("/.well-known/levyrail-receipt-keys.json");
    expect(list.status).toBe(200);
    state.keys = json(list) as KeyList;
    const kid = newest(state.receipt)?.kid;
    const key = state.keys.keys.find((k) => k.kid === kid);
    expect(key, `kid ${String(kid)} is published`).toBeDefined();
    expect(key?.status).toBe("active");
    for (const k of state.keys.keys) {
      expect(k.kty).toBe("OKP");
      expect(k.crv).toBe("Ed25519");
      expect(b64u(k.x)).toHaveLength(32);
    }
  });

  it("the signature verifies against the published key, and its payload is this action's receipt", () => {
    const sig = newest(state.receipt);
    const key = state.keys?.keys.find((k) => k.kid === sig?.kid);
    if (sig === undefined || key === undefined) throw new Error("an earlier step did not run");
    expect(checkJws(sig.jws, key)).toBe(true);
    const payload = JSON.parse(b64u(sig.jws.split(".")[1] ?? "").toString("utf8")) as Record<
      string,
      unknown
    >;
    // What the signature covers is the verdict the server showed, of this action and snapshot, for
    // the issuer whose key list was read: a valid signature over another claim would still fail here.
    expect(payload).toMatchObject({
      schema: "levyrail.signed_receipt.v1",
      iss: state.keys?.issuer,
      action_id: state.a?.id,
      receipt_version: sig.receipt_version,
      type: "http.request",
      snapshot: { hash: state.a?.hash },
      execution: { status: "SUCCEEDED" },
      verification: { status: "VERIFIED", evidence_level: "verified" },
    });
    const checks = (payload["verification"] as { checks: { result: string }[] }).checks;
    expect(checks.length).toBeGreaterThan(0);
    expect(checks.every((c) => c.result === "pass")).toBe(true);
  });

  it("the newest signature covers the content the receipt shows now (spec §6.6d: unsigned_reason null is a claim, checked here)", () => {
    const sig = newest(state.receipt);
    const served = state.receipt as unknown as Served | undefined;
    if (sig === undefined || served === undefined) throw new Error("an earlier step did not run");
    // the highest version is the one the receipt's top-level label names, and no other is newer.
    expect(
      (state.receipt?.signatures ?? []).every((x) => x.receipt_version <= sig.receipt_version),
    ).toBe(true);
    const payload = JSON.parse(b64u(sig.jws.split(".")[1] ?? "").toString("utf8")) as {
      action_id: string;
      type: string;
      snapshot: { hash: string };
      execution: { status: string; closed_at: string };
      verification: {
        status: string;
        evidence_level: string;
        checks: { check: string; result: string; checked_at: string }[];
      };
    };
    // every content field of the signed payload equals what the served receipt says now.
    expect(payload.action_id).toBe(served.action_id);
    expect(payload.type).toBe(served.type);
    expect(payload.snapshot.hash).toBe(served.snapshot?.hash);
    expect(payload.execution.status).toBe(served.execution?.status);
    expect(payload.execution.closed_at).toBe(served.execution?.closed_at);
    expect(payload.verification.status).toBe(served.verification?.status);
    expect(payload.verification.evidence_level).toBe(served.evidence_level);
    expect(payload.verification.checks).toEqual(
      (served.verification?.results ?? []).map((r) => ({
        check: r.check,
        result: r.result,
        checked_at: r.checked_at,
      })),
    );
  });

  it("any changed byte of the header, the payload or the signature makes it fail", () => {
    const sig = newest(state.receipt);
    const key = state.keys?.keys.find((k) => k.kid === sig?.kid);
    if (sig === undefined || key === undefined) throw new Error("an earlier step did not run");
    const [h = "", p = "", s = ""] = sig.jws.split(".");
    for (const at of [0, 5, Math.floor(p.length / 2), p.length - 2]) {
      expect(checkJws(`${h}.${flip(p, at)}.${s}`, key), `payload byte ${String(at)}`).toBe(false);
    }
    for (const at of [0, 20, s.length - 2]) {
      expect(checkJws(`${h}.${p}.${flip(s, at)}`, key), `signature byte ${String(at)}`).toBe(false);
    }
    // A flipped byte of the header: the signing input changes, or the header no longer reads.
    for (const at of [2, Math.floor(h.length / 2), h.length - 2])
      expect(checkJws(`${flip(h, at)}.${p}.${s}`, key), `header byte ${String(at)}`).toBe(false);
    // A header with a member the spec does not allow, or another type, even if the signature were
    // made over it, is not a receipt's header (here the signature no longer matches, and the exact
    // key set and typ are what a verifier must pin besides).
    const head = JSON.parse(b64u(h).toString("utf8")) as Record<string, unknown>;
    for (const extra of [{ jku: "https://example.invalid/k" }, { crit: ["b64"] }, { b64: false }]) {
      const h2 = Buffer.from(JSON.stringify({ ...head, ...extra })).toString("base64url");
      expect(checkJws(`${h2}.${p}.${s}`, key), JSON.stringify(extra)).toBe(false);
    }
    const h3 = Buffer.from(JSON.stringify({ ...head, typ: "JWT" })).toString("base64url");
    expect(checkJws(`${h3}.${p}.${s}`, key)).toBe(false);
    // A header that claims another algorithm is not accepted by a verifier that pins EdDSA.
    const none = Buffer.from(JSON.stringify({ alg: "none", kid: key.kid })).toString("base64url");
    expect(checkJws(`${none}.${p}.${s}`, key)).toBe(false);
    expect(checkJws(`${h}.${p}.`, key)).toBe(false);
  });

  it("the TypeScript and the Python verifier of the SDKs give the same result for this receipt and for each damaged copy", async () => {
    const sig = newest(state.receipt);
    if (sig === undefined || state.keys === undefined)
      throw new Error("an earlier step did not run");
    const [h = "", p = "", sg = ""] = sig.jws.split(".");
    const cases: { name: string; jws: string; issuer: string; want: string; jwks?: unknown }[] = [
      { name: "as signed", jws: sig.jws, issuer: state.keys.issuer, want: "valid" },
      {
        name: "another issuer expected",
        jws: sig.jws,
        issuer: "https://api.example.invalid",
        want: "wrong_issuer",
      },
      {
        name: "a changed payload byte",
        jws: `${h}.${flip(p, 20)}.${sg}`,
        issuer: state.keys.issuer,
        want: "",
      },
      {
        name: "a changed signature byte",
        jws: `${h}.${p}.${flip(sg, 5)}`,
        issuer: state.keys.issuer,
        want: "invalid_signature",
      },
      {
        name: "a changed header byte",
        jws: `${flip(h, 10)}.${p}.${sg}`,
        issuer: state.keys.issuer,
        want: "",
      },
      { name: "two parts", jws: `${h}.${p}`, issuer: state.keys.issuer, want: "malformed" },
      { name: "four parts", jws: `${sig.jws}.x`, issuer: state.keys.issuer, want: "malformed" },
      {
        name: "padding added",
        jws: `${h}.${p}=.${sg}`,
        issuer: state.keys.issuer,
        want: "malformed",
      },
      { name: "empty", jws: "", issuer: state.keys.issuer, want: "malformed" },
      {
        name: "the key list names another issuer",
        jws: sig.jws,
        issuer: state.keys.issuer,
        want: "wrong_issuer",
        jwks: { ...state.keys, issuer: "https://api.example.invalid" },
      },
      {
        name: "the key is retired",
        jws: sig.jws,
        issuer: state.keys.issuer,
        want: "valid_key_retired",
        jwks: { ...state.keys, keys: state.keys.keys.map((k) => ({ ...k, status: "retired" })) },
      },
      {
        name: "the key is revoked",
        jws: sig.jws,
        issuer: state.keys.issuer,
        want: "key_revoked",
        jwks: { ...state.keys, keys: state.keys.keys.map((k) => ({ ...k, status: "revoked" })) },
      },
      {
        name: "the key is not in the list",
        jws: sig.jws,
        issuer: state.keys.issuer,
        want: "unknown_kid",
        jwks: { ...state.keys, keys: [] },
      },
    ];
    // The header is pinned by the verifier (ADR-018a): receipts signed here with a throwaway key,
    // the real payload, and a header that is exact (the control) or has one more or one other
    // member. Only the exact one may be valid; the others are malformed, in both languages.
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const pubJwk = publicKey.export({ format: "jwk" });
    const ownKid = "lr-202612-deadbeef";
    const ownKeys = {
      issuer: state.keys.issuer,
      keys: [
        {
          kid: ownKid,
          kty: "OKP",
          crv: "Ed25519",
          alg: "EdDSA",
          x: pubJwk.x ?? "",
          status: "active",
          not_before: "2026-01-01T00:00:00.000Z",
        },
      ],
    };
    const signedWith = (header: Record<string, unknown>): string => {
      const sorted = Object.fromEntries(
        Object.entries(header).sort(([a], [b]) => (a < b ? -1 : 1)),
      );
      const h2 = Buffer.from(JSON.stringify(sorted)).toString("base64url");
      return `${h2}.${p}.${sign(null, Buffer.from(`${h2}.${p}`), privateKey).toString("base64url")}`;
    };
    const exact = { alg: "EdDSA", kid: ownKid, typ: "levyrail-receipt+jws" };
    for (const [name, header, want] of [
      ["an exact header, signed by a key in the list", exact, "valid"],
      ["a header with a jku", { ...exact, jku: "https://example.invalid/k" }, "malformed"],
      ["a header with crit", { ...exact, crit: ["b64"] }, "malformed"],
      ["a header with b64 false", { ...exact, b64: false }, "malformed"],
      ["a header with another typ", { ...exact, typ: "JWT" }, "malformed"],
      ["a header with no typ", { alg: "EdDSA", kid: ownKid }, "malformed"],
      ["a header with another alg", { ...exact, alg: "ES256" }, "malformed"],
    ] as const)
      cases.push({
        name,
        jws: signedWith(header),
        issuer: state.keys.issuer,
        want,
        jwks: ownKeys,
      });
    const ts: string[] = [];
    for (const c of cases)
      ts.push(
        (await verifyReceipt(c.jws, c.jwks ?? state.keys, { expectedIssuer: c.issuer })).result,
      );
    const py = spawnSync(
      "python3",
      [
        "-I",
        "-c",
        `import json, sys
sys.path.insert(0, sys.argv[1])
from levyrail._verify_receipt import verify_receipt
d = json.load(sys.stdin)
json.dump([verify_receipt(c["jws"], c.get("jwks", d["jwks"]), expected_issuer=c["issuer"]).result for c in d["cases"]], sys.stdout)`,
        resolve(dirname(fileURLToPath(import.meta.url)), "../../sdks/python/src"),
      ],
      { input: JSON.stringify({ jwks: state.keys, cases }), encoding: "utf8" },
    );
    expect(py.status, py.stderr).toBe(0);
    const pyResults = JSON.parse(py.stdout) as string[];
    expect(pyResults).toEqual(ts);
    cases.forEach((c, i) => {
      if (c.want !== "") expect(ts[i], c.name).toBe(c.want);
      else expect(ts[i], c.name).not.toBe("valid");
    });
    // a change that leaves the signature standing is never "valid" in either (rule 6: no label).
    // two are valid: the real receipt and the control signed here with an exact header.
    expect(ts.filter((r) => r === "valid")).toHaveLength(2);
    // and a retired key is still checked but a revoked one is never shown as signed.
    expect(ts.filter((r) => r === "valid_key_retired")).toHaveLength(1);
  });

  it("no secret of the flow is in the receipt or in what the signature covers (rule 10)", () => {
    const a = state.a;
    const sig = newest(state.receipt);
    if (a === undefined || sig === undefined || state.raw === undefined)
      throw new Error("an earlier step did not run");
    const covered = b64u(sig.jws.split(".")[1] ?? "").toString("utf8");
    const secrets = {
      "the agent key": a.key,
      "the execution token": a.token,
      "the session cookie": a.session.cookie.split("=").slice(1).join("="),
      "the csrf token": a.session.csrf,
    };
    for (const [name, value] of Object.entries(secrets)) {
      // Booleans, so a failure never prints the secret.
      expect(state.raw.includes(value), `${name} in the receipt`).toBe(false);
      expect(covered.includes(value), `${name} in the signed payload`).toBe(false);
    }
  });

  it("another tenant cannot read it: the generic 404, byte for byte the answer for an unknown id", async () => {
    const a = state.a;
    const b = state.b;
    if (a === undefined || b === undefined) throw new Error("an earlier step did not run");
    const other = "0190f5d2-0000-7000-8000-00000000e2e2";
    const foreign = await stack().request(`/v1/actions/${a.id}/receipt`, { bearer: b.key });
    const unknown = await stack().request(`/v1/actions/${other}/receipt`, { bearer: b.key });
    expect(foreign.status).toBe(404);
    expect(foreign.text).toBe(unknown.text.replaceAll(other, a.id));
    expect(foreign.text.includes("jws")).toBe(false);
  });

  // Only where the stack's read is development-only (E2E_VERIFY_DEV_ALLOWED=1): publishing on a
  // stack that reads a public page would really publish.
  it.skipIf(process.env.E2E_VERIFY_DEV_ALLOWED !== "1")(
    "a read at a dev-allowed address is VERIFIED but never public: publishing it is 409 not_publishable",
    async () => {
      const a = state.a;
      if (a === undefined) throw new Error("an earlier step did not run");
      const r = await stack().request(`/v1/actions/${a.id}/publication`, {
        session: { cookie: a.session.cookie, csrf: a.session.csrf },
        body: { public: true },
      });
      expect(r.status).toBe(409);
      expect((json(r) as { code: string }).code).toBe("not_publishable");
    },
  );
});
