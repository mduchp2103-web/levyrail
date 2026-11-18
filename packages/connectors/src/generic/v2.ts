import {
  type AssetRecord,
  CaipError,
  UnknownAssetError,
  formatChainId,
  getAsset,
  parseAccountId,
} from "@levyrail/assets";
import { type Rational, ZERO, compare, parseDecimal, rationalToAmount } from "@levyrail/money";
import { evidenceKind } from "@levyrail/db";
import { isCountryCode } from "../countries.js";
import { RESERVED_KEY_PREFIX } from "../keys.js";
import type {
  AgentInput,
  BuyerInput,
  EvidenceInput,
  EvidenceKind,
  NormalizedTransaction,
} from "../types.js";

export const SCHEMA_V2 = "levyrail.generic.v2";
/** No longer accepted: `asset` was a symbol with sender-declared decimals. */
export const SCHEMA_V1 = "levyrail.generic.v1";
export const V1_REJECTED =
  "levyrail.generic.v1 is no longer accepted: use levyrail.generic.v2 (asset is a CAIP-19 id, decimals come from the asset registry, buyer.wallet is a CAIP-10 account)";

export interface GenericV2 {
  readonly tx: NormalizedTransaction;
  readonly evidence: readonly EvidenceInput[];
  readonly correlationKeys: Readonly<Record<string, string>>;
}

const COUNTRY_EVIDENCE: ReadonlySet<EvidenceKind> = new Set([
  "ip_country",
  "declared_country",
  "billing_country",
  "card_issuer_country",
  "bank_country",
]);
const TX_KINDS = ["sale", "refund", "chargeback"] as const;
const BUYER_KINDS = ["business", "consumer", "unknown"] as const;
const AGENT_SOURCES = ["ap2", "visa_tap", "mastercard_agent_pay", "mpp", "other"] as const;
const EVIDENCE_KINDS: readonly string[] = evidenceKind.enumValues;
const MAX_TEXT = 512;
// RFC 3339 date-time with a mandatory offset. At most milliseconds: storage is exact to the ms.
const TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|([+-])(\d{2}):(\d{2}))$/;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** Collects every problem in one pass, so the customer can fix a row in one go. */
export class Check {
  readonly reasons: string[] = [];
  /** Records a problem; typed so `return c.fail(...)` fits any "or undefined" result. */
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- see above
  fail<T = never>(path: string, msg: string): T | undefined {
    this.reasons.push(`${path}: ${msg}`);
    return undefined;
  }
  /** Rejects fields that are not part of the format. */
  object(v: unknown, path: string, allowed: readonly string[]): Obj | undefined {
    if (!isObj(v)) return this.fail(path, "must be an object");
    for (const k of Object.keys(v))
      if (!allowed.includes(k)) this.fail(`${path}.${k}`, "unknown field");
    return v;
  }
  text(o: Obj, key: string, path: string, required: boolean): string | null | undefined {
    const v = o[key];
    if (v === undefined || v === null)
      return required ? this.fail(`${path}${key}`, "is required") : null;
    if (typeof v !== "string") return this.fail(`${path}${key}`, "must be a string");
    if (v.trim() === "" || v.length > MAX_TEXT) {
      return this.fail(`${path}${key}`, `must be 1-${MAX_TEXT} non-blank characters`);
    }
    return v;
  }
  oneOf<T extends string>(o: Obj, key: string, path: string, values: readonly T[]): T | undefined {
    const v = o[key];
    if (typeof v === "string" && (values as readonly string[]).includes(v)) return v as T;
    return this.fail(`${path}${key}`, `must be one of ${values.join(", ")}`);
  }
  country(o: Obj, key: string, path: string, required: boolean): string | null | undefined {
    const v = this.text(o, key, path, required);
    if (typeof v !== "string") return v;
    return isCountryCode(v)
      ? v
      : this.fail(`${path}${key}`, "must be an upper-case ISO 3166-1 alpha-2 code");
  }
}

