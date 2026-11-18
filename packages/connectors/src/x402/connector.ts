import { createHmac, timingSafeEqual } from "node:crypto";
import { findByChainAndAddress } from "@levyrail/assets";
import { Check, normalizeTaxId, parseTimestamp, parseWallet } from "../generic/v2.js";
import {
  BatchError,
  type BuyerInput,
  type Connector,
  type EvidenceInput,
  type Invalid,
  type NormalizedTransaction,
  type RawInput,
} from "../types.js";

export const X402_SCHEMA = "levyrail.x402.v1";
export const SIGNATURE_HEADER = "x-levyrail-signature";
export const TIMESTAMP_HEADER = "x-levyrail-timestamp";
const TOLERANCE_SECONDS = 5 * 60;

/** One HTTP delivery from the middleware: the raw body and its headers. */
export interface X402Delivery {
  readonly body: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
}

export interface X402ConnectorOptions {
  /** The seller's signing secret (the one their middleware uses). */
  readonly secret: string;
  readonly now?: () => Date;
}

const header = (d: X402Delivery, name: string): string | undefined =>
  Object.entries(d.headers).find(([k]) => k.toLowerCase() === name)?.[1];

/** Checks HMAC-SHA256 over `<timestamp>.<body>` and a timestamp within 5 minutes of now. */
export function verifyDelivery(d: X402Delivery, secret: string, now: Date): string | undefined {
  const ts = header(d, TIMESTAMP_HEADER);
  const sig = header(d, SIGNATURE_HEADER);
  if (ts === undefined || sig === undefined) return "signature or timestamp header missing";
  if (!/^\d{1,12}$/.test(ts)) return "timestamp is not Unix seconds";
  if (Math.abs(Number(ts) - Math.floor(now.getTime() / 1000)) > TOLERANCE_SECONDS) {
    return "timestamp is more than 5 minutes from now";
  }
  const expected = Buffer.from(
    `v1=${createHmac("sha256", secret).update(`${ts}.${d.body}`).digest("hex")}`,
  );
  const given = Buffer.from(sig);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return "signature does not match";
  }
  return undefined;
}

const SCHEMES = ["exact", "upto"] as const;
const PHASES = ["before-handler", "after-handler"] as const;
const UNITS = /^\d{1,78}$/;
const EVM_TX = /^0x[0-9a-fA-F]{64}$/;
const SOLANA_SIG = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;

interface X402Parsed {
  tx: NormalizedTransaction;
  evidence: EvidenceInput[];
  keys: Record<string, string>;
}

