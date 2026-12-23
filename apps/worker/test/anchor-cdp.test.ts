// The `cdp` signer of the Base anchor (ADR-023a §3–§4) against a fake CDP: the request is the
// unsigned transaction with CDP's two JWTs, checked here with the public keys; only the signature
// of the answer is used; every failure is a fixed code with nothing secret in it. And the set-up:
// `LEVYRAIL_ANCHOR_SIGNER_BASE` picks the signer, nothing falls back from one to the other.
import {
  type KeyObject,
  createHash,
  createPublicKey,
  generateKeyPairSync,
  verify,
} from "node:crypto";
import type { BoundedRead } from "@levyrail/bounded-http";
import {
  type BaseAnchorFields,
  baseAnchorAddress,
  checksumAddress,
  signBaseAnchor,
  unsignedBaseAnchor,
} from "@levyrail/connectors-verified/chain";
import { describe, expect, it } from "vitest";
import { type CdpKeys, type CdpPost, cdpBaseSigner, cdpKeysOf } from "../src/anchor-cdp.js";
import { anchorSetup } from "../src/anchor-config.js";
import { AnchorSignerError } from "../src/anchor-send-job.js";

const BASE_T = "eip155:84532";
const KEY = Uint8Array.from({ length: 32 }, () => 0x0a);
const OTHER = Uint8Array.from({ length: 32 }, () => 0x0b);
const ADDRESS = baseAnchorAddress(KEY);
const DATA = `0x4c524131${(20261220).toString(16).padStart(8, "0")}${(16).toString(16).padStart(8, "0")}${"cd".repeat(32)}`; // prettier-ignore
const FIELDS: BaseAnchorFields = { network: BASE_T, nonce: 4n, maxPriorityFeePerGas: 1_000_000n, maxFeePerGas: 9_000_000n, gasLimit: 26_000n, data: DATA }; // prettier-ignore
const NOW = new Date("2026-12-23T12:00:00Z");

// test credentials, made here: obviously not real
const apiEc = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const apiEd = generateKeyPairSync("ed25519");
const wallet = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const API_ID = "organizations/test-org/apiKeys/test-key";
const API_PEM = apiEc.privateKey.export({ type: "pkcs8", format: "pem" });
const edJwk = apiEd.privateKey.export({ format: "jwk" });
const API_ED = Buffer.concat([Buffer.from(edJwk.d ?? "", "base64url"), Buffer.from(edJwk.x ?? "", "base64url")]).toString("base64"); // prettier-ignore
const WALLET = (wallet.privateKey.export({ type: "pkcs8", format: "der" }) as Buffer).toString("base64"); // prettier-ignore
const keysOf = (secret: string): CdpKeys => {
  const k = cdpKeysOf(API_ID, secret, WALLET);
  if (k === null) throw new Error("test keys refused");
  return k;
};

const response = (status: number, body: unknown): BoundedRead =>
  ({ kind: "response", status, finalUrl: "", body: Buffer.from(typeof body === "string" ? body : JSON.stringify(body)) }) as unknown as BoundedRead; // prettier-ignore
/** A fake CDP: it keeps each request and answers with `answer`. */
const fakeCdp = (answer: (body: string) => BoundedRead | Promise<BoundedRead>) => {
  const seen: { url: string; headers: Record<string, string>; body: string }[] = [];
  const post: CdpPost = async (url, headers, body) => {
    seen.push({ url, headers, body });
    return answer(body);
  };
  return { post, seen };
};
const signedAnswer =
  (f: BaseAnchorFields = FIELDS, key = KEY) =>
  () =>
    response(200, { signedTransaction: signBaseAnchor(f, key).raw });
const signer = (post: CdpPost, secret = API_PEM) =>
  cdpBaseSigner({ address: ADDRESS, keys: keysOf(secret), post, now: () => NOW });

