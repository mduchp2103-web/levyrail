// The `cdp` signer of the Base anchor (ADR-023a §3–§4): the key is in a Coinbase CDP server
// wallet, and the worker asks it for a signature only (`signEvmTransaction`), never a send. The
// request carries the unsigned transaction the sender built; from the answer only the signature is
// taken, and the transaction is rebuilt from the worker's own fields (`baseAnchorWithSignatureOf`).
// The sender then runs the send path's guard and computes the hash itself before anything is
// recorded. One bounded POST per try, 8 s, no redirect, to CDP's one origin; no retry here (the
// send job waits and asks again with the same fields). A failure is an AnchorSignerError with a
// fixed code: no credential, URL or answer body reaches a log line, a row or an error.
// Authentication follows CDP's own client (@coinbase/cdp-sdk 1.65.0, auth/utils): a Bearer JWT
// signed with the API key (ES256 or Ed25519; claims sub, iss "cdp", uris, iat, nbf, exp + 120 s;
// header kid and a random nonce), and `X-Wallet-Auth`, a JWT signed with the wallet secret (ES256;
// claims uris, reqHash = SHA-256 hex of the body with sorted keys, iat, nbf, jti).
import { type KeyObject, createHash, createPrivateKey, randomBytes, sign } from "node:crypto";
import { type BoundedRead, boundedPostJson } from "@levyrail/bounded-http";
import {
  type BaseAnchorFields,
  type SignedBaseAnchor,
  baseAnchorWithSignatureOf,
  checksumAddress,
  unsignedBaseAnchor,
} from "@levyrail/connectors-verified/chain";
import type { BaseAnchorSigner } from "./anchor-base.js";
import { AnchorSignerError } from "./anchor-send-job.js";

export const CDP_API_ORIGIN = "https://api.cdp.coinbase.com";
/**
 * Well below the loop's stop wait (`ANCHOR_STOP_WAIT_MS`, 15 s), so a CDP call does not hold a
 * stopping worker. What keeps a stop from cutting a record from its send is the send job's
 * `stopped()` check after the sign (nothing is recorded once the loop is stopping) and the one
 * bounded send after it (`CHAIN_RPC_TIMEOUT_MS`), not this timeout.
 */
export const CDP_SIGN_TIMEOUT_MS = 8_000;
/** An answer is a signed transaction of a few hundred bytes; an error body is small. */
export const CDP_MAX_BYTES = 16_384;
const JWT_SECONDS = 120;
/** CDP's error types that are a refusal by the account's policy (§3): no retry fixes them. */
const POLICY_REFUSALS: ReadonlySet<string> = new Set(["policy_violation", "no_rule_matched"]);

/** The three credentials, parsed once at start-up. Never logged. */
export interface CdpKeys {
  readonly apiKeyId: string;
  readonly apiKey: KeyObject;
  readonly apiAlg: "ES256" | "EdDSA";
  readonly wallet: KeyObject;
}

const KEY_ID = /^[A-Za-z0-9/_.-]{1,256}$/;
const B64 = /^[A-Za-z0-9+/]+={0,2}$/;

const ecP256 = (k: KeyObject): boolean =>
  k.asymmetricKeyType === "ec" && k.asymmetricKeyDetails?.namedCurve === "prime256v1";

/** An API key secret: an EC P-256 key in PEM, or CDP's base64 Ed25519 form (seed ‖ public key). */
const apiKeyOf = (secret: string): Pick<CdpKeys, "apiKey" | "apiAlg"> | null => {
  try {
    if (secret.includes("-----BEGIN")) {
      // a PEM pasted into one line keeps its line breaks as "\n"
      const k = createPrivateKey(secret.replaceAll("\\n", "\n"));
      return ecP256(k) ? { apiKey: k, apiAlg: "ES256" } : null;
    }
    if (!B64.test(secret)) return null;
    const raw = Buffer.from(secret, "base64");
    if (raw.length !== 64) return null;
    const jwk = { kty: "OKP", crv: "Ed25519", d: raw.subarray(0, 32).toString("base64url"), x: raw.subarray(32).toString("base64url") }; // prettier-ignore
    const k = createPrivateKey({ key: jwk, format: "jwk" });
    return { apiKey: k, apiAlg: "EdDSA" };
  } catch {
    return null;
  }
};

/** The credentials from their variables, or null when any is missing or out of CDP's form. */
export const cdpKeysOf = (
  apiKeyId: string | undefined,
  apiKeySecret: string | undefined,
  walletSecret: string | undefined,
): CdpKeys | null => {
  if (apiKeyId === undefined || !KEY_ID.test(apiKeyId)) return null;
  const w = walletSecret?.trim();
  if (apiKeySecret === undefined || w === undefined || !B64.test(w)) return null;
  const api = apiKeyOf(apiKeySecret.trim());
  if (api === null) return null;
  try {
    const wallet = createPrivateKey({ key: Buffer.from(w, "base64"), format: "der", type: "pkcs8" }); // prettier-ignore
    return ecP256(wallet) ? Object.freeze({ apiKeyId, ...api, wallet }) : null;
  } catch {
    return null;
  }
};

