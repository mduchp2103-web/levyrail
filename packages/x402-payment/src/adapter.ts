import { createHash } from "node:crypto";
import type { Json } from "@levyrail/contracts";
import {
  type Adapter,
  AdapterPayloadError,
  SnapshotError,
  checkedEstimate,
  parseHttpsUrl,
} from "@levyrail/actions-core";
import { isX402Network, x402AssetOf } from "./assets.js";
import { parseAtomicAmount } from "./atomic.js";

export const X402_PAYMENT_TYPE = "x402.payment";
export const X402_PAYMENT_PAYLOAD_SCHEMA = "levyrail.x402_payment.v1";

/** Closed list (ADR-009 §2.3). The API answers each with `422 invalid_payload`. */
export const X402_PAYMENT_ERROR_CODES = [
  "unknown_field",
  "missing_field",
  "invalid_wallet",
  "unknown_network",
  "unknown_asset",
  "invalid_pay_to",
  "invalid_amount",
  "invalid_resource",
  "invalid_description",
] as const;
export type X402PaymentErrorCode = (typeof X402_PAYMENT_ERROR_CODES)[number];

const fail = (code: X402PaymentErrorCode, path: string): never => {
  throw new AdapterPayloadError(code, path);
};

const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const ZERO_ADDRESS = `0x${"0".repeat(40)}`;
/** An EVM address in lower case, or null. Mixed case is accepted and its checksum is not read. */
export function evmAddress(v: unknown): string | null {
  return typeof v === "string" && EVM_ADDRESS.test(v) ? v.toLowerCase() : null;
}

/** What the URL parser would repair in a query, or what would end it: nothing is repaired. */
const queryNeedsRepair = (q: string): boolean => {
  for (let i = 0; i < q.length; i++) {
    const c = q.charCodeAt(i);
    if (c <= 0x20 || c === 0x7f || c === 0x5c || c === 0x23) return true;
  }
  return false;
};
const MAX_URL = 2048;

/**
 * The resource of ADR-009 §2.3a: origin and path by the rules of `http.request`, and the query
 * string, when there is one, only as the SHA-256 of its characters as sent. The query's text
 * leaves this function in no other form.
 */
function parseResource(v: unknown): { url: URL; queryHash: string | null } | null {
  if (typeof v !== "string" || v.length > MAX_URL) return null;
  const at = v.indexOf("?");
  const url = parseHttpsUrl(at === -1 ? v : v.slice(0, at));
  if (url === null) return null;
  if (at === -1) return { url, queryHash: null };
  const query = v.slice(at + 1);
  // A bare "?" is refused: the parser would drop it.
  if (query === "" || queryNeedsRepair(query)) return null;
  return { url, queryHash: createHash("sha256").update(query, "utf8").digest("hex") };
}

const FIELDS = ["wallet", "network", "asset", "pay_to", "amount", "resource", "description"];
const REQUIRED = ["wallet", "network", "asset", "pay_to", "amount", "resource"];
const MAX_DESCRIPTION = 200;
const CONTROL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
/** Code points, not UTF-16 units. */
const length = (s: string): number => {
  let n = 0;
  for (let i = 0; i < s.length; i++, n++) if ((s.codePointAt(i) ?? 0) > 0xffff) i++;
  return n;
};

/**
 * `x402.payment` (ADR-009, docs/debut/f6-x402-wallet-limit-spec.md): the agent asks before it
 * signs a payment for an HTTP resource. Delegated only: Levyrail holds no wallet key, signs
 * nothing and sends nothing. Version 1 has no independent read, so nothing is planned and the
 * evidence level is `self_reported` (hard rule 6). The amount is the customer's money in the
 * token's atomic unit: it is never the cost estimate and never touches the cost budget.
 */
export const x402PaymentAdapter: Adapter = {
  types: [X402_PAYMENT_TYPE],
  modes: ["delegated"],
  capabilities: { execute: false, observe: false, verify: false, report_cost: false },
  prepare(payload) {
    for (const k of Object.keys(payload)) if (!FIELDS.includes(k)) fail("unknown_field", `$.${k}`);
    for (const k of REQUIRED) if (payload[k] === undefined) fail("missing_field", `$.${k}`);
    const wallet = evmAddress(payload.wallet) ?? fail("invalid_wallet", "$.wallet");
    const network = payload.network;
    if (!isX402Network(network)) return fail("unknown_network", "$.network");
    const asset = evmAddress(payload.asset);
    if (asset === null || x402AssetOf(network, asset) === null)
      return fail("unknown_asset", "$.asset");
    const payTo = evmAddress(payload.pay_to);
    // The zero address is where tokens are burnt: never a recipient.
    // Nor the paying wallet itself: a payment to oneself pays for nothing.
    if (payTo === null || payTo === ZERO_ADDRESS || payTo === wallet)
      return fail("invalid_pay_to", "$.pay_to");
    const amount = parseAtomicAmount(payload.amount);
    if (amount === null || amount === 0n) return fail("invalid_amount", "$.amount");
    const { url: resource, queryHash } =
      parseResource(payload.resource) ?? fail("invalid_resource", "$.resource");
    const out: Record<string, Json> = {
      wallet,
      network,
      asset,
      pay_to: payTo,
      amount: amount.toString(),
      resource: resource.href,
    };
    if (queryHash !== null) out.resource_query_sha256 = queryHash;
    const description = payload.description;
    if (description !== undefined) {
      if (
        typeof description !== "string" ||
        description.trim() === "" ||
        length(description) > MAX_DESCRIPTION ||
        CONTROL.test(description)
      )
        return fail("invalid_description", "$.description");
      out.description = description;
    }
    return {
      payload_schema: X402_PAYMENT_PAYLOAD_SCHEMA,
      payload: out,
      // The resource is the target, so `action_type` and `target.hosts` conditions apply unchanged.
      target: { host: resource.host, url: resource.href },
    };
  },
  estimate(_prepared, declared) {
    if (declared === null) throw new SnapshotError("estimate_required", "estimate");
    const e = checkedEstimate(declared);
    if (e.state !== "known") throw new SnapshotError("estimate_required", "estimate");
    return { ...e, basis: "customer_estimate" };
  },
  verification_plan: () => [],
};