/** The claims of a JWT whose signature `pub` verifies, or throws. */
const claimsOf = (token: string, pub: KeyObject, alg: "ES256" | "EdDSA") => {
  const [h, c, s] = token.split(".");
  const input = Buffer.from(`${h ?? ""}.${c ?? ""}`);
  const sig = Buffer.from(s ?? "", "base64url");
  const ok = alg === "ES256" ? verify("sha256", input, { key: pub, dsaEncoding: "ieee-p1363" }, sig) : verify(null, input, pub, sig); // prettier-ignore
  if (!ok) throw new Error("bad signature");
  return {
    header: JSON.parse(Buffer.from(h ?? "", "base64url").toString()) as Record<string, unknown>,
    claims: JSON.parse(Buffer.from(c ?? "", "base64url").toString()) as Record<string, unknown>,
  };
};

describe("the cdp signer (ADR-023a §3)", () => {
  it("asks CDP to sign the unsigned transaction, with CDP's two JWTs; the answer is the local sign's bytes", async () => {
    for (const [secret, pub, alg] of [
      [API_PEM, apiEc.publicKey, "ES256"],
      [API_ED, apiEd.publicKey, "EdDSA"],
    ] as const) {
      // prettier-ignore
      const cdp = fakeCdp(signedAnswer());
      const s = await signer(cdp.post, secret).sign(FIELDS);
      expect(s).toEqual(signBaseAnchor(FIELDS, KEY));
      expect(cdp.seen).toHaveLength(1);
      const [req] = cdp.seen;
      const path = `/platform/v2/evm/accounts/${checksumAddress(ADDRESS)}/sign/transaction`;
      expect(req?.url).toBe(`https://api.cdp.coinbase.com${path}`);
      expect(req?.body).toBe(JSON.stringify({ transaction: unsignedBaseAnchor(FIELDS, ADDRESS) }));
      expect(Object.keys(req?.headers ?? {}).sort()).toEqual(["authorization", "x-wallet-auth"]);
      const uri = `POST api.cdp.coinbase.com${path}`;
      const t = Math.floor(NOW.getTime() / 1000);
      const bearer = claimsOf((req?.headers.authorization ?? "").replace(/^Bearer /, ""), pub, alg);
      expect(bearer.header).toMatchObject({ alg, kid: API_ID, typ: "JWT" });
      expect(bearer.header.nonce).toMatch(/^[0-9a-f]{32}$/);
      expect(bearer.claims).toEqual({
        sub: API_ID,
        iss: "cdp",
        uris: [uri],
        iat: t,
        nbf: t,
        exp: t + 120,
      });
      const w = claimsOf(req?.headers["x-wallet-auth"] ?? "", wallet.publicKey, "ES256");
      expect(w.header).toEqual({ alg: "ES256", typ: "JWT" });
      const reqHash = createHash("sha256")
        .update(req?.body ?? "")
        .digest("hex");
      expect(w.claims).toMatchObject({ uris: [uri], reqHash, iat: t, nbf: t });
      expect(w.claims.jti).toMatch(/^[0-9a-f]{32}$/);
    }
  });

  it("CDP down, slow or failing is signer_unavailable; a policy refusal is signer_refused; nothing is retried here", async () => {
    const cases: [() => BoundedRead | Promise<BoundedRead>, string][] = [
      [
        () => Promise.reject(new Error("socket hang up https://api.cdp.coinbase.com/x")),
        "signer_unavailable",
      ],
      [() => ({ kind: "error", error: "timeout" }) as unknown as BoundedRead, "signer_unavailable"],
      [
        () => ({ kind: "error", error: "transport" }) as unknown as BoundedRead,
        "signer_unavailable",
      ],
      [() => response(503, { errorType: "service_unavailable" }), "signer_unavailable"],
      [() => response(429, { errorType: "rate_limit_exceeded" }), "signer_unavailable"],
      [() => response(401, { errorType: "unauthorized" }), "signer_unavailable"],
      [() => response(500, "<html>"), "signer_unavailable"],
      [
        () => response(403, { errorType: "policy_violation", errorMessage: "no" }),
        "signer_refused",
      ],
      [() => response(400, { errorType: "no_rule_matched" }), "signer_refused"],
      [() => response(503, { errorType: "policy_violation" }), "signer_unavailable"],
    ];
    for (const [answer, code] of cases) {
      const cdp = fakeCdp(answer);
      const err = await signer(cdp.post)
        .sign(FIELDS)
        .then(
          () => null,
          (e: unknown) => e,
        );
      expect(err).toEqual(new AnchorSignerError(code as AnchorSignerError["code"]));
      expect(cdp.seen).toHaveLength(1);
      // a fixed message: no URL, key id or answer
      expect(String(err)).toBe(`AnchorSignerError: anchor signer: ${code}`);
    }
  });

  it("an answer with other fields, another account's transaction, another form or no transaction is signer_mismatch", async () => {
    const others: BaseAnchorFields[] = [
      { ...FIELDS, nonce: 5n },
      { ...FIELDS, network: "eip155:8453" },
      { ...FIELDS, gasLimit: 26_001n },
      { ...FIELDS, maxFeePerGas: 9_000_001n },
      { ...FIELDS, maxPriorityFeePerGas: 999_999n },
      { ...FIELDS, data: `${DATA.slice(0, -2)}ce` },
    ];
    const bodies: unknown[] = [
      ...others.map((f) => ({ signedTransaction: signBaseAnchor(f, KEY).raw })),
      { signedTransaction: `${signBaseAnchor(FIELDS, KEY).raw}00` },
      { signedTransaction: 42 },
      { transaction: signBaseAnchor(FIELDS, KEY).raw },
      [],
      "not json",
    ];
    for (const b of bodies)
      await expect(signer(fakeCdp(() => response(200, b)).post).sign(FIELDS)).rejects.toEqual(new AnchorSignerError("signer_mismatch")); // prettier-ignore
    // another account's own anchor transaction (to itself): not these fields
    await expect(signer(fakeCdp(signedAnswer(FIELDS, OTHER)).post).sign(FIELDS)).rejects.toEqual(new AnchorSignerError("signer_mismatch")); // prettier-ignore
  });

  it("credentials: CDP's forms only (EC P-256 PEM or base64 Ed25519; a P-256 wallet secret)", () => {
    expect(cdpKeysOf(API_ID, API_PEM, WALLET)?.apiAlg).toBe("ES256");
    expect(cdpKeysOf(API_ID, API_ED, WALLET)?.apiAlg).toBe("EdDSA");
    expect(cdpKeysOf(API_ID, API_PEM.replaceAll("\n", "\\n"), WALLET)?.apiAlg).toBe("ES256");
    expect(cdpKeysOf(API_ID, `${API_PEM}\n`, `${WALLET}\n`)?.apiAlg).toBe("ES256");
    const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }); // prettier-ignore
    const p384 = (generateKeyPairSync("ec", { namedCurve: "secp384r1" }).privateKey.export({ type: "pkcs8", format: "der" }) as Buffer).toString("base64"); // prettier-ignore
    const refused: [string | undefined, string | undefined, string | undefined][] = [
      [undefined, API_PEM, WALLET],
      ["bad id with spaces", API_PEM, WALLET],
      [API_ID, undefined, WALLET],
      [API_ID, API_PEM, undefined],
      [API_ID, rsa, WALLET],
      [API_ID, API_ED.slice(0, -8), WALLET],
      [API_ID, "not a key", WALLET],
      [API_ID, API_PEM, p384],
      [API_ID, API_PEM, "%%%"],
      [API_ID, API_PEM, Buffer.from("x").toString("base64")],
    ];
    for (const [id, secret, w] of refused) expect(cdpKeysOf(id, secret, w)).toBeNull();
    expect(createPublicKey(apiEc.privateKey).asymmetricKeyType).toBe("ec");
  });
});

