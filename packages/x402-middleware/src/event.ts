import type { HTTPAdapter, HTTPTransportContext, SettleResultContext } from "@x402/core/server";
import { isCountryCode } from "./countries.js";

export const EVENT_SCHEMA = "levyrail.x402.v1";

/**
 * One settled x402 payment. Amounts are strings in the asset's smallest unit, exactly as
 * x402 carries them. No IP address, no request or response content.
 */
export interface X402Event {
  schema: typeof EVENT_SCHEMA;
  /** `x402Version` of the payment payload (2 for the current protocol). */
  x402_version: number;
  /** When the facilitator reported the settlement as successful (RFC 3339, UTC). */
  settled_at: string;
  /** x402 settle phase: "before-handler" (upfront) or "after-handler". */
  phase: "before-handler" | "after-handler";
  requirements: {
    scheme: string;
    /** CAIP-2 network id, e.g. "eip155:8453". */
    network: string;
    /** Token contract (EVM) or mint (Solana) address. */
    asset: string;
    /** Authorised amount, smallest unit, decimal string. */
    amount: string;
    pay_to: string;
    /** Resource URL without query string or fragment; null if unknown. */
    resource: string | null;
  };
  settlement: {
    /** Transaction hash (EVM) or signature (Solana). */
    transaction: string;
    network: string;
    /** Amount actually settled, smallest unit (equals requirements.amount for `exact`). */
    amount: string;
  };
  /** Paying wallet address; null if neither the facilitator nor the payload names it. */
  payer: string | null;
  /** Payment nonce from the signed authorization (EVM); null where the scheme has none. */
  nonce: string | null;
  evidence: {
    /** ISO 3166-1 alpha-2 country of the request, from `getCountry` (never the IP itself). */
    ip_country: string | null;
    /** Buyer-declared country (`X-Buyer-Country`). */
    declared_country: string | null;
    /** Buyer-declared tax id (`X-Buyer-Tax-Id`), unverified. */
    declared_tax_id: string | null;
  };
}

export const BUYER_COUNTRY_HEADER = "X-Buyer-Country";
export const BUYER_TAX_ID_HEADER = "X-Buyer-Tax-Id";
export const DEFAULT_COUNTRY_HEADER = "CF-IPCountry";

/** Upper-cases and keeps only real ISO 3166-1 alpha-2 codes (drops Cloudflare's "XX", "T1"). */
export function cleanCountry(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const v = value.trim().toUpperCase();
  return isCountryCode(v) ? v : null;
}

const TAX_ID_RE = /^[A-Za-z0-9 .\-/]{2,32}$/;
function cleanTaxId(value: string | undefined): string | null {
  const v = value?.trim();
  return v !== undefined && TAX_ID_RE.test(v) ? v : null;
}

function stripQuery(url: string | undefined): string | null {
  if (url === undefined || url === "") return null;
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}`;
  } catch {
    return url.split(/[?#]/)[0] ?? null;
  }
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | undefined =>
  typeof v === "object" && v !== null ? (v as Obj) : undefined;
const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

/** EIP-3009 `authorization` or Permit2 `permit2Authorization` (x402 exact EVM payloads). */
function evmAuthorization(payload: Obj): Obj | undefined {
  return obj(payload.authorization) ?? obj(payload.permit2Authorization);
}

export function transportAdapter(ctx: SettleResultContext): HTTPAdapter | undefined {
  const t = ctx.transportContext as HTTPTransportContext | undefined;
  return t?.request.adapter;
}

/** Builds the event from the x402 settle hook context. `ipCountry` is already resolved. */
export function buildEvent(
  ctx: SettleResultContext,
  ipCountry: string | null,
  settledAt: Date,
): X402Event | undefined {
  const { result, requirements, paymentPayload } = ctx;
  if (!result.success || result.transaction === "" || ctx.phase === "cancel") return undefined;
  const auth = evmAuthorization(paymentPayload.payload);
  const adapter = transportAdapter(ctx);
  return {
    schema: EVENT_SCHEMA,
    x402_version: paymentPayload.x402Version,
    settled_at: settledAt.toISOString(),
    phase: ctx.phase,
    requirements: {
      scheme: requirements.scheme,
      network: requirements.network,
      asset: requirements.asset,
      amount: requirements.amount,
      pay_to: requirements.payTo,
      resource: stripQuery(paymentPayload.resource?.url ?? adapter?.getUrl()),
    },
    settlement: {
      transaction: result.transaction,
      network: result.network,
      amount: result.amount ?? requirements.amount,
    },
    payer: str(result.payer) ?? str(auth?.from),
    nonce: str(auth?.nonce),
    evidence: {
      ip_country: ipCountry,
      declared_country: cleanCountry(adapter?.getHeader(BUYER_COUNTRY_HEADER)),
      declared_tax_id: cleanTaxId(adapter?.getHeader(BUYER_TAX_ID_HEADER)),
    },
  };
}