const b64url = (x: unknown): string => Buffer.from(JSON.stringify(x)).toString("base64url");
const jwt = (header: object, claims: object, key: KeyObject, alg: "ES256" | "EdDSA"): string => {
  const input = `${b64url({ alg, ...header })}.${b64url(claims)}`;
  const sig =
    alg === "ES256"
      ? sign("sha256", Buffer.from(input), { key, dsaEncoding: "ieee-p1363" })
      : sign(null, Buffer.from(input), key);
  return `${input}.${sig.toString("base64url")}`;
};

/** The two headers of one request to `uri` ("POST host/path") with `body` (CDP's auth, above). */
export const cdpAuthHeaders = (
  keys: CdpKeys,
  uri: string,
  body: string,
  nowSeconds: number,
): Record<string, string> => {
  const bearer = jwt(
    { kid: keys.apiKeyId, typ: "JWT", nonce: randomBytes(16).toString("hex") },
    { sub: keys.apiKeyId, iss: "cdp", uris: [uri], iat: nowSeconds, nbf: nowSeconds, exp: nowSeconds + JWT_SECONDS }, // prettier-ignore
    keys.apiKey,
    keys.apiAlg,
  );
  const reqHash = createHash("sha256").update(body).digest("hex");
  const wallet = jwt(
    { typ: "JWT" },
    { uris: [uri], reqHash, iat: nowSeconds, nbf: nowSeconds, jti: randomBytes(16).toString("hex") }, // prettier-ignore
    keys.wallet,
    "ES256",
  );
  return { authorization: `Bearer ${bearer}`, "x-wallet-auth": wallet };
};

/** One POST of `body` to `url` with `headers`: CDP's origin only, bounded, never redirected. */
export type CdpPost = (url: string, headers: Record<string, string>, body: string) => Promise<BoundedRead>; // prettier-ignore

const cdpPost: CdpPost = (url, headers, body) =>
  boundedPostJson(
    url,
    {
      allowedHosts: new Set([new URL(CDP_API_ORIGIN).hostname]),
      devPrivateHosts: new Set<string>(),
      timeoutMs: CDP_SIGN_TIMEOUT_MS,
      maxBytes: CDP_MAX_BYTES,
      headers,
    },
    body,
  );

const isRecord = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x);
const jsonOf = (b: Buffer): unknown => {
  try {
    return JSON.parse(b.toString("utf8")) as unknown;
  } catch {
    return null;
  }
};

export interface CdpSignerOptions {
  /** The CDP account's address, lower case: the open entry of `LEVYRAIL_ANCHOR_ADDRESSES`. */
  readonly address: string;
  readonly keys: CdpKeys;
  /** Tests only: the transport. Production uses the bounded POST to CDP's origin. */
  readonly post?: CdpPost;
  readonly now?: () => Date;
}

/** The `cdp` signer (ADR-023a §4). */
export const cdpBaseSigner = (o: CdpSignerOptions): BaseAnchorSigner => {
  const path = `/platform/v2/evm/accounts/${checksumAddress(o.address)}/sign/transaction`;
  const url = `${CDP_API_ORIGIN}${path}`;
  const uri = `POST ${new URL(CDP_API_ORIGIN).host}${path}`;
  const post = o.post ?? cdpPost;
  const now = o.now ?? (() => new Date());
  return Object.freeze({
    address: o.address,
    async sign(fields: BaseAnchorFields): Promise<SignedBaseAnchor> {
      const body = JSON.stringify({ transaction: unsignedBaseAnchor(fields, o.address) });
      const headers = cdpAuthHeaders(o.keys, uri, body, Math.floor(now().getTime() / 1000));
      let read: BoundedRead;
      try {
        read = await post(url, headers, body);
      } catch {
        // never the error itself: a transport's message may echo the URL
        throw new AnchorSignerError("signer_unavailable");
      }
      if (read.kind !== "response") throw new AnchorSignerError("signer_unavailable");
      const answer = jsonOf(read.body);
      if (read.status < 200 || read.status > 299) {
        const type = isRecord(answer) ? answer.errorType : undefined;
        const refused = read.status >= 400 && read.status < 500 && typeof type === "string" && POLICY_REFUSALS.has(type); // prettier-ignore
        throw new AnchorSignerError(refused ? "signer_refused" : "signer_unavailable");
      }
      const signed = isRecord(answer) ? answer.signedTransaction : undefined;
      const rebuilt = typeof signed === "string" ? baseAnchorWithSignatureOf(fields, o.address, signed) : null; // prettier-ignore
      if (rebuilt === null) throw new AnchorSignerError("signer_mismatch");
      return rebuilt;
    },
  });
};