/** Parses an RFC 3339 timestamp that carries an offset; returns the UTC instant. */
export function parseTimestamp(s: string): Date | undefined {
  const m = TIMESTAMP_RE.exec(s);
  if (m === null) return undefined;
  const [y, mo, d, h, mi, sec] = m.slice(1, 7).map(Number) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const ms = Number((m[7] ?? "").padEnd(3, "0"));
  const local = new Date(Date.UTC(y, mo - 1, d, h, mi, sec, ms));
  // Date.UTC silently rolls over (Feb 30 -> Mar 2); refuse instead. Years < 100 are refused too.
  if (
    y < 1000 ||
    local.getUTCFullYear() !== y ||
    local.getUTCMonth() !== mo - 1 ||
    local.getUTCDate() !== d ||
    local.getUTCHours() !== h ||
    local.getUTCMinutes() !== mi ||
    local.getUTCSeconds() !== sec
  ) {
    return undefined;
  }
  let offsetMin = 0;
  if (m[8] !== "Z") {
    const oh = Number(m[10]);
    const om = Number(m[11]);
    if (oh > 23 || om > 59) return undefined;
    offsetMin = (m[9] === "-" ? -1 : 1) * (oh * 60 + om);
  }
  return new Date(local.getTime() - offsetMin * 60_000);
}

const TOP = [
  "external_ref",
  "occurred_at",
  "kind",
  "refund_of",
  "amount",
  "asset",
  "supply_type",
  "buyer",
  "agent",
  "evidence",
  "correlation_keys",
] as const;

/** Validates one transaction in the `levyrail.generic.v2` shape. */
export function validateV2(payload: unknown): GenericV2 | { reasons: string[] } {
  const c = new Check();
  const o = c.object(payload, "transaction", TOP);
  if (o === undefined) return { reasons: c.reasons };

  const externalRef = c.text(o, "external_ref", "", true);
  const kind = c.oneOf(o, "kind", "", TX_KINDS);
  const refundOf = c.text(o, "refund_of", "", false);
  if (kind === "sale" && typeof refundOf === "string")
    c.fail("refund_of", "must be null for a sale");
  if ((kind === "refund" || kind === "chargeback") && refundOf === null) {
    c.fail("refund_of", `is required for a ${kind}`);
  }

  const occurredRaw = c.text(o, "occurred_at", "", true);
  let occurredAt: Date | undefined;
  if (typeof occurredRaw === "string") {
    occurredAt = parseTimestamp(occurredRaw);
    if (occurredAt === undefined) {
      c.fail(
        "occurred_at",
        "must be an RFC 3339 timestamp with a time zone (Z or ±hh:mm), at most ms",
      );
    }
  }

  // The asset is a CAIP-19 id; its decimals come only from the asset registry.
  let assetValue: AssetRecord | undefined;
  if (isObj(o.asset)) {
    c.fail(
      "asset",
      "must be a CAIP-19 asset id string; decimals come from the asset registry and may not be sent",
    );
  } else if (typeof o.asset !== "string") {
    c.fail("asset", "is required: a CAIP-19 asset id (e.g. swift:0/iso4217:EUR)");
  } else {
    try {
      assetValue = getAsset(o.asset);
    } catch (e) {
      if (!(e instanceof UnknownAssetError)) throw e;
      c.fail("asset", `${o.asset} is not in the asset registry; decimals are not guessed`);
    }
  }

  let minor: bigint | undefined;
  const amountRaw = o.amount;
  if (typeof amountRaw !== "string") {
    c.fail("amount", 'must be a string (e.g. "0.020000"), never a JSON number');
  } else {
    let parsed: Rational | undefined;
    try {
      parsed = parseDecimal(amountRaw);
    } catch {
      c.fail("amount", "is not a plain decimal number");
    }
    if (parsed !== undefined && compare(parsed, ZERO) <= 0)
      c.fail("amount", "must be greater than zero");
    else if (parsed !== undefined && assetValue !== undefined) {
      try {
        minor = rationalToAmount(parsed, {
          id: assetValue.asset_id,
          decimals: assetValue.decimals,
        }).minor;
      } catch {
        c.fail(
          "amount",
          `has more decimals than ${assetValue.symbol} allows (${assetValue.decimals}); not rounded`,
        );
      }
    }
  }

  const supplyType = c.text(o, "supply_type", "", false);
  const buyer = o.buyer === undefined || o.buyer === null ? null : validateBuyer(c, o.buyer);
  const agent = o.agent === undefined || o.agent === null ? null : validateAgent(c, o.agent);
  if (agent !== null && buyer === null) c.fail("agent", "needs a buyer (the agent's owner)");
  const evidence = validateEvidence(c, o.evidence);
  const correlationKeys = validateKeys(c, o.correlation_keys);

  if (
    c.reasons.length > 0 ||
    typeof externalRef !== "string" ||
    kind === undefined ||
    refundOf === undefined ||
    occurredAt === undefined ||
    minor === undefined ||
    assetValue === undefined ||
    supplyType === undefined ||
    buyer === undefined ||
    agent === undefined ||
    evidence === undefined ||
    correlationKeys === undefined
  ) {
    return { reasons: c.reasons.length > 0 ? c.reasons : ["transaction: invalid"] };
  }
  return {
    tx: {
      sourceRef: externalRef,
      externalRef,
      occurredAt,
      kind,
      refundOf,
      amount: { minor, asset: { id: assetValue.asset_id, decimals: assetValue.decimals } },
      assetRegistryVersion: assetValue.registry_version,
      supplyType,
      buyer,
      agent,
    },
    evidence,
    correlationKeys,
  };
}