/** Validates a `levyrail.x402.v1` event (strict: unknown fields are refused). */
export function validateX402(payload: unknown): X402Parsed | { reasons: string[] } {
  const c = new Check();
  const o = c.object(payload, "event", [
    "schema",
    "x402_version",
    "settled_at",
    "phase",
    "requirements",
    "settlement",
    "payer",
    "nonce",
    "evidence",
  ]);
  if (o === undefined) return { reasons: c.reasons };
  if (o.schema !== X402_SCHEMA) c.fail("schema", `must be "${X402_SCHEMA}"`);
  if (o.x402_version !== 2) c.fail("x402_version", "must be 2 (x402 protocol v2)");
  const settledRaw = c.text(o, "settled_at", "", true);
  const settledAt = typeof settledRaw === "string" ? parseTimestamp(settledRaw) : undefined;
  if (typeof settledRaw === "string" && settledAt === undefined) {
    c.fail("settled_at", "must be an RFC 3339 timestamp with a time zone");
  }
  c.oneOf(o, "phase", "", PHASES);

  const r = c.object(o.requirements, "requirements", [
    "scheme",
    "network",
    "asset",
    "amount",
    "pay_to",
    "resource",
  ]);
  const s = c.object(o.settlement, "settlement", ["transaction", "network", "amount"]);
  const scheme = r && c.oneOf(r, "scheme", "requirements.", SCHEMES);
  const network = r && c.text(r, "network", "requirements.", true);
  const assetAddr = r && c.text(r, "asset", "requirements.", true);
  const authorised = r && c.text(r, "amount", "requirements.", true);
  if (r) {
    c.text(r, "pay_to", "requirements.", true);
    c.text(r, "resource", "requirements.", false);
  }
  const txRaw = s && c.text(s, "transaction", "settlement.", true);
  const settledNet = s && c.text(s, "network", "settlement.", true);
  const settledAmt = s && c.text(s, "amount", "settlement.", true);

  // Assets come from the asset registry (packages/assets). Testnet tokens carry no value.
  const found =
    typeof network === "string" && typeof assetAddr === "string"
      ? findByChainAndAddress(network, assetAddr)
      : undefined;
  const asset = found?.testnet === false ? found : undefined;
  if (typeof network === "string" && typeof assetAddr === "string" && asset === undefined) {
    c.fail(
      "requirements.asset",
      found === undefined
        ? `${assetAddr} on ${network} is not a known asset; decimals are not guessed`
        : `${assetAddr} on ${network} is not a known asset for real payments: it is a testnet token`,
    );
  }
  if (typeof settledNet === "string" && typeof network === "string" && settledNet !== network) {
    c.fail("settlement.network", "must equal requirements.network");
  }
  let tx: string | undefined;
  if (typeof txRaw === "string" && typeof network === "string") {
    if (network.startsWith("eip155:") && EVM_TX.test(txRaw)) tx = txRaw.toLowerCase();
    else if (network.startsWith("solana:") && SOLANA_SIG.test(txRaw)) tx = txRaw;
    else c.fail("settlement.transaction", `is not a transaction id for ${network}`);
  }
  let minor: bigint | undefined;
  for (const [path, v] of [
    ["requirements.amount", authorised],
    ["settlement.amount", settledAmt],
  ] as const) {
    if (typeof v === "string" && !UNITS.test(v))
      c.fail(path, "must be a whole number of the smallest unit, as a string");
  }
  if (
    typeof settledAmt === "string" &&
    UNITS.test(settledAmt) &&
    typeof authorised === "string" &&
    UNITS.test(authorised)
  ) {
    minor = BigInt(settledAmt);
    const max = BigInt(authorised);
    if (minor <= 0n) c.fail("settlement.amount", "must be greater than zero");
    if (scheme === "exact" && minor !== max)
      c.fail("settlement.amount", "must equal requirements.amount for exact");
    if (scheme === "upto" && minor > max) c.fail("settlement.amount", "is more than authorised");
  }

  const payer = c.text(o, "payer", "", false);
  // The buyer's wallet as a CAIP-10 account on the payment network.
  const wallet =
    typeof payer === "string" && typeof network === "string"
      ? parseWallet(c, `${network}:${payer}`, "payer")
      : null;
  const nonce = c.text(o, "nonce", "", false);
  const ev = c.object(o.evidence, "evidence", [
    "ip_country",
    "declared_country",
    "declared_tax_id",
  ]);
  const ipCountry = ev && c.country(ev, "ip_country", "evidence.", false);
  const declared = ev && c.country(ev, "declared_country", "evidence.", false);
  const taxIdRaw = ev && c.text(ev, "declared_tax_id", "evidence.", false);

  if (
    c.reasons.length > 0 ||
    settledAt === undefined ||
    asset === undefined ||
    tx === undefined ||
    minor === undefined ||
    typeof network !== "string" ||
    payer === undefined ||
    wallet === undefined ||
    nonce === undefined ||
    ipCountry === undefined ||
    declared === undefined ||
    taxIdRaw === undefined
  ) {
    return { reasons: c.reasons.length > 0 ? c.reasons : ["event: invalid"] };
  }

  const warnings: string[] = [];
  let taxId: BuyerInput["taxId"] = null;
  if (taxIdRaw !== null) {
    if (declared === null)
      warnings.push("evidence.declared_tax_id: ignored, no declared country to file it under");
    else taxId = { jurisdiction: declared, value: normalizeTaxId(taxIdRaw) };
  }
  // Wallet and tax id are self-reported or facilitator-reported: the party kind stays unknown.
  const buyer: BuyerInput | null =
    wallet === null && taxId === null
      ? null
      : {
          kind: "unknown",
          displayName: null,
          country: declared,
          taxId,
          wallet,
        };
  const externalRef = `${network}:${tx}`;
  const evidence: EvidenceInput[] = [];
  if (ipCountry !== null)
    evidence.push({ kind: "ip_country", value: ipCountry, source: "x402_middleware" });
  if (declared !== null)
    evidence.push({ kind: "declared_country", value: declared, source: "buyer_header" });
  const keys: Record<string, string> = { tx_hash: tx, network };
  if (wallet !== null) keys.payer = wallet.address;
  if (nonce !== null) keys.nonce = nonce;
  return {
    tx: {
      sourceRef: externalRef,
      externalRef,
      occurredAt: settledAt,
      kind: "sale",
      refundOf: null,
      amount: { minor, asset: { id: asset.asset_id, decimals: asset.decimals } },
      assetRegistryVersion: asset.registry_version,
      supplyType: null,
      buyer,
      agent: null,
      warnings,
    },
    evidence,
    keys,
  };
}

/** Connector for events sent by `@levyrail/x402-middleware`. Input: one signed delivery. */
export function x402Connector(options: X402ConnectorOptions): Connector<X402Delivery> {
  if (options.secret === "") throw new RangeError("x402 connector: secret must not be empty");
  const now = options.now ?? (() => new Date());
  const cache = new WeakMap<RawInput, ReturnType<typeof validateX402>>();
  const validated = (raw: RawInput) => {
    let v = cache.get(raw);
    if (v === undefined) {
      v = validateX402(raw.payload);
      cache.set(raw, v);
    }
    return v;
  };
  const ok = (raw: RawInput) => {
    const v = validated(raw);
    return "tx" in v ? v : undefined;
  };
  return {
    id: "x402",
    rail: "x402",
    observationSource: "middleware",
    capabilities: () => ({
      fields: ["externalRef", "occurredAt", "kind", "amount", "buyer"],
      evidenceKinds: ["ip_country", "declared_country"],
    }),
    parse(delivery) {
      const problem = verifyDelivery(delivery, options.secret, now());
      if (problem !== undefined) throw new BatchError(`x402 delivery rejected: ${problem}`);
      let payload: unknown;
      try {
        payload = JSON.parse(delivery.body);
      } catch {
        throw new BatchError("x402 delivery rejected: body is not JSON");
      }
      return [{ payload, index: 0 }];
    },
    normalize(raw): NormalizedTransaction | Invalid {
      const v = validated(raw);
      return "tx" in v ? v.tx : { invalid: true, reasons: v.reasons };
    },
    evidence: (raw) => [...(ok(raw)?.evidence ?? [])],
    correlationKeys: (raw) => ({ ...(ok(raw)?.keys ?? {}) }),
  };
}
