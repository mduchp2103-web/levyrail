// `levyrail.vat_facts.v1` (docs/debut/f7-vat-spec.md §2): the facts an agent gives with a sale. The
// shape check of the API is the contract's (packages/contracts/src/api/vat.ts); this one is the
// pure package's own, so a stored fact that no longer fits is `needs_review`, never a guess. The
// customer's country is not checked against the 27 here: that is a decision of the table (row 1).

export type SupplyKind = "electronic_service" | "other_service" | "goods";
export type CustomerTerritory = "mainland" | "special_territory" | "unknown";
export type CustomerKind = "business" | "consumer";
export type SmallSupplierThreshold = "applies" | "does_not_apply" | "unknown";

/** The facts after the check: every optional fact has its default, the amount is a bigint. */
export interface CheckedFacts {
  readonly supplyKind: SupplyKind;
  /** ISO country, two capital letters (`GR` for Greece, never `EL`). */
  readonly supplierCountry: string;
  readonly customerCountry: string;
  readonly customerTerritory: CustomerTerritory;
  readonly singleEstablishment: boolean;
  readonly customerKind: CustomerKind;
  /** With its VIES prefix, as given. */
  readonly customerVatId: string | null;
  readonly smallSupplierThreshold: SmallSupplierThreshold;
  /** Micro-units (1e-6) of `currency`, before VAT; null together with `currency`. */
  readonly netAmount: bigint | null;
  readonly currency: string | null;
}

export type FactsCheck =
  | { readonly ok: true; readonly facts: CheckedFacts }
  | { readonly ok: false; readonly field: string };

const KEYS: ReadonlySet<string> = new Set([
  "supply_kind",
  "supplier_country",
  "customer_country",
  "customer_territory",
  "single_establishment",
  "customer_kind",
  "customer_vat_id",
  "small_supplier_threshold",
  "net_amount",
  "currency",
]);

const SUPPLY_KINDS: readonly string[] = ["electronic_service", "other_service", "goods"];
const TERRITORIES: readonly string[] = ["mainland", "special_territory", "unknown"];
const CUSTOMER_KINDS: readonly string[] = ["business", "consumer"];
const THRESHOLDS: readonly string[] = ["applies", "does_not_apply", "unknown"];

const COUNTRY = /^[A-Z]{2}$/;
const VAT_ID = /^[A-Z]{2}[0-9A-Z+*]{2,14}$/;
const MICROS = /^(0|[1-9][0-9]{0,29})$/;
const CURRENCY = /^[A-Z]{3}$/;

/**
 * Checks one `vat` object. Anything missing, of the wrong type, outside its list, or not known
 * (the object is closed) gives `ok: false` with the first field at fault; the caller turns that
 * into `needs_review`. `EL` is not an ISO code and is refused as a country (spec §7, 6).
 */
export function checkFacts(input: unknown): FactsCheck {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return { ok: false, field: "vat" };
  }
  const o = input as Record<string, unknown>;
  for (const key of Object.keys(o)) if (!KEYS.has(key)) return { ok: false, field: key };

  const pick = (key: string, allowed: readonly string[]): string | undefined => {
    const v = o[key];
    return typeof v === "string" && allowed.includes(v) ? v : undefined;
  };
  const country = (key: string): string | undefined => {
    const v = o[key];
    return typeof v === "string" && COUNTRY.test(v) && v !== "EL" ? v : undefined;
  };

  const supplyKind = pick("supply_kind", SUPPLY_KINDS);
  if (supplyKind === undefined) return { ok: false, field: "supply_kind" };
  const supplierCountry = country("supplier_country");
  if (supplierCountry === undefined) return { ok: false, field: "supplier_country" };
  const customerCountry = country("customer_country");
  if (customerCountry === undefined) return { ok: false, field: "customer_country" };
  const customerTerritory = pick("customer_territory", TERRITORIES);
  if (customerTerritory === undefined) return { ok: false, field: "customer_territory" };
  const singleEstablishment = o["single_establishment"];
  if (typeof singleEstablishment !== "boolean") {
    return { ok: false, field: "single_establishment" };
  }
  const customerKind = pick("customer_kind", CUSTOMER_KINDS);
  if (customerKind === undefined) return { ok: false, field: "customer_kind" };

  let customerVatId: string | null = null;
  if (o["customer_vat_id"] !== undefined) {
    const v = o["customer_vat_id"];
    if (typeof v !== "string" || !VAT_ID.test(v)) return { ok: false, field: "customer_vat_id" };
    customerVatId = v;
  }
  let smallSupplierThreshold = "unknown";
  if (o["small_supplier_threshold"] !== undefined) {
    const v = pick("small_supplier_threshold", THRESHOLDS);
    if (v === undefined) return { ok: false, field: "small_supplier_threshold" };
    smallSupplierThreshold = v;
  }

  const rawAmount = o["net_amount"];
  const rawCurrency = o["currency"];
  if ((rawAmount === undefined) !== (rawCurrency === undefined)) {
    return { ok: false, field: rawAmount === undefined ? "net_amount" : "currency" };
  }
  let netAmount: bigint | null = null;
  let currency: string | null = null;
  if (rawAmount !== undefined) {
    if (typeof rawAmount !== "string" || !MICROS.test(rawAmount)) {
      return { ok: false, field: "net_amount" };
    }
    if (typeof rawCurrency !== "string" || !CURRENCY.test(rawCurrency)) {
      return { ok: false, field: "currency" };
    }
    netAmount = BigInt(rawAmount);
    currency = rawCurrency;
  }

  return {
    ok: true,
    facts: {
      supplyKind: supplyKind as SupplyKind,
      supplierCountry,
      customerCountry,
      customerTerritory: customerTerritory as CustomerTerritory,
      singleEstablishment,
      customerKind: customerKind as CustomerKind,
      customerVatId,
      smallSupplierThreshold: smallSupplierThreshold as SmallSupplierThreshold,
      netAmount,
      currency,
    },
  };
}