function validateBuyer(c: Check, v: unknown): BuyerInput | undefined {
  const b = c.object(v, "buyer", ["kind", "display_name", "country", "tax_id", "wallet"]);
  if (b === undefined) return undefined;
  const kind = c.oneOf(b, "kind", "buyer.", BUYER_KINDS);
  const displayName = c.text(b, "display_name", "buyer.", false);
  const country = c.country(b, "country", "buyer.", false);
  let taxId: BuyerInput["taxId"] | undefined = null;
  if (b.tax_id !== undefined && b.tax_id !== null) {
    const t = c.object(b.tax_id, "buyer.tax_id", ["jurisdiction", "value"]);
    const jurisdiction = t && c.country(t, "jurisdiction", "buyer.tax_id.", true);
    const value = t && c.text(t, "value", "buyer.tax_id.", true);
    taxId =
      typeof jurisdiction === "string" && typeof value === "string"
        ? { jurisdiction, value: normalizeTaxId(value) }
        : undefined;
  }
  let wallet: BuyerInput["wallet"] | undefined = null;
  if (b.wallet !== undefined && b.wallet !== null) {
    wallet = typeof b.wallet === "string" ? parseWallet(c, b.wallet, "buyer.wallet") : undefined;
    if (typeof b.wallet !== "string") c.fail("buyer.wallet", "must be a CAIP-10 account id string");
  }
  if (
    kind === undefined ||
    displayName === undefined ||
    country === undefined ||
    taxId === undefined ||
    wallet === undefined
  ) {
    return undefined;
  }
  return { kind, displayName, country, taxId, wallet };
}

function validateAgent(c: Check, v: unknown): AgentInput | undefined {
  const a = c.object(v, "agent", ["external_ref", "source"]);
  if (a === undefined) return undefined;
  const externalRef = c.text(a, "external_ref", "agent.", true);
  const source = c.oneOf(a, "source", "agent.", AGENT_SOURCES);
  return typeof externalRef === "string" && source !== undefined
    ? { externalRef, source }
    : undefined;
}

function validateEvidence(c: Check, v: unknown): EvidenceInput[] | undefined {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) return c.fail("evidence", "must be an array");
  const out: EvidenceInput[] = [];
  v.forEach((item: unknown, i) => {
    const path = `evidence[${i}].`;
    const e = c.object(item, `evidence[${i}]`, ["kind", "value", "source"]);
    if (e === undefined) return;
    const kind = c.oneOf(e, "kind", path, EVIDENCE_KINDS as readonly EvidenceKind[]);
    const value =
      kind !== undefined && COUNTRY_EVIDENCE.has(kind)
        ? c.country(e, "value", path, true)
        : c.text(e, "value", path, true);
    const source = c.text(e, "source", path, true);
    if (kind !== undefined && typeof value === "string" && typeof source === "string") {
      out.push({ kind, value, source });
    }
  });
  return out;
}

function validateKeys(c: Check, v: unknown): Record<string, string> | undefined {
  if (v === undefined || v === null) return {};
  if (!isObj(v)) return c.fail("correlation_keys", "must be an object of strings");
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v)) {
    if (k.startsWith(RESERVED_KEY_PREFIX)) c.fail(`correlation_keys.${k}`, "is reserved");
    else if (typeof val !== "string" || val === "") {
      c.fail(`correlation_keys.${k}`, "must be a non-empty string");
    } else out[k] = val;
  }
  return out;
}

/** Tax ids match regardless of spacing and case ("de 123 456 789" = "DE123456789"). */
export const normalizeTaxId = (s: string): string => s.replace(/[\s.-]/g, "").toUpperCase();

/** A CAIP-10 account in canonical form (EVM lower case, Solana as is), or a recorded failure. */
export function parseWallet(
  c: Check,
  account: string,
  path: string,
): BuyerInput["wallet"] | undefined {
  try {
    const a = parseAccountId(account);
    return { namespace: formatChainId(a.chain), address: a.address };
  } catch (e) {
    if (!(e instanceof CaipError)) throw e;
    return c.fail(path, `is not a CAIP-10 account id: ${e.reason}`);
  }
}