describe("anchorSetup: the Base signer (ADR-023a §4)", () => {
  const T0 = Date.parse("2026-12-20T00:00:00Z");
  const env = (over: Record<string, string | undefined>, address = ADDRESS) => ({
    LEVYRAIL_ENV: "staging",
    LEVYRAIL_ANCHOR_CHAINS: BASE_T,
    LEVYRAIL_ANCHOR_MIN_BALANCE_BASE: "0",
    LEVYRAIL_ANCHOR_MAX_FEE_PER_GAS_BASE: "1000000000",
    LEVYRAIL_CHAIN_RPC_BASE_SEPOLIA_1: "a|https://a.test/k",
    LEVYRAIL_CHAIN_RPC_BASE_SEPOLIA_2: "b|https://b.test/k",
    LEVYRAIL_ANCHOR_ADDRESSES: JSON.stringify([{ chain: BASE_T, address, from: "2026-12-01T00:00:00Z", until: null }]), // prettier-ignore
    ...over,
  });
  const CDP = {
    LEVYRAIL_ANCHOR_SIGNER_BASE: "cdp",
    LEVYRAIL_ANCHOR_CDP_API_KEY_ID: API_ID,
    LEVYRAIL_ANCHOR_CDP_API_KEY_SECRET: API_PEM,
    LEVYRAIL_ANCHOR_CDP_WALLET_SECRET: WALLET,
    LEVYRAIL_ANCHOR_CDP_ADDRESS: checksumAddress(ADDRESS),
  };
  const notes = (e: Record<string, string | undefined>) => anchorSetup(e, {}, T0).notes;
  const LOCAL_KEY = Buffer.from(KEY).toString("hex");

  it("unset or local: the key as before; cdp: the CDP account, never read at start-up", () => {
    for (const kind of [undefined, "", "local"])
      expect(notes(env({ LEVYRAIL_ANCHOR_SIGNER_BASE: kind, LEVYRAIL_ANCHOR_KEY_BASE: LOCAL_KEY }))).toEqual([`anchor_chain_on chain=${BASE_T}`]); // prettier-ignore
    const s = anchorSetup(env(CDP), {}, T0);
    expect(s.notes).toEqual([`anchor_chain_on chain=${BASE_T}`]);
    expect(s.senders.get(BASE_T)?.address).toBe(ADDRESS);
  });

  it("an unknown signer, cdp with a local key too, a missing or bad credential or address, or an address not published: Base off", () => {
    const off = (reason: string) => [`anchor_chain_off chain=${BASE_T} reason=${reason}`];
    expect(notes(env({ ...CDP, LEVYRAIL_ANCHOR_SIGNER_BASE: "kms" }))).toEqual(off("signer_base"));
    expect(notes(env({ ...CDP, LEVYRAIL_ANCHOR_KEY_BASE: LOCAL_KEY }))).toEqual(off("key_base_with_cdp")); // prettier-ignore
    for (const v of [
      "LEVYRAIL_ANCHOR_CDP_API_KEY_ID",
      "LEVYRAIL_ANCHOR_CDP_API_KEY_SECRET",
      "LEVYRAIL_ANCHOR_CDP_WALLET_SECRET",
    ])
      // prettier-ignore
      expect(notes(env({ ...CDP, [v]: undefined }))).toEqual(off("cdp_credentials"));
    for (const a of [undefined, "0x12", ADDRESS.slice(2)])
      expect(notes(env({ ...CDP, LEVYRAIL_ANCHOR_CDP_ADDRESS: a }))).toEqual(off("cdp_address"));
    expect(notes(env(CDP, baseAnchorAddress(OTHER)))).toEqual(off("address_not_published"));
    // with only the key, cdp is not a fallback; with only cdp, the key is not one either
    expect(notes(env({ LEVYRAIL_ANCHOR_SIGNER_BASE: "cdp", LEVYRAIL_ANCHOR_KEY_BASE: LOCAL_KEY }))).toEqual(off("key_base_with_cdp")); // prettier-ignore
    expect(notes(env({ ...CDP, LEVYRAIL_ANCHOR_SIGNER_BASE: "local" }))).toEqual(off("key_base"));
  });

  it("no credential, key id or address appears in a note", () => {
    const all =
      [env(CDP), env({ ...CDP, LEVYRAIL_ANCHOR_KEY_BASE: LOCAL_KEY }), env({ ...CDP, LEVYRAIL_ANCHOR_CDP_WALLET_SECRET: "x" })] // prettier-ignore
        .flatMap((e) => notes(e))
        .join("\n");
    for (const secret of [
      API_ID,
      "test-key",
      WALLET.slice(0, 20),
      ADDRESS,
      checksumAddress(ADDRESS),
      LOCAL_KEY,
    ])
      expect(all).not.toContain(secret);
  });
});
